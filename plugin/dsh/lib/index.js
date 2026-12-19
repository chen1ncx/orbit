import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const name = 'orbit-dsh'
export const inject = ['agents', 'sessions']

const WEEK_MS = 7 * 24 * 60 * 60 * 1000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function expandHome(value) {
  return typeof value === 'string' && value.startsWith('~') ? path.join(os.homedir(), value.slice(1)) : value
}

function readConfig(config) {
  const raw = typeof config?.get === 'function' ? config.get() : config
  const c = raw && typeof raw === 'object' ? raw : {}
  const expandValue = (v) => typeof v === 'string' && v.startsWith('~') ? path.join(os.homedir(), v.slice(1)) : v
  return {
    configPath: expandValue(typeof c.configPath === 'string' && c.configPath !== '' ? c.configPath : '~/.orbit/plugin.json'),
    cwd: expandValue(typeof c.cwd === 'string' && c.cwd !== '' ? c.cwd : ''),
    taskTimeoutMs: Number.isFinite(Number(c.taskTimeoutMs)) ? Math.max(5000, Math.min(600000, Number(c.taskTimeoutMs))) : 120000,
  }
}

function readIdentity(configPath) {
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  if (raw?.version !== 1 || typeof raw.server !== 'string' || typeof raw.token !== 'string' || raw.token.length < 16) {
    throw new Error('无效的 Orbit 插件连接配置')
  }
  const server = new URL(raw.server)
  if (!['http:', 'https:'].includes(server.protocol) || server.username || server.password) throw new Error('无效的 Orbit 中转地址')
  return { server: raw.server.replace(/\/+$/, ''), token: raw.token, id: typeof raw.id === 'string' ? raw.id : '', name: typeof raw.name === 'string' ? raw.name : '' }
}

function textOf(content) {
  return Array.isArray(content) ? content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('') : ''
}

export function createTaskRunner(ctx, cfg, log = console.error) {
  function svc(key) { try { return ctx.get(key) } catch { return undefined } }
  return async function runTask(prompt, signal) {
    const controller = svc('sessionController')
    const query = svc('sessionQuery')
    if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
      throw new Error('当前 DSH 没有会话执行接口')
    }
    if (!query || typeof query.readSurface !== 'function') throw new Error('当前 DSH 没有会话读取接口')
    if (!ctx.agents || typeof ctx.agents.get !== 'function') throw new Error('当前 DSH 没有 agents 服务')

    const cwd = cfg.cwd || process.cwd()
    let created
    try { created = await controller.create({ cwd }) } catch (err) { throw new Error('创建 DSH 会话失败：' + String(err?.message ?? err).slice(0, 160)) }
    const sessionId = String(created?.sessionId ?? created?.id ?? '')
    if (sessionId === '') throw new Error('DSH 没有返回会话 ID')

    const onAbort = () => { try { controller.cancel?.({ sessionId }) } catch { /* the turn may already be gone */ } }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      if (signal.aborted) throw new Error('任务已取消')
      try {
        await controller.prompt({ requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: prompt }] }, signal)
      } catch (err) {
        if (signal.aborted) throw new Error('任务已取消')
        throw new Error('发送给 DSH 失败：' + String(err?.message ?? err).slice(0, 160))
      }
      const deadline = Date.now() + cfg.taskTimeoutMs
      while (!signal.aborted && Date.now() < deadline) {
        const surface = await query.readSurface(sessionId)
        const events = Array.isArray(surface?.events) ? surface.events : []
        let start = -1
        for (let i = events.length - 1; i >= 0; i -= 1) {
          const e = events[i]
          if (e?.type === 'user/message' && textOf(e.data?.content) === prompt) { start = i; break }
        }
        if (start < 0) {
          for (let i = events.length - 1; i >= 0; i -= 1) if (events[i]?.type === 'user/message') { start = i; break }
        }
        if (start >= 0) {
          let done = false
          const parts = []
          for (let i = start + 1; i < events.length; i += 1) {
            const e = events[i]
            if (e?.type === 'turn/end') done = true
            if (e?.type === 'assistant/message') {
              for (const block of e.data?.message?.content ?? []) {
                if (block?.type === 'text' && typeof block.text === 'string' && block.text !== '') parts.push(block.text)
              }
            }
          }
          if (done) return { sessionId, text: parts.join('\n') }
        }
        await sleep(400)
      }
      if (signal.aborted) throw new Error('任务已取消')
      throw new Error('等待 DSH 答复超时，可到 DSH 查看会话进度')
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }
}

export function apply(ctx, config) {
  const cfg = readConfig(config)
  const log = (line) => { try { console.error(`[orbit-dsh] ${line}`) } catch { /* logging must never break the host */ } }
  const WebSocketImpl = globalThis.WebSocket
  if (typeof WebSocketImpl !== 'function') { log('当前 Node 没有内置 WebSocket，需要 Node 22+'); return }
  const runTask = createTaskRunner(ctx, cfg, log)
  let ws = null
  let stopped = false
  let timer = null
  let attempt = 0
  let active = null

  function send(data) {
    if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(data)) } catch { /* socket went away */ } }
  }

  function connect() {
    if (stopped) return
    let identity
    try { identity = readIdentity(cfg.configPath) } catch (err) { log('读取连接配置失败：' + String(err?.message ?? err)); return }
    const wsUrl = identity.server.replace(/^http/, 'ws') + '/v1/agent'
    let socket
    try { socket = new WebSocketImpl(wsUrl, ['orbit.v1', `orbit.token.${identity.token}`]) } catch (err) { log('无法建立连接：' + String(err?.message ?? err)); schedule(); return }
    ws = socket

    socket.addEventListener('open', () => { attempt = 0; log('已连接中转，等待主人批准（如尚未批准）') })
    socket.addEventListener('error', () => { /* close handler schedules the retry */ })
    socket.addEventListener('message', (event) => { onMessage(socket, event.data) })
    socket.addEventListener('close', (event) => {
      if (ws === socket) ws = null
      if (active) { active.abort.abort(); active = null }
      if (event.code === 1008) { stopped = true; log('连接被拒绝或已撤销，需重新配对'); return }
      schedule()
    })
  }

  function schedule() {
    if (stopped || timer) return
    timer = setTimeout(() => { timer = null; connect() }, Math.min(30000, 1500 * 2 ** Math.min(attempt++, 5)))
    timer.unref?.()
  }

  function onMessage(socket, raw) {
    let msg
    try { msg = JSON.parse(String(raw)) } catch { socket.close(1008, 'Invalid message'); return }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') { socket.close(1008, 'Invalid message'); return }
    if (msg.type === 'ready') log('Agent 已就绪')
    if (msg.type === 'pending_approval') log('等待主人在手表上批准连接')
    if (msg.type === 'revoked') { stopped = true; try { socket.close(1000) } catch { /* already closed */ } return }
    if (msg.type === 'cancel') { if (active && active.taskId === msg.taskId) active.abort.abort(); return }
    if (msg.type !== 'task') return
    if (typeof msg.taskId !== 'string' || !/^[\w-]{1,64}$/.test(msg.taskId) || typeof msg.prompt !== 'string' || msg.prompt.length > 16000 || active) {
      send({ type: 'error', taskId: typeof msg.taskId === 'string' ? msg.taskId.slice(0, 64) : '', error: '无效任务或连接器正忙' })
      return
    }
    const abort = new AbortController()
    const current = { taskId: msg.taskId, abort }
    active = current
    const report = (data) => {
      if (ws !== socket || socket.readyState !== 1) return
      try { socket.send(JSON.stringify({ ...data, taskId: msg.taskId })) } catch { /* socket went away */ }
    }
    ;(async () => {
      try {
        const result = await runTask(msg.prompt, abort.signal)
        const text = String(result.text ?? '')
        for (let i = 0; i < text.length; i += 2048) report({ type: 'delta', stream: 'stdout', text: text.slice(i, i + 2048) })
        report({ type: 'done' })
      } catch (err) {
        report({ type: 'error', error: String(err?.message ?? err).slice(0, 500) })
      } finally {
        if (active === current) active = null
      }
    })()
  }

  const dispose = () => {
    stopped = true
    clearTimeout(timer)
    timer = null
    if (active) { active.abort.abort(); active = null }
    try { ws?.close() } catch { /* already closed */ }
  }
  ctx.on?.('dispose', dispose)
  connect()
  return dispose
}

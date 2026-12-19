import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRelay, secret } from '../src/relay.mjs'
import { api } from '../src/client.mjs'
import { createTaskRunner, apply } from '../plugin/dsh/lib/index.js'

const pause = ms => new Promise(r => setTimeout(r, ms))
async function until(fn) { for (let i = 0; i < 200; i++) { const result = await fn(); if (result) return result; await pause(25) } throw new Error('Condition timed out') }

function fakeCtx(replyFor) {
  let events = []
  let cancelled = false
  return {
    ctx: {
      agents: { get: (id) => id === 'session-1' ? { status: 'idle' } : undefined, list: () => [] },
      get(key) {
        if (key === 'sessionController') return {
          create: async () => ({ sessionId: 'session-1' }),
          prompt: async (req) => {
            const text = req.content[0].text
            events = [
              { type: 'user/message', data: { content: [{ type: 'text', text }] } },
              { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: replyFor(text) }] } } },
              { type: 'turn/end' },
            ]
          },
          cancel: () => { cancelled = true },
        }
        if (key === 'sessionQuery') return { readSurface: async () => ({ events }) }
        return undefined
      },
      on() {},
    },
    wasCancelled: () => cancelled,
  }
}

test('runner creates a fresh DSH session and returns the completed assistant text', async () => {
  const { ctx } = fakeCtx(text => '答复：' + text)
  const runner = createTaskRunner(ctx, { cwd: process.cwd(), taskTimeoutMs: 5000 })
  const result = await runner('你好', new AbortController().signal)
  assert.equal(result.sessionId, 'session-1')
  assert.equal(result.text, '答复：你好')
})

test('runner cancels through sessionController when aborted', async () => {
  const { ctx, wasCancelled } = fakeCtx(() => 'x')
  let release
  const promptHang = new Promise(r => { release = r })
  ctx.get = (key) => key === 'sessionController' ? {
    create: async () => ({ sessionId: 'session-1' }),
    prompt: async () => { await promptHang },
    cancel: () => { release(); wasCancelledMarker() },
  } : key === 'sessionQuery' ? { readSurface: async () => ({ events: [] }) } : undefined
  let cancelled = false
  function wasCancelledMarker() { cancelled = true }
  const runner = createTaskRunner(ctx, { taskTimeoutMs: 5000 })
  const abort = new AbortController()
  const running = runner('慢任务', abort.signal)
  await pause(30)
  abort.abort()
  await assert.rejects(running, /已取消/)
  assert.equal(cancelled, true)
})

test('in-process plugin authenticates with subprotocol, receives a task over relay and returns reply', async t => {
  const ownerToken = secret()
  const relay = createRelay({ ownerToken })
  await new Promise(r => relay.server.listen(0, '127.0.0.1', r))
  const server = `http://127.0.0.1:${relay.server.address().port}`
  const dir = await mkdtemp(join(tmpdir(), 'orbit-plugin-'))
  const configPath = join(dir, 'plugin.json')
  let dispose
  t.after(async () => { dispose?.(); await relay.close(); await rm(dir, { recursive: true, force: true }) })

  const invite = await api(server, ownerToken, '/v1/invites', 'POST', {})
  const identity = await api(server, '', '/v1/pair', 'POST', { invite: invite.invite, name: 'Live DSH', adapter: 'dsh-plugin' })
  await writeFile(configPath, JSON.stringify({ ...identity, version: 1, server }), { mode: 0o600 })
  const { ctx } = fakeCtx(text => '真实 DSH 回复：' + text)
  dispose = apply(ctx, { configPath })
  const agents = () => api(server, ownerToken, '/v1/agents')
  await until(async () => (await agents()).agents[0]?.online)
  assert.equal((await agents()).agents[0].adapter, 'dsh-plugin')
  await api(server, ownerToken, `/v1/agents/${identity.id}/approve`, 'POST', {})
  const task = await api(server, ownerToken, '/v1/tasks', 'POST', { agentId: identity.id, prompt: '请汇报状态' })
  const done = await until(async () => { const s = await api(server, ownerToken, `/v1/tasks/${task.id}`); return s.status === 'completed' && s })
  assert.equal(done.text, '真实 DSH 回复：请汇报状态')
})

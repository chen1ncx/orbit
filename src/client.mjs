import { WebSocket } from 'ws';
import { executeTask } from './adapters.mjs';

export function validateServer(value, allowInsecure = false) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Server must be an http(s) origin without credentials, path or query');
  if (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && !allowInsecure) throw new Error('Remote servers require HTTPS. Use --allow-insecure-http only on a trusted test LAN');
  return url.origin;
}
export async function api(server, token, path, method = 'GET', data) {
  const response = await fetch(server + path, { method, redirect: 'error', signal: AbortSignal.timeout(10000), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
  let size = 0; const chunks = [];
  for await (const chunk of response.body) { size += chunk.length; if (size > 2 * 1024 * 1024) throw new Error('Relay response too large'); chunks.push(chunk); }
  let result; try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('Invalid relay JSON response'); }
  if (!response.ok) throw new Error(typeof result?.error === 'string' ? result.error : `HTTP ${response.status}`); return result;
}
export function startConnector(config, { execute = executeTask, log = console.error, reconnectMs = 1500 } = {}) {
  let ws, timer, stopped = false, attempt = 0; const active = new Map();
  const send = data => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); };
  function connect() {
    ws = new WebSocket(config.server.replace(/^http/, 'ws') + '/v1/agent', { headers: { Authorization: `Bearer ${config.token}` }, maxPayload: 32768, handshakeTimeout: 10000 });
    ws.on('open', () => { attempt = 0; log('Connected to relay; awaiting approval if not yet approved.'); });
    ws.on('error', () => log('Connection unavailable; retrying without replaying tasks.'));
    ws.on('message', async raw => {
      let msg; try { msg = JSON.parse(raw.toString()); } catch { ws.close(1008, 'Invalid message'); return; }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') { ws.close(1008, 'Invalid message'); return; }
      if (msg.type === 'ready') log(`Agent ready: ${config.id}`);
      if (msg.type === 'pending_approval') log(`Awaiting owner approval: ${config.id}`);
      if (msg.type === 'revoked') { log('Agent access revoked.'); stop(); }
      if (msg.type === 'cancel') active.get(msg.taskId)?.abort();
      if (msg.type !== 'task') return;
      if (typeof msg.taskId !== 'string' || !/^[\w-]{1,64}$/.test(msg.taskId) || typeof msg.prompt !== 'string' || msg.prompt.length > 16000 || active.size) { send({ type: 'error', taskId: typeof msg.taskId === 'string' ? msg.taskId.slice(0, 64) : '', error: 'Invalid task or connector busy' }); return; }
      const abort = new AbortController(), taskSocket = ws; active.set(msg.taskId, abort);
      // Snapshot socket: an old task must never report into a reconnected session.
      const report = data => {
        if (taskSocket !== ws || taskSocket.readyState !== WebSocket.OPEN) return;
        if (data.type === 'delta') {
          // JSON escaping can use six bytes per control character; split conservatively.
          for (let i = 0; i < data.text.length; i += 2048) taskSocket.send(JSON.stringify({ ...data, text: data.text.slice(i, i + 2048), taskId: msg.taskId }));
        } else taskSocket.send(JSON.stringify({ ...data, taskId: msg.taskId }));
      };
      try {
        await execute({ adapter: config.adapter, command: config.command, args: config.args, cwd: config.cwd, prompt: msg.prompt, timeoutMs: config.timeoutMs, signal: abort.signal, onEvent: event => report(event) });
        report({ type: 'done' });
      } catch (error) { report({ type: 'error', error: String(error.message).slice(0, 500) }); }
      finally { active.delete(msg.taskId); }
    });
    ws.on('close', code => {
      for (const abort of active.values()) abort.abort();
      if (code === 1008) { stopped = true; log('Connection rejected or revoked. Re-pair explicitly.'); }
      if (!stopped) timer = setTimeout(connect, Math.min(30000, reconnectMs * 2 ** Math.min(attempt++, 5)));
    });
  }
  function stop() { stopped = true; clearTimeout(timer); for (const abort of active.values()) abort.abort(); ws?.close(); }
  connect(); return { stop };
}

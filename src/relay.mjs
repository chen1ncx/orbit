import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

export const secret = () => randomBytes(32).toString('base64url');
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const send = (res, code, data) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
const fail = (code, message) => Object.assign(new Error(message), { code });
async function body(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > 32768) throw fail(413, 'Request too large'); chunks.push(chunk); }
  let data; try { data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw fail(400, 'Invalid JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail(400, 'JSON object required');
  return data;
}
const bearer = req => req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
const scrub = task => ({ ...task, events: task.events.slice() });

export function createRelay({ ownerToken, inviteTtlMs = 300000, maxTaskMs = 180000, now = Date.now, statePath = null } = {}) {
  if (typeof ownerToken !== 'string' || ownerToken.length < 32) throw new Error('Owner token must contain at least 32 characters');
  const invites = new Map(), agents = new Map(), tasks = new Map();
  // Agent identities and approvals survive relay restarts. Tasks do not:
  // an interrupted task is never automatically replayed.
  if (statePath) {
    try {
      const saved = JSON.parse(readFileSync(statePath, 'utf8'));
      for (const a of Array.isArray(saved?.agents) ? saved.agents : []) {
        if (typeof a?.id === 'string' && typeof a?.name === 'string' && typeof a?.token === 'string'
            && ['command', 'claude', 'codex', 'dsh', 'dsh-plugin'].includes(a?.adapter) && typeof a?.approved === 'boolean') {
          agents.set(a.id, { id: a.id, name: a.name, adapter: a.adapter, token: a.token, approved: a.approved, createdAt: Number(a.createdAt) || now(), socket: null });
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw new Error('Unable to read relay state; refusing to start with unclear identity state');
    }
  }
  function persist() {
    if (!statePath) return;
    const data = JSON.stringify({ version: 1, agents: [...agents.values()].map(({ socket, ...a }) => a) }, null, 2) + '\n';
    mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
    const temp = statePath + '.tmp';
    writeFileSync(temp, data, { mode: 0o600 });
    renameSync(temp, statePath);
  }
  const wss = new WebSocketServer({
    noServer: true, maxPayload: 32768,
    // The in-process DSH plugin uses Node's built-in WebSocket, which cannot set
    // custom headers. It carries the agent credential in a subprotocol instead.
    handleProtocols: protocols => protocols.has('orbit.v1') ? 'orbit.v1' : false,
  });
  const sendWs = (agent, data) => { if (agent?.socket?.readyState === WebSocket.OPEN) { agent.socket.send(JSON.stringify(data)); return true; } return false; };
  function finish(task, state, error) { clearTimeout(task.timer); delete task.timer; task.status = state; task.updatedAt = now(); if (error) task.error = error; }
  function publicTask(task) { const { timer, ...rest } = task; return scrub(rest); }
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers.origin) throw fail(403, 'Browser cross-origin requests are not supported');
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      if (req.method === 'GET' && path === '/health') return send(res, 200, { ok: true, protocol: 1 });
      if (req.method === 'POST' && path === '/v1/pair') {
        const data = await body(req);
        const invite = invites.get(data.invite);
        if (!invite || invite.expiresAt <= now()) throw fail(401, 'Invalid or expired invitation');
        if (typeof data.name !== 'string' || !data.name.trim() || data.name.length > 80) throw fail(400, 'Agent name required (1-80 characters)');
        if (!['command', 'claude', 'codex', 'dsh', 'dsh-plugin'].includes(data.adapter)) throw fail(400, 'Unsupported adapter');
        if (agents.size >= 100) throw fail(429, 'Agent limit reached');
        invites.delete(data.invite);
        const id = secret().slice(0, 16), token = secret();
        agents.set(id, { id, name: data.name.trim(), adapter: data.adapter, token, approved: false, createdAt: now(), socket: null });
        persist();
        return send(res, 201, { id, token, status: 'pending_approval' });
      }
      if (!equal(bearer(req), ownerToken)) throw fail(401, 'Owner authentication required');
      if (req.method === 'POST' && path === '/v1/invites') {
        for (const [key, value] of invites) if (value.expiresAt <= now()) invites.delete(key);
        if (invites.size >= 100) throw fail(429, 'Invitation limit reached');
        const invite = secret(), expiresAt = now() + inviteTtlMs;
        invites.set(invite, { expiresAt }); return send(res, 201, { invite, expiresAt });
      }
      if (req.method === 'GET' && path === '/v1/agents') return send(res, 200, { agents: [...agents.values()].map(a => ({ id: a.id, name: a.name, adapter: a.adapter, approved: a.approved, online: a.socket?.readyState === WebSocket.OPEN })) });
      const approval = path.match(/^\/v1\/agents\/([\w-]+)\/(approve|revoke)$/);
      if (req.method === 'POST' && approval) {
        const agent = agents.get(approval[1]); if (!agent) throw fail(404, 'Agent not found');
        agent.approved = approval[2] === 'approve';
        if (agent.approved) sendWs(agent, { type: 'ready', agentId: agent.id });
        else { sendWs(agent, { type: 'revoked' }); agent.socket?.close(1008, 'Revoked'); agents.delete(agent.id); }
        persist();
        return send(res, 200, { id: agent.id, approved: agent.approved });
      }
      if (req.method === 'POST' && path === '/v1/tasks') {
        const data = await body(req), agent = agents.get(data.agentId);
        if (!agent?.approved || agent.socket?.readyState !== WebSocket.OPEN) throw fail(409, 'Agent must be approved and online');
        if (typeof data.prompt !== 'string' || !data.prompt.trim() || data.prompt.length > 16000) throw fail(400, 'Prompt required (1-16000 characters)');
        if (Buffer.byteLength(JSON.stringify({ type: 'task', taskId: 'x'.repeat(16), prompt: data.prompt })) > 32768) throw fail(413, 'Encoded task frame too large');
        if ([...tasks.values()].some(t => t.agentId === agent.id && ['running', 'cancelling'].includes(t.status))) throw fail(409, 'Agent already has an active task');
        if (tasks.size >= 100) { const oldest = [...tasks.values()].find(t => !['running', 'cancelling'].includes(t.status)); if (oldest) tasks.delete(oldest.id); else throw fail(429, 'Task limit reached'); }
        const task = { id: secret().slice(0, 16), agentId: agent.id, prompt: data.prompt, status: 'running', createdAt: now(), updatedAt: now(), events: [], text: '', outputBytes: 0 };
        tasks.set(task.id, task);
        task.timer = setTimeout(() => { sendWs(agent, { type: 'cancel', taskId: task.id }); finish(task, 'interrupted', 'Relay execution deadline exceeded'); }, maxTaskMs); task.timer.unref();
        sendWs(agent, { type: 'task', taskId: task.id, prompt: task.prompt }); return send(res, 201, publicTask(task));
      }
      const taskPath = path.match(/^\/v1\/tasks\/([\w-]+)(\/cancel)?$/);
      if (taskPath) {
        const task = tasks.get(taskPath[1]); if (!task) throw fail(404, 'Task not found');
        if (req.method === 'GET' && !taskPath[2]) return send(res, 200, publicTask(task));
        if (req.method === 'POST' && taskPath[2]) {
          if (task.status === 'running') { task.status = 'cancelling'; sendWs(agents.get(task.agentId), { type: 'cancel', taskId: task.id }); }
          return send(res, 200, publicTask(task));
        }
      }
      throw fail(404, 'Not found');
    } catch (error) { if (!res.headersSent) send(res, error.code || 500, { error: error.code ? error.message : 'Internal error' }); else res.end(); }
  });
  server.requestTimeout = 15000; server.headersTimeout = 10000;
  server.on('upgrade', (req, socket, head) => {
    const protocols = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map(p => p.trim());
    const protocolToken = protocols.find(p => p.startsWith('orbit.token.'))?.slice('orbit.token.'.length) ?? '';
    const presented = bearer(req) || protocolToken;
    const agent = [...agents.values()].find(a => equal(a.token, presented));
    if (req.url !== '/v1/agent' || req.headers.origin || !agent) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return; }
    wss.handleUpgrade(req, socket, head, ws => {
      // Only one live connection can own tasks. Never replay work after reconnect.
      if (agent.socket) { ws.close(1008, 'Already connected'); return; }
      agent.socket = ws; ws.alive = true;
      ws.send(JSON.stringify({ type: agent.approved ? 'ready' : 'pending_approval', agentId: agent.id }));
      ws.on('pong', () => { ws.alive = true; });
      ws.on('error', () => {});
      ws.on('message', raw => {
        try {
          const msg = JSON.parse(raw.toString()); const task = tasks.get(msg.taskId);
          if (!agent.approved || !task || task.agentId !== agent.id || !['running', 'cancelling'].includes(task.status)) return;
          if (msg.type === 'delta' && typeof msg.text === 'string' && msg.text.length <= 8192 && ['stdout', 'stderr'].includes(msg.stream)) {
            task.outputBytes += Buffer.byteLength(msg.text);
            if (task.outputBytes > 262144) { sendWs(agent, { type: 'cancel', taskId: task.id }); finish(task, 'failed', 'Output limit exceeded'); return; }
            if (task.events.length >= 512) task.events.shift();
            task.events.push({ type: 'delta', text: msg.text, stream: msg.stream });
            if (msg.stream === 'stdout') task.text += msg.text;
            task.updatedAt = now();
          } else if (msg.type === 'done') { finish(task, task.status === 'cancelling' ? 'cancelled' : 'completed'); }
          else if (msg.type === 'error') finish(task, task.status === 'cancelling' ? 'cancelled' : 'failed', String(msg.error || 'Agent execution failed').slice(0, 500));
        } catch { ws.close(1008, 'Invalid message'); }
      });
      ws.on('close', () => {
        if (agent.socket !== ws) return;
        agent.socket = null;
        for (const task of tasks.values()) if (task.agentId === agent.id && ['running', 'cancelling'].includes(task.status)) finish(task, 'interrupted', 'Connector disconnected; task will not be automatically retried');
      });
    });
  });
  const heartbeat = setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) ws.terminate(); else { ws.alive = false; ws.ping(); } } }, 15000); heartbeat.unref();
  return { server, close: async () => { clearInterval(heartbeat); for (const task of tasks.values()) clearTimeout(task.timer); for (const ws of wss.clients) ws.terminate(); await new Promise(r => wss.close(r)); await new Promise(r => server.close(r)); } };
}

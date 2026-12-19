import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { api, startConnector } from '../src/client.mjs';
import { createRelay, secret } from '../src/relay.mjs';

async function mockRelay(t, handler, execute) {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  let connector;
  t.after(async () => {
    connector?.stop();
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  wss.once('connection', handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = {
    server: `http://127.0.0.1:${server.address().port}`,
    id: 'local-agent', token: 'test-only-agent-token', adapter: 'command',
    command: '/trusted/local-agent', args: ['--fixed'], cwd: '/trusted/work', timeoutMs: 5000,
  };
  connector = startConnector(config, { execute, log() {}, reconnectMs: 10000 });
  return { config, connector };
}

test('JSON null from a relay closes with policy violation instead of crashing the connector', { timeout: 5000 }, async t => {
  let resolveClose;
  const closed = new Promise(resolve => { resolveClose = resolve; });
  await mockRelay(t, socket => {
    socket.once('close', code => resolveClose(code));
    socket.send('null');
  }, async () => { assert.fail('Malformed message must never execute'); });
  assert.equal(await closed, 1008);
});

test('HTTP API response is bounded even when the relay sends valid oversized JSON', { timeout: 5000 }, async t => {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: 'x'.repeat(2 * 1024 * 1024) }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  await assert.rejects(api(`http://127.0.0.1:${server.address().port}`, 'test-token', '/'), /response too large/);
});

test('remote task executable, args and cwd cannot override trusted local execution configuration', { timeout: 5000 }, async t => {
  let captured;
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const { config } = await mockRelay(t, socket => {
    socket.on('message', raw => { if (JSON.parse(raw).type === 'done') resolveDone(); });
    socket.send(JSON.stringify({
      type: 'task', taskId: 'task-one', prompt: 'only this prompt is remote',
      adapter: 'malicious', command: '/evil/program', args: ['--evil'], cwd: '/evil/work', timeoutMs: 1,
    }));
  }, async options => { captured = options; return { text: '' }; });
  await done;
  assert.equal(captured.prompt, 'only this prompt is remote');
  for (const key of ['adapter', 'command', 'args', 'cwd', 'timeoutMs']) assert.deepEqual(captured[key], config[key]);
  assert.ok(captured.signal instanceof AbortSignal);
});

test('JSON escaping of control-character deltas never exceeds the 32 KiB WebSocket frame budget', { timeout: 5000 }, async t => {
  const frames = [];
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const text = '\u0001'.repeat(8192);
  await mockRelay(t, socket => {
    socket.on('message', raw => {
      assert.ok(raw.length <= 32768, `oversized frame: ${raw.length}`);
      const msg = JSON.parse(raw);
      if (msg.type === 'delta') frames.push(msg);
      if (msg.type === 'done') resolveDone();
    });
    socket.send(JSON.stringify({ type: 'task', taskId: 'control-chars', prompt: 'emit output' }));
  }, async ({ onEvent }) => { onEvent({ type: 'delta', stream: 'stdout', text }); return { text }; });
  await done;
  assert.equal(frames.length, 4);
  assert.equal(frames.map(frame => frame.text).join(''), text);
});

test('oversized encoded task is rejected before dispatch to an approved connector', { timeout: 5000 }, async t => {
  const ownerToken = secret();
  const relay = createRelay({ ownerToken });
  let connector;
  t.after(async () => { connector?.stop(); await relay.close(); });
  await new Promise(resolve => relay.server.listen(0, '127.0.0.1', resolve));
  const server = `http://127.0.0.1:${relay.server.address().port}`;
  const { invite } = await api(server, ownerToken, '/v1/invites', 'POST', {});
  const identity = await api(server, '', '/v1/pair', 'POST', { invite, name: 'security-test', adapter: 'command' });
  let executed = false;
  let onlineResolve;
  const online = new Promise(resolve => { onlineResolve = resolve; });
  connector = startConnector({ server, ...identity, adapter: 'command' }, {
    execute: async () => { executed = true; return { text: '' }; },
    log(message) { if (message.startsWith('Awaiting owner approval:')) onlineResolve(); },
  });
  await online;
  await api(server, ownerToken, `/v1/agents/${identity.id}/approve`, 'POST', {});
  await assert.rejects(api(server, ownerToken, '/v1/tasks', 'POST', {
    agentId: identity.id, prompt: '\u0001'.repeat(16000),
  }), /too large/i);
  assert.equal(executed, false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay, secret } from '../src/relay.mjs';
import { api, startConnector, validateServer } from '../src/client.mjs';

const pause = ms => new Promise(r => setTimeout(r, ms));
async function until(fn) { for (let i = 0; i < 120; i++) { const result = await fn(); if (result) return result; await pause(25); } throw new Error('Condition timed out'); }
async function fixture(t, settings = {}) {
  const token = secret(), relay = createRelay({ ownerToken: token, ...settings });
  await new Promise(r => relay.server.listen(0, '127.0.0.1', r));
  const server = `http://127.0.0.1:${relay.server.address().port}`;
  t.after(() => relay.close());
  return { relay, token, server, call: (path, method, data) => api(server, token, path, method, data) };
}
async function paired(t, f, config = {}) {
  const { invite } = await f.call('/v1/invites', 'POST', {});
  const identity = await api(f.server, '', '/v1/pair', 'POST', { invite, name: 'Test Agent', adapter: 'command' });
  const cwd = await mkdtemp(join(tmpdir(), 'orbit-'));
  const connector = startConnector({ ...identity, server: f.server, adapter: 'command', command: process.execPath, args: ['-e', "process.stdin.on('data', d => process.stdout.write(d))"], cwd, ...config }, { log() {}, reconnectMs: 50 });
  t.after(async () => { connector.stop(); await rm(cwd, { recursive: true, force: true }); });
  await until(async () => (await f.call('/v1/agents')).agents[0]?.online);
  return { identity, connector };
}
test('real subprocess task via pair, owner approval, websocket and status', async t => {
  const f = await fixture(t); const { identity } = await paired(t, f);
  await assert.rejects(f.call('/v1/tasks', 'POST', { agentId: identity.id, prompt: 'hello' }), /approved/);
  await f.call(`/v1/agents/${identity.id}/approve`, 'POST', {});
  const task = await f.call('/v1/tasks', 'POST', { agentId: identity.id, prompt: 'hello ; $(not-a-shell)' });
  const done = await until(async () => { const s = await f.call(`/v1/tasks/${task.id}`); return s.status === 'completed' && s; });
  assert.equal(done.text, 'hello ; $(not-a-shell)');
  assert.ok(done.events.some(e => e.type === 'delta'));
  await assert.rejects(api(f.server, 'wrong', '/v1/agents'), /authentication/);
  assert.equal(JSON.stringify(await f.call('/v1/agents')).includes(identity.token), false);
});
test('single-use invitation and expiry', async t => {
  let now = Date.now(); const f = await fixture(t, { now: () => now, inviteTtlMs: 10 });
  const first = await f.call('/v1/invites', 'POST', {});
  await api(f.server, '', '/v1/pair', 'POST', { invite: first.invite, name: 'one', adapter: 'command' });
  await assert.rejects(api(f.server, '', '/v1/pair', 'POST', { invite: first.invite, name: 'two', adapter: 'command' }), /expired/);
  const next = await f.call('/v1/invites', 'POST', {}); now += 20;
  await assert.rejects(api(f.server, '', '/v1/pair', 'POST', { invite: next.invite, name: 'three', adapter: 'command' }), /expired/);
});
test('cancel terminates execution and disconnection never replays tasks', async t => {
  const f = await fixture(t); const { identity, connector } = await paired(t, f, { args: ['-e', 'setInterval(()=>{},1000)'] });
  await f.call(`/v1/agents/${identity.id}/approve`, 'POST', {});
  const task = await f.call('/v1/tasks', 'POST', { agentId: identity.id, prompt: 'wait' });
  await f.call(`/v1/tasks/${task.id}/cancel`, 'POST', {});
  await until(async () => (await f.call(`/v1/tasks/${task.id}`)).status === 'cancelled');
  const next = await f.call('/v1/tasks', 'POST', { agentId: identity.id, prompt: 'wait again' });
  connector.stop();
  await until(async () => (await f.call(`/v1/tasks/${next.id}`)).status === 'interrupted');
});
test('revoke denies reconnect and execution', async t => {
  const f = await fixture(t); const { identity } = await paired(t, f);
  await f.call(`/v1/agents/${identity.id}/approve`, 'POST', {});
  await f.call(`/v1/agents/${identity.id}/revoke`, 'POST', {});
  assert.equal((await f.call('/v1/agents')).agents.length, 0);
  await assert.rejects(f.call('/v1/tasks', 'POST', { agentId: identity.id, prompt: 'x' }), /approved/);
});
test('remote HTTP refused unless explicitly permitted', () => {
  assert.throws(() => validateServer('http://example.org'), /HTTPS/);
  assert.throws(() => validateServer('https://user:pass@example.org'), /credentials/);
  assert.equal(validateServer('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(validateServer('https://example.org'), 'https://example.org');
});

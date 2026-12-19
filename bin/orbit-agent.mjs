#!/usr/bin/env node
import { mkdir, readFile, writeFile, lstat } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { createRelay, secret } from '../src/relay.mjs';
import { api, startConnector, validateServer } from '../src/client.mjs';

const [action, ...argv] = process.argv.slice(2);
const opts = {}, positionals = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--')) {
    const key = argv[i].slice(2); if (Object.hasOwn(opts, key)) throw new Error(`Duplicate --${key}`);
    opts[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  } else positionals.push(argv[i]);
}
const configPath = resolve(typeof opts.config === 'string' ? opts.config : `${homedir()}/.orbit/connector.json`);
const ownerPath = resolve(typeof opts['owner-file'] === 'string' ? opts['owner-file'] : `${homedir()}/.orbit/owner-token`);
const number = (value, fallback, min, max) => { const n = value === undefined ? fallback : Number(value); if (!Number.isInteger(n) || n < min || n > max) throw new Error('Invalid numeric option'); return n; };
const flag = name => opts[name] === true;
async function saveNew(path, value) { await mkdir(dirname(path), { recursive: true, mode: 0o700 }); await writeFile(path, value, { mode: 0o600, flag: 'wx' }); }
async function privateRead(path) { const stat = await lstat(path); if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Credential file must be a regular file'); if (process.platform !== 'win32' && (stat.mode & 0o077)) throw new Error('Credential file permissions must be 0600'); return readFile(path, 'utf8'); }
async function owner() { return (process.env.ORBIT_OWNER_TOKEN || await privateRead(ownerPath)).trim(); }
function serverUrl() { if (typeof opts.server !== 'string') throw new Error('--server is required'); return validateServer(opts.server, flag('allow-insecure-http')); }
async function inviteInput() {
  if (process.env.ORBIT_INVITE) return process.env.ORBIT_INVITE.trim();
  if (!flag('invite-stdin')) throw new Error('Provide --invite-stdin and paste the one-time invitation (or use ORBIT_INVITE)');
  const input = createInterface({ input: process.stdin, output: process.stderr });
  try { return (await input.question('One-time invitation: ')).trim(); } finally { input.close(); }
}
const help = `Orbit Agent Connector — 0.1.0\n\nCommands:\n  relay [--host 127.0.0.1] [--port 8787] [--owner-file PATH]\n  invite --server URL [--owner-file PATH]\n  connect --server URL --adapter claude|codex|command --invite-stdin\n          [--name NAME] [--cwd DIR] [--command EXE] [--args-json '[]']\n          [--config PATH] [--timeout-ms 120000]\n  plugin-pair --server URL --invite-stdin [--name NAME] [--config PATH]\n          Pair the in-process DSH plugin (adapter dsh-plugin) and save its config.\n  run [--config PATH]\n  agents --server URL\n  approve AGENT_ID --server URL\n  revoke AGENT_ID --server URL\n  task AGENT_ID --prompt TEXT --server URL\n  status TASK_ID --server URL\n  cancel TASK_ID --server URL\n\nOwner commands use ORBIT_OWNER_TOKEN or --owner-file (default ~/.orbit/owner-token).\nHTTPS required except loopback; --allow-insecure-http explicitly permits test LAN HTTP.\nThe connector runs real local Agent processes. Review the relay owner and working\ndirectory first. Agent-native safety settings are not disabled.\n`;

async function main() {
  if (!action || ['help', '--help', '-h'].includes(action)) { console.log(help); return; }
  if (action === 'relay') {
    let token;
    try { token = (await privateRead(ownerPath)).trim(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; token = secret(); await saveNew(ownerPath, token + '\n'); }
    const host = typeof opts.host === 'string' ? opts.host : '127.0.0.1';
    if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !flag('allow-insecure-http')) throw new Error('Non-loopback HTTP listener requires --allow-insecure-http; put a TLS reverse proxy in front for remote access');
    const port = number(opts.port, 8787, 1, 65535);
    const statePath = resolve(typeof opts.state === 'string' ? opts.state : `${dirname(ownerPath)}/relay-state.json`);
    const relay = createRelay({ ownerToken: token, statePath });
    relay.server.on('error', error => { console.error(`Relay listener: ${error.code || error.message}`); process.exitCode = 1; });
    relay.server.listen(port, host, () => console.error(`Relay listening on ${host}:${port}. Owner token stored privately at ${ownerPath}; approved agents persisted at ${statePath}. Running tasks do not survive a restart.`));
    let closing = false;
    const stop = async () => { if (closing) return; closing = true; await relay.close(); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop); return;
  }
  if (action === 'connect') {
    const server = serverUrl(), adapter = opts.adapter;
    if (!['claude', 'codex', 'command', 'dsh'].includes(adapter)) throw new Error('--adapter must be dsh, claude, codex or command');
    const cwd = resolve(typeof opts.cwd === 'string' ? opts.cwd : process.cwd());
    const stat = await lstat(cwd); if (!stat.isDirectory()) throw new Error('--cwd must be a directory');
    const config = { version: 1, server, adapter, cwd, timeoutMs: number(opts['timeout-ms'], 120000, 1000, 600000), allowInsecure: flag('allow-insecure-http') };
    if (adapter === 'command') {
      if (typeof opts.command !== 'string') throw new Error('command adapter requires explicit local --command');
      config.command = opts.command; config.args = opts['args-json'] ? JSON.parse(opts['args-json']) : [];
      if (!Array.isArray(config.args) || config.args.some(a => typeof a !== 'string')) throw new Error('--args-json must be a string array');
    }
    // Ensure no existing credential is silently replaced or one-time invitation consumed.
    try { await lstat(configPath); throw new Error('Config already exists; choose another --config to pair a new identity'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const result = await api(server, '', '/v1/pair', 'POST', { invite: await inviteInput(), name: typeof opts.name === 'string' ? opts.name : `Orbit ${adapter}`, adapter });
    config.id = result.id; config.token = result.token;
    await saveNew(configPath, JSON.stringify(config, null, 2) + '\n');
    console.error(`Paired as ${config.id}. Owner must approve this identity before tasks can run.`);
    run(config); return;
  }
  if (action === 'run') { const config = JSON.parse(await privateRead(configPath)); if (config.version !== 1) throw new Error('Unsupported config version'); config.server = validateServer(config.server, config.allowInsecure === true); run(config); return; }
  if (action === 'plugin-pair') {
    const server = serverUrl()
    const identityName = typeof opts.name === 'string' ? opts.name : 'Orbit DSH'
    const result = await api(server, '', '/v1/pair', 'POST', { invite: await inviteInput(), name: identityName, adapter: 'dsh-plugin' })
    const pluginPath = resolve(typeof opts.config === 'string' ? opts.config : `${homedir()}/.orbit/plugin.json`)
    try { await lstat(pluginPath); throw new Error('Plugin config already exists; choose another --config') } catch (e) { if (e.code !== 'ENOENT') throw e }
    await saveNew(pluginPath, JSON.stringify({ version: 1, server, id: result.id, token: result.token, name: identityName }, null, 2) + '\n')
    console.error(`Paired plugin identity ${result.id} and saved ${pluginPath}. Owner must approve it on the watch.`)
    console.error('Install plugin/dsh from this repository into the running DSH profile, then restart DSH. See plugin/dsh/README.md.')
    return
  }
  const server = serverUrl(), token = await owner(); let result;
  if (action === 'invite') result = await api(server, token, '/v1/invites', 'POST', {});
  else if (action === 'agents') result = await api(server, token, '/v1/agents');
  else if (['approve', 'revoke'].includes(action)) { if (!/^[\w-]+$/.test(positionals[0] || '')) throw new Error('Agent ID required'); result = await api(server, token, `/v1/agents/${positionals[0]}/${action}`, 'POST', {}); }
  else if (action === 'task') { if (!positionals[0] || typeof opts.prompt !== 'string') throw new Error('Agent ID and --prompt required'); result = await api(server, token, '/v1/tasks', 'POST', { agentId: positionals[0], prompt: opts.prompt }); }
  else if (['status', 'cancel'].includes(action)) { if (!/^[\w-]+$/.test(positionals[0] || '')) throw new Error('Task ID required'); result = await api(server, token, `/v1/tasks/${positionals[0]}${action === 'cancel' ? '/cancel' : ''}`, action === 'cancel' ? 'POST' : 'GET', action === 'cancel' ? {} : undefined); }
  else throw new Error(`Unknown command: ${action}`);
  console.log(JSON.stringify(result, null, 2));
}
function run(config) { const connector = startConnector(config); process.once('SIGINT', () => connector.stop()); process.once('SIGTERM', () => connector.stop()); }
main().catch(error => { console.error(`Error: ${error.message}`); process.exitCode = 1; });

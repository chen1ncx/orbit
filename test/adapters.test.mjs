import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mock } from 'node:test';
import { executeTask } from '../src/adapters.mjs';

const run = (code, options = {}) => executeTask({
  adapter: 'command',
  command: process.execPath,
  args: ['-e', code],
  prompt: '',
  cwd: process.cwd(),
  ...options,
});

test('writes prompt to stdin, closes it, and keeps stderr out of final text', async () => {
  const events = [];
  const prompt = 'hello\n世界; $(echo not-a-shell)\n';
  const result = await run(`
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', part => input += part);
    process.stdin.on('end', () => {
      process.stderr.write('diagnostic');
      process.stdout.write(input);
    });
  `, { prompt, onEvent: (event) => events.push(event) });
  assert.deepEqual(result, { text: prompt });
  assert.equal(events.filter((event) => event.stream === 'stdout').map((event) => event.text).join(''), prompt);
  assert.equal(events.filter((event) => event.stream === 'stderr').map((event) => event.text).join(''), 'diagnostic');
  assert.ok(events.every((event) => event.type === 'delta'));
});

test('passes cwd and arguments literally, without shell expansion', async () => {
  const args = ['; echo INJECTED', '$(echo INJECTED)', '`echo INJECTED`', '*', 'a b', '"quoted"'];
  const result = await run('process.stdout.write(JSON.stringify({ args: process.argv.slice(1), cwd: process.cwd() }))', {
    args: ['-e', 'process.stdout.write(JSON.stringify({ args: process.argv.slice(1), cwd: process.cwd() }))', '--', ...args],
  });
  assert.deepEqual(JSON.parse(result.text), { args, cwd: process.cwd() });
});

test('a shell command string is not treated as an executable shell expression', async () => {
  await assert.rejects(run('', { command: `${process.execPath}; echo INJECTED` }), /Failed to start task/);
});

test('rejects nonzero exit without exposing stderr', async () => {
  await assert.rejects(run("process.stderr.write('secret diagnostic'); process.exitCode = 7"), (error) => {
    assert.equal(error.message, 'Task exited with code 7');
    assert.ok(!error.message.includes('secret'));
    return true;
  });
});

test('rejects missing commands and invalid working directories', async () => {
  await assert.rejects(run('', { command: '/nonexistent/orbit-command' }), /Failed to start task/);
  await assert.rejects(run('', { cwd: '/nonexistent/orbit-directory' }), /Working directory/);
  await assert.rejects(run('', { cwd: fileURLToPath(import.meta.url) }), /Working directory/);
});

test('rejects unsupported adapters and malformed options', async () => {
  await assert.rejects(run('', { adapter: 'mock' }), /Unsupported adapter/);
  await assert.rejects(run('', { prompt: null }), /Prompt must be a string/);
  await assert.rejects(run('', { args: ['a', 2] }), /Invalid command arguments/);
  await assert.rejects(run('', { args: ['\0'] }), /Invalid command arguments/);
  await assert.rejects(run('', { command: '' }), /Invalid task command/);
  await assert.rejects(run('', { timeoutMs: 0 }), /Invalid task timeout/);
  await assert.rejects(run('', { signal: {} }), /Invalid abort signal/);
  await assert.rejects(run('', { onEvent: 'no' }), /Invalid event handler/);
});

test('honors an already-aborted signal before launch', async () => {
  await assert.rejects(run('process.stdout.write("should not run")', { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('cancels a running task and stops emitting deltas', async () => {
  const controller = new AbortController();
  const events = [];
  await assert.rejects(run('process.stdout.write("ready"); setInterval(() => process.stdout.write("tick"), 20)', {
    signal: controller.signal,
    onEvent(event) {
      events.push(event);
      if (event.text.includes('ready')) controller.abort();
    },
  }), { name: 'AbortError' });
  assert.equal(events.map((event) => event.text).join(''), 'ready');
});

test('times out and kills a task that ignores SIGTERM', async () => {
  await assert.rejects(run('process.on("SIGTERM", () => {}); setInterval(() => {}, 100)', { timeoutMs: 100 }), {
    name: 'TimeoutError', message: 'Task timed out',
  });
});

test('cancellation kills descendants even when the parent exits on SIGTERM', {
  skip: process.platform === 'win32',
}, async () => {
  const controller = new AbortController();
  let descendantPid;
  const descendant = `
    process.on('SIGTERM', () => {});
    process.stdout.write(String(process.pid));
    setInterval(() => {}, 100);
  `;
  try {
    await assert.rejects(run(`
      const { spawn } = require('node:child_process');
      spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: ['ignore', 'inherit', 'inherit'] });
      setInterval(() => {}, 100);
    `, {
      signal: controller.signal,
      onEvent(event) {
        descendantPid = Number(event.text);
        controller.abort();
      },
    }), { name: 'AbortError' });
    assert.ok(Number.isInteger(descendantPid) && descendantPid > 0);
    // SIGKILL delivery is asynchronous. Allow the OS a short scheduling
    // window, while distinguishing genuinely running children from zombies.
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        process.kill(descendantPid, 0);
      } catch (error) {
        if (error.code === 'ESRCH') return;
        throw error;
      }
      // Some containers do not promptly reap orphaned children; zombies are
      // terminated, not surviving workers.
      const stat = await readFile(`/proc/${descendantPid}/stat`, 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (stat === null || /^\d+ \(.*\) Z /.test(stat)) return;
      await delay(20);
    }
    assert.fail('descendant must be terminated');
  } finally {
    if (Number.isInteger(descendantPid) && descendantPid > 0) {
      try { process.kill(descendantPid, 'SIGKILL'); } catch { /* Already terminated. */ }
    }
  }
});

test('caps combined stdout and stderr output at 256 KiB', async () => {
  await assert.rejects(run(`
    process.stdout.write('a'.repeat(128 * 1024));
    process.stderr.write('b'.repeat(128 * 1024 + 1));
  `), { name: 'OutputLimitError' });
});

test('allows exactly 256 KiB and limits individual unicode deltas', async () => {
  const events = [];
  const result = await run("process.stdout.write('🙂'.repeat(65536))", { onEvent: (event) => events.push(event) });
  assert.equal(Buffer.byteLength(result.text), 256 * 1024);
  assert.equal(result.text, '🙂'.repeat(65536));
  assert.ok(events.every((event) => event.text.length <= 8192 && !event.text.includes('\ufffd')));
  assert.equal(events.map((event) => event.text).join(''), result.text);
});

test('event handler failure rejects and cleans up the child', async () => {
  await assert.rejects(run('process.stdout.write("ready"); setInterval(() => {}, 100)', {
    onEvent() { throw new Error('private callback detail'); },
  }), { message: 'Task event handler failed' });
});

test('each execution starts fresh instead of reusing a process', async () => {
  const first = await run('process.stdout.write(String(process.pid))');
  const second = await run('process.stdout.write(String(process.pid))');
  assert.notEqual(first.text, second.text);
});

test('built-in adapters ignore caller-supplied CLI arguments', async () => {
  // Node rejects the fixed Claude flags / Codex subcommand. If caller args
  // were used, this would succeed and print an unsafe marker instead.
  for (const adapter of ['claude', 'codex']) {
    await assert.rejects(run('', {
      adapter,
      args: ['-e', 'process.stdout.write("UNSAFE"); process.exit(0)'],
    }), /Task exited with code/);
  }
});

async function fakeDsh(code, options = {}) {
  const spawn = childProcess.spawn;
  // Intercept only executable selection; use a real Node subprocess for stdin,
  // pipes, exit codes, and byte limits, without creating extra fixture files.
  const mocked = mock.method(childProcess, 'spawn', (command, args, settings) => {
    assert.equal(command, 'dsh');
    assert.deepEqual(args, ['--profile', 'headless', '--json', '--approval-policy', 'never', '-']);
    assert.equal(settings.shell, false);
    return spawn(process.execPath, ['-e', code], settings);
  });
  syncBuiltinESMExports();
  try {
    return await executeTask({ adapter: 'dsh', prompt: '', ...options });
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
}

test('DSH validates fixed safe arguments, stdin, and emits only completed final text', async () => {
  const events = [];
  const prompt = 'a fresh DSH task\n世界';
  const result = await fakeDsh(`
    let prompt = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => prompt += chunk);
    process.stdin.on('end', () => {
      const write = value => process.stdout.write(JSON.stringify(value) + '\\n');
      process.stderr.write('private startup log');
      write({ type: 'thinking', text: 'private reasoning' });
      write({ type: 'tool_call', input: 'private arguments' });
      write({ type: 'tool_result', result: 'private output' });
      write({ type: 'text', text: 'intermediate answer' });
      write({ type: 'final', reason: { kind: 'completed' }, text: prompt });
    });
  `, { prompt, args: ['--dangerously-skip-permissions'], onEvent: (event) => events.push(event) });
  assert.deepEqual(result, { text: prompt });
  assert.deepEqual(events, [{ type: 'delta', stream: 'stdout', text: prompt }]);
});

test('DSH rejects malformed, missing, duplicate, or non-completed final events', async () => {
  const completed = { type: 'final', reason: { kind: 'completed' }, text: 'answer' };
  const outputs = [
    'not JSON\n',
    '{"type":"final"',
    'null\n',
    JSON.stringify({ type: 'text', text: 'not final' }),
    JSON.stringify({ ...completed, reason: null }),
    JSON.stringify({ ...completed, reason: { kind: 'cancelled' } }),
    JSON.stringify({ ...completed, reason: { kind: 'error' } }),
    JSON.stringify({ ...completed, text: 1 }),
    `${JSON.stringify(completed)}\n${JSON.stringify(completed)}`,
    `${JSON.stringify(completed)}\n${JSON.stringify({ type: 'text', text: 'after final' })}`,
  ];
  for (const output of outputs) {
    const events = [];
    await assert.rejects(fakeDsh(`process.stdout.write(${JSON.stringify(output)})`, {
      onEvent: (event) => events.push(event),
    }), { message: 'DSH task did not return a valid completed final' });
    assert.deepEqual(events, []);
  }
});

test('DSH requires exit zero even with a completed final', async () => {
  const events = [];
  await assert.rejects(fakeDsh(`
    console.log(JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: 'not accepted' }));
    process.exitCode = 9;
  `, { onEvent: (event) => events.push(event) }), { message: 'Task exited with code 9' });
  assert.deepEqual(events, []);
});

test('DSH counts suppressed stdout and stderr toward raw byte limits', async () => {
  for (const stream of ['stdout', 'stderr']) {
    const events = [];
    await assert.rejects(fakeDsh(`process.${stream}.write('x'.repeat(256 * 1024 + 1))`, {
      onEvent: (event) => events.push(event),
    }), { name: 'OutputLimitError' });
    assert.deepEqual(events, []);
  }
});

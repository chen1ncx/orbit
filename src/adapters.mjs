import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

const OUTPUT_LIMIT = 256 * 1024;
const DELTA_LIMIT = 8192;
const KILL_GRACE_MS = 1000;

function taskError(message, name = 'Error') {
  const error = new Error(message);
  error.name = name;
  return error;
}

/**
 * Execute a fresh task, never attach to an existing agent session.
 * command/cwd/args must come from trusted, explicit LOCAL configuration.
 * The caller must never populate them from a remote task payload.
 */
export async function executeTask({
  adapter,
  prompt,
  cwd = process.cwd(),
  signal,
  onEvent,
  command,
  args = [],
  timeoutMs = 120000,
}) {
  if (!['command', 'claude', 'codex', 'dsh'].includes(adapter)) {
    throw taskError('Unsupported adapter');
  }
  if (typeof prompt !== 'string') throw taskError('Prompt must be a string');
  if (typeof cwd !== 'string' || !cwd) throw taskError('Invalid working directory');
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw taskError('Invalid abort signal');
  }
  if (onEvent !== undefined && typeof onEvent !== 'function') {
    throw taskError('Invalid event handler');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw taskError('Invalid task timeout');
  }

  let executable;
  let argv;
  if (adapter === 'claude') {
    executable = command ?? 'claude';
    argv = ['-p', '--output-format', 'text'];
  } else if (adapter === 'codex') {
    executable = command ?? 'codex';
    argv = ['exec', '--skip-git-repo-check', '-'];
  } else if (adapter === 'dsh') {
    executable = command ?? 'dsh';
    argv = ['--profile', 'headless', '--json', '--approval-policy', 'never', '-'];
  } else {
    executable = command;
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
      throw taskError('Invalid command arguments');
    }
    argv = [...args];
  }
  if (typeof executable !== 'string' || !executable || executable.includes('\0')) {
    throw taskError('Invalid task command');
  }
  if (signal?.aborted) throw taskError('Task aborted', 'AbortError');
  try {
    if (!(await stat(cwd)).isDirectory()) throw new Error();
  } catch {
    throw taskError('Working directory does not exist or is not a directory');
  }
  if (signal?.aborted) throw taskError('Task aborted', 'AbortError');

  return new Promise((resolve, reject) => {
    const posix = process.platform !== 'win32';
    let child;
    let text = '';
    let jsonOutput = '';
    let totalBytes = 0;
    let failure;
    let settled = false;
    let taskTimer;
    let killTimer;
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };

    function cleanup() {
      clearTimeout(taskTimer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
    }

    function finish(error) {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve({ text });
    }

    function kill(sig) {
      if (!child?.pid) return;
      if (posix) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Platforms without process-group support fall back to the child.
        }
      }
      try { child.kill(sig); } catch { /* The process may already be gone. */ }
    }

    function stop(error) {
      if (failure || settled) return;
      failure = error;
      clearTimeout(taskTimer);
      kill('SIGTERM');
      child?.stdin.destroy();
      if (!child?.pid) return finish(error);
      // Keep this timer even if the parent exits: descendants may ignore TERM.
      killTimer = setTimeout(() => {
        kill('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
        finish(error);
      }, KILL_GRACE_MS);
    }

    function abort() {
      stop(taskError('Task aborted', 'AbortError'));
    }

    function emit(stream, value) {
      if (!value || failure || settled) return;
      if (stream === 'stdout') text += value;
      if (!onEvent) return;
      for (let start = 0; start < value.length;) {
        let end = Math.min(start + DELTA_LIMIT, value.length);
        // Do not split a UTF-16 surrogate pair across deltas.
        const last = value.charCodeAt(end - 1);
        if (end < value.length && last >= 0xd800 && last <= 0xdbff) end--;
        try {
          onEvent({ type: 'delta', text: value.slice(start, end), stream });
        } catch {
          stop(taskError('Task event handler failed'));
          return;
        }
        if (failure || settled) return;
        start = end;
      }
    }

    function receive(stream, chunk) {
      if (failure || settled) return;
      totalBytes += chunk.length;
      if (totalBytes > OUTPUT_LIMIT) {
        stop(taskError('Task output exceeded 256 KiB', 'OutputLimitError'));
        return;
      }
      if (adapter === 'dsh') {
        // Never expose DSH reasoning, tool arguments/results, or log output.
        if (stream === 'stdout') jsonOutput += decoders.stdout.write(chunk);
        return;
      }
      emit(stream, decoders[stream].write(chunk));
    }

    function emitDshFinal() {
      let final;
      try {
        jsonOutput += decoders.stdout.end();
        for (const line of jsonOutput.split('\n')) {
          if (!line.trim()) continue;
          const event = JSON.parse(line);
          if (!event || Array.isArray(event) || typeof event.type !== 'string' || final) {
            throw new Error();
          }
          if (event.type === 'final') final = event;
        }
        if (!final || typeof final.text !== 'string' || final.reason?.kind !== 'completed') {
          throw new Error();
        }
      } catch {
        stop(taskError('DSH task did not return a valid completed final'));
        return;
      }
      emit('stdout', final.text);
    }

    try {
      child = spawn(executable, argv, {
        cwd,
        shell: false,
        detached: posix,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      finish(taskError('Failed to start task'));
      return;
    }

    child.stdout.on('data', (chunk) => receive('stdout', chunk));
    child.stderr.on('data', (chunk) => receive('stderr', chunk));
    child.on('error', () => stop(taskError('Failed to start task')));
    child.stdin.on('error', (error) => {
      // A command may legitimately finish without reading its entire input.
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') {
        stop(taskError('Failed to write task input'));
      }
    });
    child.on('exit', (code, exitSignal) => {
      if (!failure && (code !== 0 || exitSignal)) {
        stop(taskError(exitSignal ? `Task terminated by ${exitSignal}` : `Task exited with code ${code}`));
      }
    });
    child.on('close', (code, exitSignal) => {
      if (failure || settled) return;
      if (code !== 0 || exitSignal) {
        stop(taskError(exitSignal ? `Task terminated by ${exitSignal}` : `Task exited with code ${code}`));
        return;
      }
      if (adapter === 'dsh') {
        emitDshFinal();
      } else {
        emit('stdout', decoders.stdout.end());
        emit('stderr', decoders.stderr.end());
      }
      if (!failure) finish();
    });
    signal?.addEventListener('abort', abort, { once: true });
    taskTimer = setTimeout(() => stop(taskError('Task timed out', 'TimeoutError')), timeoutMs);
    if (signal?.aborted) abort();
    if (!failure) child.stdin.end(prompt);
  });
}

/**
 * A pre-framing daemon unlinks `{name}.sock` and `{name}.pid` after SIGTERM,
 * and that handler can run after the replacement is already listening.
 * The framed socket must still accept a request once the old process exits.
 *
 * IPC requests use the default 5s client timeout.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import {
  type ServerConfig,
  getConfigHash,
  getLegacyPidPath,
  getLegacySocketPath,
  getPidPath,
  getSocketDir,
  getSocketPath,
} from '../../src/config';
import {
  type DaemonRequest,
  isProcessRunning,
  startDaemonIpcServer,
  writePidFile,
} from '../../src/daemon';
import { isDaemonValid, sendDaemonRequest } from '../../src/daemon-client';

const config: ServerConfig = { command: 'true', args: ['replace-test'] };

function unlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}

function waitForReadyFile(path: string): Promise<void> {
  if (existsSync(path)) return Promise.resolve();
  const dir = dirname(path);
  const base = basename(path);
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let settled = false;
  const finish = (error?: Error) => {
    if (settled) return;
    settled = true;
    watcher.close();
    if (error) reject(error);
    else resolve();
  };
  const watcher = watch(dir, (_, filename) => {
    if (filename !== base || !existsSync(path)) return;
    finish();
  });
  watcher.on('error', (error) => {
    finish(error);
  });
  if (existsSync(path)) {
    finish();
  }
  return promise;
}

const oldDaemonScript = `
import { unlinkSync, writeFileSync } from 'node:fs';
const sock = process.env.LEGACY_SOCK;
const pid = process.env.LEGACY_PID;
const ready = process.env.READY_FILE;
if (!sock || !pid || !ready) process.exit(2);
// Delayed unlink has to run on this process's clock. A fake timer in the
// parent cannot postpone another process's SIGTERM handler.
process.on('SIGTERM', () => {
  setTimeout(() => {
    try { unlinkSync(sock); } catch {}
    try { unlinkSync(pid); } catch {}
    process.exit(0);
  }, 400);
});
writeFileSync(ready, 'ready');
setInterval(() => {}, 1000000);
`;

describe('daemon replacement', () => {
  test('a slow pre-framing exit cannot delete the framed socket', async () => {
    const name = `replace-${process.pid}-${Date.now()}`;
    const legacySock = getLegacySocketPath(name);
    const legacyPid = getLegacyPidPath(name);
    const framed = getSocketPath(name, process.pid);
    const ready = `${getSocketDir()}/${name}.ready`;
    mkdirSync(getSocketDir(), { recursive: true, mode: 0o700 });

    const proc = Bun.spawn(['bun', '-e', oldDaemonScript], {
      env: {
        ...process.env,
        LEGACY_SOCK: legacySock,
        LEGACY_PID: legacyPid,
        READY_FILE: ready,
      },
      stdout: 'ignore',
      stderr: 'pipe',
    });

    let ipc: { stop: () => void } | null = null;
    try {
      await waitForReadyFile(ready);

      writeFileSync(
        legacyPid,
        JSON.stringify({
          pid: proc.pid,
          configHash: getConfigHash(config),
          startedAt: new Date().toISOString(),
        }),
      );
      writeFileSync(legacySock, '');

      expect(isDaemonValid(name, config)).toBe(false);
      expect(isProcessRunning(proc.pid)).toBe(true);

      writePidFile(name, getConfigHash(config), framed);
      ipc = startDaemonIpcServer(framed, async (data) => {
        const request = JSON.parse(data.toString('utf8')) as DaemonRequest;
        return {
          id: request.id,
          success: true,
          data: request.args?.blob ?? null,
        };
      });

      const blob = 'x'.repeat(120_000);
      expect(blob.length).toBeGreaterThan(8192);
      const first = await sendDaemonRequest(framed, {
        id: 'first',
        type: 'callTool',
        toolName: 'comment',
        args: { blob },
      });
      expect(first.success).toBe(true);
      expect(first.data).toBe(blob);

      const code = await proc.exited;
      expect(code).toBe(0);
      expect(existsSync(legacySock)).toBe(false);
      expect(existsSync(legacyPid)).toBe(false);
      expect(existsSync(framed)).toBe(true);

      const second = await sendDaemonRequest(framed, {
        id: 'second',
        type: 'callTool',
        toolName: 'comment',
        args: { blob },
      });
      expect(second.success).toBe(true);
      expect(second.data).toBe(blob);
    } finally {
      ipc?.stop();
      proc.kill();
      unlink(ready);
      unlink(legacySock);
      unlink(legacyPid);
      unlink(framed);
      unlink(getPidPath(name));
    }
  }, 15000);
});

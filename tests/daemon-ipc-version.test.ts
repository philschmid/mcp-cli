/**
 * Pid files from before newline framing have no ipcVersion and use
 * `{name}.sock`. A still-running process recorded there is left alone:
 * the pid may have been reused, so this version does not signal it.
 * Its exit unlink must not share the framed socket path.
 */

import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  type ServerConfig,
  getDaemonIpcDir,
  getConfigHash,
  getLegacyPidPath,
  getLegacySocketPath,
  getPidPath,
  getSocketDir,
  getSocketPath,
} from '../src/config';
import {
  DAEMON_IPC_VERSION,
  isCurrentDaemonIpc,
  isMcpCliDaemonProcess,
  isProcessRunning,
  readPidFile,
  releaseDaemonFiles,
  removeLegacyDaemonFiles,
  removePidFile,
  removeSocketFile,
  releaseStalePidFile,
  startDaemonIpcServer,
  writePidFile,
} from '../src/daemon';
import {
  cleanupOrphanedDaemons,
  isDaemonValid,
  legacyServerNameFromPidFile,
  sendDaemonRequest,
} from '../src/daemon-client';

const config: ServerConfig = { command: 'true', args: ['ipc-version-test'] };

function ensureSocketDir(): void {
  mkdirSync(getSocketDir(), { recursive: true, mode: 0o700 });
  mkdirSync(getDaemonIpcDir(), { recursive: true, mode: 0o700 });
}

const deadSocketScript =
  'Bun.listen({ unix: process.env.SOCK, socket: { data() {} } }); console.log("ready"); setInterval(() => {}, 1e9);';

async function bindThenKillSocket(socketPath: string): Promise<void> {
  const proc = Bun.spawn(['bun', '-e', deadSocketScript], {
    env: { ...process.env, SOCK: socketPath },
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const reader = proc.stdout.getReader();
  const { value, done } = await reader.read();
  reader.releaseLock();
  const text = done || !value ? '' : new TextDecoder().decode(value);
  if (!text.includes('ready') || !existsSync(socketPath)) {
    proc.kill('SIGKILL');
    await proc.exited;
    throw new Error(`listener did not bind ${socketPath}: ${text}`);
  }
  proc.kill('SIGKILL');
  await proc.exited;
  if (!existsSync(socketPath)) {
    throw new Error(`socket inode was removed on stop: ${socketPath}`);
  }
}

/**
 * Command line matches `bun run <dir>/daemon.ts --daemon ...` but the process
 * does not serve MCP. The interval keeps that other process alive until
 * SIGTERM; this test cannot fake the other process's clock.
 */
function spawnMarkedDaemon(): {
  proc: Bun.Subprocess;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-cli-id-'));
  const script = join(dir, 'daemon.ts');
  writeFileSync(script, 'setInterval(() => {}, 1e9);\n');
  const proc = Bun.spawn(
    ['bun', 'run', script, '--daemon', 'identity', '{}'],
    {
      stdout: 'ignore',
      stderr: 'ignore',
    },
  );
  return {
    proc,
    cleanup: () => {
      proc.kill();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('daemon ipc version', () => {
  test('missing or different ipcVersion is not the framed protocol', () => {
    expect(isCurrentDaemonIpc(null)).toBe(false);
    expect(isCurrentDaemonIpc(undefined)).toBe(false);
    expect(isCurrentDaemonIpc({})).toBe(false);
    expect(isCurrentDaemonIpc({ ipcVersion: DAEMON_IPC_VERSION - 1 })).toBe(
      false,
    );
    expect(isCurrentDaemonIpc({ ipcVersion: DAEMON_IPC_VERSION })).toBe(true);
  });

  test('framed ipc paths are not the pre-framing names', () => {
    const name = 'paths';
    expect(getSocketPath(name, 10)).not.toBe(getLegacySocketPath(name));
    expect(getPidPath(name)).not.toBe(getLegacyPidPath(name));
    expect(getSocketPath(name, 10)).not.toBe(getSocketPath(name, 11));
  });

  test('framed pid files stay out of the legacy flat namespace', () => {
    const name = 'review-alpha';
    const legacyName = `${name}.ipc${DAEMON_IPC_VERSION}`;
    expect(getLegacyPidPath(legacyName)).not.toBe(getPidPath(name));
    expect(getLegacySocketPath(legacyName)).not.toBe(getSocketPath(name, 10));
    expect(getPidPath(name)).not.toBe(getPidPath(legacyName));
    expect(dirname(getPidPath(name))).toBe(getDaemonIpcDir());
    expect(dirname(getLegacyPidPath(legacyName))).toBe(getSocketDir());
    expect(basename(getPidPath(name))).toMatch(/^[0-9a-f]{32}\.pid$/);
    expect(getPidPath(name)).not.toContain(name);

    const longName = 'n'.repeat(88);
    const longSocket = getSocketPath(longName, 12345);
    expect(longSocket.length).toBeLessThanOrEqual(103);
    expect(longSocket.length).toBe(getSocketPath('n'.repeat(400), 12345).length);
    expect(getLegacySocketPath(longName).length).toBeGreaterThan(103);
  });

  test('writePidFile records the current ipc version and socket', () => {
    const name = `ipc-write-${process.pid}`;
    const socketPath = getSocketPath(name, process.pid);
    try {
      writePidFile(name, 'abc', socketPath);
      expect(readPidFile(name)?.ipcVersion).toBe(DAEMON_IPC_VERSION);
      expect(readPidFile(name)?.socketPath).toBe(socketPath);
    } finally {
      removePidFile(name);
    }
  });

  test('a running pre-framing daemon is left alone without deleting framed files', async () => {
    const name = `ipc-old-${process.pid}-${Date.now()}`;
    const proc = Bun.spawn(['sleep', '60'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const legacyPid = getLegacyPidPath(name);
    const legacySock = getLegacySocketPath(name);
    const framedSock = getSocketPath(name, process.pid);
    let listener: { stop: (closeActiveConnections?: boolean) => void } | null =
      null;
    try {
      ensureSocketDir();
      writeFileSync(
        legacyPid,
        JSON.stringify({
          pid: proc.pid,
          configHash: getConfigHash(config),
          startedAt: new Date(0).toISOString(),
        }),
      );
      listener = Bun.listen({
        unix: legacySock,
        socket: {
          data() {},
        },
      });
      writeFileSync(framedSock, 'framed');

      expect(isDaemonValid(name, config)).toBe(false);
      expect(isProcessRunning(proc.pid)).toBe(true);
      expect(proc.exitCode).toBeNull();
      expect(existsSync(framedSock)).toBe(true);
      expect(existsSync(legacyPid)).toBe(true);
      expect(existsSync(legacySock)).toBe(true);
    } finally {
      proc.kill();
      listener?.stop(true);
      removeLegacyDaemonFiles(name);
      removeSocketFile(framedSock);
      removePidFile(name);
    }
  });

  test('a dead pre-framing pid is removed without touching framed files', async () => {
    const name = `ipc-dead-${process.pid}-${Date.now()}`;
    const proc = Bun.spawn(['sleep', '60'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    proc.kill();
    await proc.exited;
    const legacyPid = getLegacyPidPath(name);
    const legacySock = getLegacySocketPath(name);
    const framedSock = getSocketPath(name, process.pid);
    const framedPid = getPidPath(name);
    try {
      ensureSocketDir();
      writeFileSync(
        legacyPid,
        JSON.stringify({
          pid: proc.pid,
          configHash: getConfigHash(config),
          startedAt: new Date(0).toISOString(),
        }),
      );
      writeFileSync(legacySock, '');
      writeFileSync(framedSock, 'framed');
      writeFileSync(framedPid, 'framed');

      expect(isDaemonValid(name, config)).toBe(false);
      expect(existsSync(legacyPid)).toBe(false);
      expect(existsSync(legacySock)).toBe(false);
      expect(existsSync(framedSock)).toBe(true);
      expect(existsSync(framedPid)).toBe(true);
    } finally {
      removeLegacyDaemonFiles(name);
      removeSocketFile(framedSock);
      removePidFile(name);
    }
  });

  test('config mismatch does not signal an unrelated pid', () => {
    const name = `ipc-hash-${process.pid}-${Date.now()}`;
    const proc = Bun.spawn(['sleep', '60'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const socketPath = getSocketPath(name, proc.pid);
    try {
      ensureSocketDir();
      writeFileSync(
        getPidPath(name),
        JSON.stringify({
          pid: proc.pid,
          configHash: 'different',
          startedAt: new Date().toISOString(),
          ipcVersion: DAEMON_IPC_VERSION,
          socketPath,
        }),
      );
      writeFileSync(socketPath, '');

      expect(isDaemonValid(name, config)).toBe(false);
      expect(isMcpCliDaemonProcess(proc.pid)).toBe(false);
      expect(isProcessRunning(proc.pid)).toBe(true);
      expect(proc.exitCode).toBeNull();
      expect(existsSync(socketPath)).toBe(true);
      expect(existsSync(getPidPath(name))).toBe(true);
    } finally {
      proc.kill();
      removePidFile(name);
      removeSocketFile(socketPath);
    }
  });

  test('a missing framed socket does not signal an unrelated pid', () => {
    const name = `ipc-missing-${process.pid}-${Date.now()}`;
    const proc = Bun.spawn(['sleep', '60'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const socketPath = getSocketPath(name, proc.pid);
    try {
      ensureSocketDir();
      writeFileSync(
        getPidPath(name),
        JSON.stringify({
          pid: proc.pid,
          configHash: getConfigHash(config),
          startedAt: new Date().toISOString(),
          ipcVersion: DAEMON_IPC_VERSION,
          socketPath,
        }),
      );

      expect(isDaemonValid(name, config)).toBe(false);
      expect(isProcessRunning(proc.pid)).toBe(true);
      expect(proc.exitCode).toBeNull();
      expect(existsSync(getPidPath(name))).toBe(false);
    } finally {
      proc.kill();
      removePidFile(name);
      removeSocketFile(socketPath);
    }
  });

  test('config mismatch signals a verified mcp-cli daemon', async () => {
    const name = `ipc-verified-${process.pid}-${Date.now()}`;
    const marked = spawnMarkedDaemon();
    const socketPath = getSocketPath(name, marked.proc.pid);
    try {
      ensureSocketDir();
      writeFileSync(socketPath, '');
      writeFileSync(
        getPidPath(name),
        JSON.stringify({
          pid: marked.proc.pid,
          configHash: 'different',
          startedAt: new Date().toISOString(),
          ipcVersion: DAEMON_IPC_VERSION,
          socketPath,
        }),
      );

      expect(isMcpCliDaemonProcess(marked.proc.pid)).toBe(true);
      expect(isDaemonValid(name, config)).toBe(false);
      await marked.proc.exited;
      expect(isProcessRunning(marked.proc.pid)).toBe(false);
      expect(existsSync(socketPath)).toBe(true);
      expect(existsSync(getPidPath(name))).toBe(true);
    } finally {
      marked.cleanup();
      removePidFile(name);
      removeSocketFile(socketPath);
    }
  });

  test('releaseDaemonFiles does not delete a replacement pid file', () => {
    const name = `ipc-release-${process.pid}-${Date.now()}`;
    const oldPid = 1_000_000 + (process.pid % 1000);
    const oldSock = getSocketPath(name, oldPid);
    const newSock = getSocketPath(name, process.pid);
    try {
      ensureSocketDir();
      writeFileSync(oldSock, '');
      writeFileSync(
        getPidPath(name),
        JSON.stringify({
          pid: oldPid,
          configHash: 'old',
          startedAt: new Date().toISOString(),
          ipcVersion: DAEMON_IPC_VERSION,
          socketPath: oldSock,
        }),
      );
      writePidFile(name, 'new', newSock);
      writeFileSync(newSock, '');

      releaseDaemonFiles(name, oldPid, oldSock);

      expect(existsSync(oldSock)).toBe(false);
      expect(existsSync(newSock)).toBe(true);
      expect(readPidFile(name)?.pid).toBe(process.pid);
      expect(readPidFile(name)?.socketPath).toBe(newSock);
    } finally {
      removePidFile(name);
      removeSocketFile(oldSock);
      removeSocketFile(newSock);
    }
  });

  test('a current daemon with a matching config is kept', () => {
    const name = `ipc-new-${process.pid}-${Date.now()}`;
    const proc = Bun.spawn(['sleep', '60'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const pidPath = getPidPath(name);
    const socketPath = getSocketPath(name, proc.pid);
    try {
      ensureSocketDir();
      writePidFile(name, getConfigHash(config), socketPath);
      const current = readPidFile(name);
      writeFileSync(
        pidPath,
        JSON.stringify({ ...current, pid: proc.pid, socketPath }),
      );
      writeFileSync(socketPath, '');

      expect(isDaemonValid(name, config)).toBe(true);
      expect(isProcessRunning(proc.pid)).toBe(true);
      expect(existsSync(pidPath)).toBe(true);
    } finally {
      proc.kill();
      removePidFile(name);
      removeSocketFile(socketPath);
    }
  });

  test('an 88-byte server name still accepts a framed request', async () => {
    const name = `L${'n'.repeat(87)}`;
    expect(name.length).toBe(88);
    const socketPath = getSocketPath(name, process.pid);
    expect(socketPath.length).toBeLessThanOrEqual(103);
    expect(getLegacySocketPath(name).length).toBeGreaterThan(socketPath.length);
    ensureSocketDir();
    const ipc = startDaemonIpcServer(socketPath, async (data) => {
      const request = JSON.parse(data.toString('utf8')) as { id: string };
      return { id: request.id, success: true, data: 'pong' };
    });
    try {
      const response = await sendDaemonRequest(socketPath, {
        id: 'long-name',
        type: 'ping',
      });
      expect(response.success).toBe(true);
      expect(response.data).toBe('pong');
    } finally {
      ipc.stop();
      removeSocketFile(socketPath);
    }
  });

  test('orphan cleanup uses the hashed pid file, not the server name', async () => {
    const name = `review-alpha-${process.pid}-${Date.now()}`;
    const legacyName = `${name}.ipc${DAEMON_IPC_VERSION}`;
    expect(legacyServerNameFromPidFile(`${legacyName}.pid`)).toBe(legacyName);
    expect(legacyServerNameFromPidFile(`/tmp/${legacyName}.pid`)).toBe(
      legacyName,
    );
    const stale = Bun.spawn(['sleep', '60'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const live = Bun.spawn(['sleep', '60'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const staleSocket = getSocketPath(name, stale.pid);
    const liveSocket = getSocketPath(`${name}-live`, live.pid);
    try {
      ensureSocketDir();
      writeFileSync(staleSocket, '');
      writeFileSync(
        getPidPath(name),
        JSON.stringify({
          pid: stale.pid,
          configHash: 'stale',
          startedAt: new Date().toISOString(),
          ipcVersion: DAEMON_IPC_VERSION,
          socketPath: staleSocket,
        }),
      );
      writeFileSync(liveSocket, '');
      writeFileSync(
        getPidPath(`${name}-live`),
        JSON.stringify({
          pid: live.pid,
          configHash: 'live',
          startedAt: new Date().toISOString(),
          ipcVersion: DAEMON_IPC_VERSION,
          socketPath: liveSocket,
        }),
      );
      writeFileSync(
        getLegacyPidPath(legacyName),
        JSON.stringify({
          pid: live.pid,
          configHash: 'legacy',
          startedAt: new Date().toISOString(),
        }),
      );
      writeFileSync(getLegacySocketPath(legacyName), '');

      stale.kill();
      await stale.exited;
      releaseStalePidFile(getPidPath(name));
      releaseStalePidFile(getPidPath(`${name}-live`));

      expect(existsSync(getPidPath(name))).toBe(false);
      expect(existsSync(staleSocket)).toBe(false);
      expect(existsSync(getPidPath(`${name}-live`))).toBe(true);
      expect(isProcessRunning(live.pid)).toBe(true);
      expect(existsSync(getLegacyPidPath(legacyName))).toBe(true);
      expect(existsSync(getLegacySocketPath(legacyName))).toBe(true);
    } finally {
      stale.kill();
      live.kill();
      removePidFile(name);
      removePidFile(`${name}-live`);
      removeSocketFile(staleSocket);
      removeSocketFile(liveSocket);
      removeLegacyDaemonFiles(legacyName);
    }
  });

  test('orphan cleanup reaps dead sockets and keeps a live framed daemon', async () => {
    const name = `reap-${process.pid}-${Date.now()}`;
    const holder = Bun.spawn(['sleep', '60'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const liveSocket = getSocketPath(name, holder.pid);
    const deadSocket = getSocketPath(`${name}-dead`, holder.pid);
    const heldName = `${name}-held`;
    const heldSocket = getSocketPath(heldName, holder.pid);
    const nestedDir = join(getDaemonIpcDir(), `nested-${name}`);
    const nestedSocket = join(nestedDir, 'orphan.sock');
    const legacyName = `${name}-live`;
    const legacyLive = getLegacySocketPath(legacyName);
    const legacyDeadName = `${name}-dead`;
    const legacyDead = getLegacySocketPath(legacyDeadName);
    let ipc: { stop: () => void } | null = null;
    let unowned: { stop: () => void } | null = null;
    const unownedSocket = getSocketPath(`${name}-unowned`, process.pid);
    try {
      ensureSocketDir();
      mkdirSync(nestedDir, { recursive: true, mode: 0o700 });
      writeFileSync(nestedSocket, '');
      writeFileSync(legacyLive, 'legacy-live');
      writeFileSync(
        getLegacyPidPath(legacyName),
        JSON.stringify({
          pid: holder.pid,
          configHash: 'legacy',
          startedAt: new Date(0).toISOString(),
        }),
      );
      ipc = startDaemonIpcServer(liveSocket, async (data) => {
        const request = JSON.parse(data.toString('utf8')) as {
          id: string;
          args?: { blob?: string };
        };
        return {
          id: request.id,
          success: true,
          data: request.args?.blob ?? null,
        };
      });
      writeFileSync(
        getPidPath(name),
        JSON.stringify({
          pid: holder.pid,
          configHash: getConfigHash(config),
          startedAt: new Date().toISOString(),
          ipcVersion: DAEMON_IPC_VERSION,
          socketPath: liveSocket,
        }),
      );
      writeFileSync(heldSocket, 'held');
      writeFileSync(
        getPidPath(heldName),
        JSON.stringify({
          pid: holder.pid,
          configHash: 'held',
          startedAt: new Date(0).toISOString(),
          ipcVersion: DAEMON_IPC_VERSION,
          socketPath: heldSocket,
        }),
      );

      await bindThenKillSocket(deadSocket);
      await bindThenKillSocket(legacyDead);
      unowned = startDaemonIpcServer(unownedSocket, async (data) => {
        const request = JSON.parse(data.toString('utf8')) as { id: string };
        return { id: request.id, success: true, data: 'still-listening' };
      });

      await cleanupOrphanedDaemons();

      expect(existsSync(deadSocket)).toBe(false);
      expect(existsSync(legacyDead)).toBe(false);
      expect(existsSync(liveSocket)).toBe(true);
      expect(existsSync(unownedSocket)).toBe(true);
      expect(existsSync(heldSocket)).toBe(true);
      expect(existsSync(getPidPath(heldName))).toBe(true);
      expect(existsSync(legacyLive)).toBe(true);
      expect(existsSync(getLegacyPidPath(legacyName))).toBe(true);
      expect(existsSync(nestedSocket)).toBe(true);
      expect(isProcessRunning(holder.pid)).toBe(true);
      expect(holder.exitCode).toBeNull();

      const unownedResponse = await sendDaemonRequest(unownedSocket, {
        id: 'unowned',
        type: 'ping',
      });
      expect(unownedResponse.success).toBe(true);
      expect(unownedResponse.data).toBe('still-listening');

      const blob = 'z'.repeat(120_000);
      expect(blob.length).toBeGreaterThan(8192);
      const response = await sendDaemonRequest(liveSocket, {
        id: 'reap',
        type: 'callTool',
        toolName: 'comment',
        args: { blob },
      });
      expect(response.success).toBe(true);
      expect(response.data).toBe(blob);
    } finally {
      holder.kill();
      ipc?.stop();
      unowned?.stop();
      removePidFile(name);
      removePidFile(heldName);
      removeSocketFile(liveSocket);
      removeSocketFile(heldSocket);
      removeSocketFile(unownedSocket);
      removeSocketFile(deadSocket);
      removeSocketFile(nestedSocket);
      rmSync(nestedDir, { recursive: true, force: true });
      removeLegacyDaemonFiles(legacyName);
      removeLegacyDaemonFiles(legacyDeadName);
    }
  }, 15000);
});

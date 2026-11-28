/**
 * Pid files from before newline framing have no ipcVersion and use
 * `{name}.sock`. A still-running daemon with that file must be signaled,
 * not reused, and its exit unlink must not share the framed socket path.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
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
  isDaemonValid,
  legacyServerNameFromPidFile,
  sendDaemonRequest,
} from '../src/daemon-client';

const config: ServerConfig = { command: 'true', args: ['ipc-version-test'] };

function ensureSocketDir(): void {
  mkdirSync(getSocketDir(), { recursive: true, mode: 0o700 });
  mkdirSync(getDaemonIpcDir(), { recursive: true, mode: 0o700 });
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

  test('a running pre-framing daemon is signaled without deleting framed files', async () => {
    const name = `ipc-old-${process.pid}-${Date.now()}`;
    const proc = Bun.spawn(['sleep', '60'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const legacyPid = getLegacyPidPath(name);
    const legacySock = getLegacySocketPath(name);
    const framedSock = getSocketPath(name, process.pid);
    try {
      ensureSocketDir();
      writeFileSync(
        legacyPid,
        JSON.stringify({
          pid: proc.pid,
          configHash: getConfigHash(config),
          startedAt: new Date().toISOString(),
        }),
      );
      writeFileSync(legacySock, '');
      writeFileSync(framedSock, 'framed');

      expect(isDaemonValid(name, config)).toBe(false);
      await proc.exited;
      expect(isProcessRunning(proc.pid)).toBe(false);
      expect(existsSync(framedSock)).toBe(true);
      expect(existsSync(legacySock)).toBe(true);
      expect(existsSync(legacyPid)).toBe(true);
    } finally {
      proc.kill();
      removeLegacyDaemonFiles(name);
      removeSocketFile(framedSock);
      removePidFile(name);
    }
  });

  test('config mismatch signals the daemon and leaves its socket name', () => {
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
      expect(existsSync(socketPath)).toBe(true);
      expect(existsSync(getPidPath(name))).toBe(true);
    } finally {
      proc.kill();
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
});

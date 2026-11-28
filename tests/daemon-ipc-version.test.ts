/**
 * Pid files from before newline framing have no ipcVersion and use
 * `{name}.sock`. A still-running daemon with that file must be signaled,
 * not reused, and its exit unlink must not share the framed socket path.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import {
  type ServerConfig,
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
  writePidFile,
} from '../src/daemon';
import { isDaemonValid } from '../src/daemon-client';

const config: ServerConfig = { command: 'true', args: ['ipc-version-test'] };

function ensureSocketDir(): void {
  mkdirSync(getSocketDir(), { recursive: true, mode: 0o700 });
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
});

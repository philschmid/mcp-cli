/**
 * Pid files from before newline framing have no ipcVersion.
 * A still-running daemon with that file must be stopped, not reused.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { type ServerConfig, getConfigHash, getPidPath, getSocketPath } from '../src/config';
import {
  DAEMON_IPC_VERSION,
  isCurrentDaemonIpc,
  isProcessRunning,
  readPidFile,
  removePidFile,
  removeSocketFile,
  writePidFile,
} from '../src/daemon';
import { isDaemonValid } from '../src/daemon-client';

const config: ServerConfig = { command: 'true', args: ['ipc-version-test'] };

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

  test('writePidFile records the current ipc version', () => {
    const name = `ipc-write-${process.pid}`;
    try {
      writePidFile(name, 'abc');
      expect(readPidFile(name)?.ipcVersion).toBe(DAEMON_IPC_VERSION);
    } finally {
      removePidFile(name);
    }
  });

  test('a running pre-framing daemon is replaced', async () => {
    const name = `ipc-old-${process.pid}-${Date.now()}`;
    const proc = Bun.spawn(['sleep', '60'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const pidPath = getPidPath(name);
    const socketPath = getSocketPath(name);
    try {
      writePidFile(name, getConfigHash(config));
      const current = readPidFile(name);
      writeFileSync(
        pidPath,
        JSON.stringify({
          pid: proc.pid,
          configHash: current?.configHash,
          startedAt: current?.startedAt,
        }),
      );
      writeFileSync(socketPath, '');

      expect(isDaemonValid(name, config)).toBe(false);
      await proc.exited;
      expect(isProcessRunning(proc.pid)).toBe(false);
      expect(existsSync(pidPath)).toBe(false);
      expect(existsSync(socketPath)).toBe(false);
    } finally {
      proc.kill();
      removePidFile(name);
      removeSocketFile(name);
    }
  });

  test('a current daemon with a matching config is kept', () => {
    const name = `ipc-new-${process.pid}-${Date.now()}`;
    const proc = Bun.spawn(['sleep', '60'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const pidPath = getPidPath(name);
    const socketPath = getSocketPath(name);
    try {
      writePidFile(name, getConfigHash(config));
      const current = readPidFile(name);
      writeFileSync(
        pidPath,
        JSON.stringify({ ...current, pid: proc.pid }),
      );
      writeFileSync(socketPath, '');

      expect(isDaemonValid(name, config)).toBe(true);
      expect(isProcessRunning(proc.pid)).toBe(true);
      expect(existsSync(pidPath)).toBe(true);
    } finally {
      proc.kill();
      removePidFile(name);
      removeSocketFile(name);
    }
  });
});

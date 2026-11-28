/**
 * MCP-CLI Daemon Client - IPC client for communicating with daemon workers
 *
 * Handles spawning daemons, detecting stale connections, and forwarding requests.
 */

import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  type ServerConfig,
  debug,
  getConfigHash,
  getDaemonIpcDir,
  getSocketDir,
} from './config.js';
import {
  type DaemonRequest,
  type DaemonResponse,
  isCurrentDaemonIpc,
  isProcessRunning,
  killProcess,
  readLegacyPidFile,
  readPidFile,
  releaseDaemonFiles,
  releaseStalePidFile,
  removeLegacyDaemonFiles,
  removePidFile,
  resolveDaemonSocketPath,
  stopLegacyDaemon,
} from './daemon.js';
import {
  FrameDecoder,
  type WriteQueue,
  encodeMessage,
  enqueueFrame,
  flushFrames,
} from './framed-socket.js';

// ============================================================================
// Daemon Connection
// ============================================================================

/**
 * Represents a daemon connection for a specific server
 */
export interface DaemonConnection {
  serverName: string;
  listTools: () => Promise<unknown>;
  callTool: (
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<unknown>;
  getInstructions: () => Promise<string | undefined>;
  close: () => Promise<void>;
}

/**
 * Generate a unique request ID
 */
function generateRequestId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * Send a request to the daemon and wait for response
 */
export async function sendDaemonRequest(
  socketPath: string,
  request: DaemonRequest,
  timeoutMs = 5000,
): Promise<DaemonResponse> {
  const { promise, resolve, reject } = Promise.withResolvers<DaemonResponse>();
  const decoder = new FrameDecoder();
  const pendingWrites = new Map<unknown, WriteQueue>();
  let settled = false;
  let current: { end: () => void } | null = null;
  const timer = setTimeout(() => {
    finish(() => reject(new Error('Daemon request timeout')));
  }, timeoutMs);
  function finish(fn: () => void): void {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try {
      current?.end();
    } catch {
      // Ignore
    }
    fn();
  }

  Bun.connect({
    unix: socketPath,
    socket: {
      open(socket) {
        current = socket;
        try {
          enqueueFrame(socket, encodeMessage(request), pendingWrites);
        } catch (error) {
          finish(() => reject(error));
        }
      },
      data(_socket, data) {
        const { frames, overflow } = decoder.push(data);
        if (overflow) {
          finish(() => reject(new Error('Daemon response exceeds size limit')));
          return;
        }
        if (frames.length === 0) return;
        try {
          const response = JSON.parse(
            frames[0].toString('utf8'),
          ) as DaemonResponse;
          finish(() => resolve(response));
        } catch {
          finish(() => reject(new Error('Invalid response from daemon')));
        }
      },
      drain(socket) {
        flushFrames(socket, pendingWrites);
      },
      error(_socket, error) {
        finish(() => reject(error));
      },
      close() {
        finish(() => reject(new Error('Daemon connection closed')));
      },
      connectError(_socket, error) {
        finish(() => reject(error));
      },
    },
  }).catch((error) => {
    finish(() => reject(error));
  });
  return promise;
}

/**
 * Check if daemon is running and has matching config
 */
export function isDaemonValid(
  serverName: string,
  config: ServerConfig,
): boolean {
  const pidInfo = readPidFile(serverName);

  // A pre-framing daemon unlinks `{name}.sock` and `{name}.pid` when it
  // finishes exiting. Signal it and leave those names alone. Framed daemons
  // do not bind them, so the late unlink cannot delete the replacement.
  stopLegacyDaemon(serverName);

  // No PID file = no daemon
  if (!pidInfo) {
    debug(`[daemon-client] No PID file for ${serverName}`);
    return false;
  }

  // Check if process is actually running
  if (!isProcessRunning(pidInfo.pid)) {
    debug(`[daemon-client] Process ${pidInfo.pid} not running, cleaning up`);
    releaseDaemonFiles(
      serverName,
      pidInfo.pid,
      resolveDaemonSocketPath(serverName, pidInfo),
    );
    return false;
  }

  // Pre-framing daemons have no ipcVersion. Their socket protocol is not
  // compatible, so replace them instead of sending a framed request. Do not
  // unlink here: the exit handler of a daemon that still uses the shared
  // names would delete the replacement if we had bound there.
  if (!isCurrentDaemonIpc(pidInfo)) {
    debug(
      `[daemon-client] IPC version mismatch for ${serverName}, replacing daemon`,
    );
    killProcess(pidInfo.pid);
    return false;
  }

  // Check if config matches
  const currentHash = getConfigHash(config);
  if (pidInfo.configHash !== currentHash) {
    debug(
      `[daemon-client] Config hash mismatch for ${serverName}, killing old daemon`,
    );
    killProcess(pidInfo.pid);
    return false;
  }

  const socketPath = resolveDaemonSocketPath(serverName, pidInfo);
  if (!existsSync(socketPath)) {
    debug(`[daemon-client] Socket missing for ${serverName}, cleaning up`);
    killProcess(pidInfo.pid);
    if (readPidFile(serverName)?.pid === pidInfo.pid) {
      removePidFile(serverName);
    }
    return false;
  }

  return true;
}

/**
 * Spawn a new daemon process for a server
 */
async function spawnDaemon(
  serverName: string,
  config: ServerConfig,
): Promise<boolean> {
  debug(`[daemon-client] Spawning daemon for ${serverName}`);

  // Find the daemon script path
  const daemonScript = join(import.meta.dir, 'daemon.ts');

  const configJson = JSON.stringify(config);

  // Spawn detached process
  const proc = Bun.spawn({
    cmd: ['bun', 'run', daemonScript, '--daemon', serverName, configJson],
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env },
  });

  // Wait for daemon to signal readiness or fail
  return new Promise((resolve) => {
    let resolved = false;

    const reader = proc.stdout.getReader();

    const checkReady = async () => {
      try {
        const { value, done } = await reader.read();
        if (done) {
          if (!resolved) {
            resolved = true;
            resolve(false);
          }
          return;
        }

        const text = new TextDecoder().decode(value);
        if (text.includes('DAEMON_READY')) {
          if (!resolved) {
            resolved = true;
            // Don't await the process, let it run detached
            proc.unref();
            resolve(true);
          }
        } else {
          // Keep reading
          checkReady();
        }
      } catch {
        if (!resolved) {
          resolved = true;
          resolve(false);
        }
      }
    };

    checkReady();

    // Timeout after 5 seconds (fast fallback to direct connection)
    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        debug(`[daemon-client] Daemon spawn timeout for ${serverName}`);
        resolve(false);
      }
    }, 5000);

    // Check for early exit
    proc.exited.then((code) => {
      if (!resolved && code !== 0) {
        resolved = true;
        debug(`[daemon-client] Daemon exited with code ${code}`);
        resolve(false);
      }
    });
  });
}

/**
 * Get or create a daemon connection for a server
 * Returns null if daemon mode fails (caller should fallback to direct connection)
 */
export async function getDaemonConnection(
  serverName: string,
  config: ServerConfig,
): Promise<DaemonConnection | null> {
  // Check if valid daemon exists
  if (!isDaemonValid(serverName, config)) {
    // Spawn new daemon
    const spawned = await spawnDaemon(serverName, config);
    if (!spawned) {
      debug(`[daemon-client] Failed to spawn daemon for ${serverName}`);
      return null;
    }

    // Wait a bit for socket to be ready
    await new Promise((r) => setTimeout(r, 100));
  }

  const pidInfo = readPidFile(serverName);
  const socketPath = pidInfo
    ? resolveDaemonSocketPath(serverName, pidInfo)
    : null;

  // Verify socket exists
  if (!socketPath || !existsSync(socketPath)) {
    debug(`[daemon-client] Socket not found after spawn for ${serverName}`);
    return null;
  }

  // Test connection with ping
  try {
    const pingResponse = await sendDaemonRequest(socketPath, {
      id: generateRequestId(),
      type: 'ping',
    });

    if (!pingResponse.success) {
      debug(`[daemon-client] Ping failed for ${serverName}`);
      return null;
    }
  } catch (error) {
    debug(
      `[daemon-client] Connection test failed for ${serverName}: ${(error as Error).message}`,
    );
    return null;
  }

  debug(`[daemon-client] Connected to daemon for ${serverName}`);

  // Return connection interface
  return {
    serverName,

    async listTools(): Promise<unknown> {
      const response = await sendDaemonRequest(socketPath, {
        id: generateRequestId(),
        type: 'listTools',
      });

      if (!response.success) {
        throw new Error(response.error?.message ?? 'listTools failed');
      }

      return response.data;
    },

    async callTool(
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<unknown> {
      const response = await sendDaemonRequest(socketPath, {
        id: generateRequestId(),
        type: 'callTool',
        toolName,
        args,
      });

      if (!response.success) {
        throw new Error(response.error?.message ?? 'callTool failed');
      }

      return response.data;
    },

    async getInstructions(): Promise<string | undefined> {
      const response = await sendDaemonRequest(socketPath, {
        id: generateRequestId(),
        type: 'getInstructions',
      });

      if (!response.success) {
        throw new Error(response.error?.message ?? 'getInstructions failed');
      }

      return response.data as string | undefined;
    },

    async close(): Promise<void> {
      // Just disconnect, don't tell daemon to close (let it idle timeout)
      debug(`[daemon-client] Disconnecting from ${serverName} daemon`);
    },
  };
}

/**
 * Server name of a flat `{name}.pid` in the socket directory.
 * `alpha.ipc1.pid` is the pre-framing record for `alpha.ipc1`, not the
 * framed record for `alpha` (those live under `ipc1/`).
 */
export function legacyServerNameFromPidFile(file: string): string {
  return basename(file).slice(0, -'.pid'.length);
}

/**
 * Clean up any orphaned daemon processes and sockets
 * Call this on CLI startup
 */
export async function cleanupOrphanedDaemons(): Promise<void> {
  const socketDir = getSocketDir();

  if (!existsSync(socketDir)) {
    return;
  }

  try {
    const ipcDir = getDaemonIpcDir();
    if (existsSync(ipcDir)) {
      const current = await Array.fromAsync(new Bun.Glob('*.pid').scan(ipcDir));
      for (const file of current) {
        releaseStalePidFile(join(ipcDir, basename(file)));
      }
    }

    // Top-level `{name}.pid` files are pre-framing daemons. A name that
    // ends in `.ipc1` is still one of those flat files, not a framed record.
    const files = await Array.fromAsync(new Bun.Glob('*.pid').scan(socketDir));
    for (const file of files) {
      const serverName = legacyServerNameFromPidFile(file);
      const legacy = readLegacyPidFile(serverName);
      if (legacy && !isProcessRunning(legacy.pid)) {
        debug(
          `[daemon-client] Cleaning up orphaned legacy daemon: ${serverName}`,
        );
        removeLegacyDaemonFiles(serverName);
      }
    }
  } catch {
    // Ignore errors during cleanup scan
  }
}

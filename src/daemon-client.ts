/**
 * MCP-CLI Daemon Client - IPC client for communicating with daemon workers
 *
 * Handles spawning daemons, detecting stale connections, and forwarding requests.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ServerConfig,
  debug,
  getConfigHash,
  getSocketDir,
  getSocketPath,
  getTimeoutMs,
} from './config.js';
import {
  type DaemonRequest,
  type DaemonResponse,
  isProcessRunning,
  killProcess,
  readPidFile,
  removePidFile,
  removeSocketFile,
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
  timeoutMs: number = getTimeoutMs(),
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
function isDaemonValid(serverName: string, config: ServerConfig): boolean {
  const socketPath = getSocketPath(serverName);
  const pidInfo = readPidFile(serverName);

  // No PID file = no daemon
  if (!pidInfo) {
    debug(`[daemon-client] No PID file for ${serverName}`);
    return false;
  }

  // Check if process is actually running
  if (!isProcessRunning(pidInfo.pid)) {
    debug(`[daemon-client] Process ${pidInfo.pid} not running, cleaning up`);
    removePidFile(serverName);
    removeSocketFile(serverName);
    return false;
  }

  // Check if config matches
  const currentHash = getConfigHash(config);
  if (pidInfo.configHash !== currentHash) {
    debug(
      `[daemon-client] Config hash mismatch for ${serverName}, killing old daemon`,
    );
    killProcess(pidInfo.pid);
    removePidFile(serverName);
    removeSocketFile(serverName);
    return false;
  }

  // Check if socket exists
  if (!existsSync(socketPath)) {
    debug(`[daemon-client] Socket missing for ${serverName}, cleaning up`);
    killProcess(pidInfo.pid);
    removePidFile(serverName);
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
    // An unread stderr pipe fills and blocks the daemon once MCP logs exceed it.
    stderr: 'inherit',
    env: { ...process.env },
  });

  // Wait for daemon to signal readiness or fail
  return new Promise((resolve) => {
    let resolved = false;
    const spawnTimer = setTimeout(() => {
      debug(`[daemon-client] Daemon spawn timeout for ${serverName}`);
      finish(false);
    }, 5000);
    function finish(ok: boolean): void {
      if (resolved) return;
      resolved = true;
      clearTimeout(spawnTimer);
      resolve(ok);
    }

    const reader = proc.stdout.getReader();

    const checkReady = async () => {
      try {
        const { value, done } = await reader.read();
        if (done) {
          finish(false);
          return;
        }

        const text = new TextDecoder().decode(value);
        if (text.includes('DAEMON_READY')) {
          // Release stdout so the open pipe cannot keep the CLI alive after
          // the result, and cannot fill up and stall the daemon.
          void reader.cancel().catch(() => {});
          proc.unref();
          finish(true);
        } else {
          // Keep reading
          checkReady();
        }
      } catch {
        finish(false);
      }
    };

    checkReady();

    // Check for early exit
    proc.exited.then((code) => {
      if (code !== 0) {
        debug(`[daemon-client] Daemon exited with code ${code}`);
        finish(false);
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
  const socketPath = getSocketPath(serverName);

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

  // Verify socket exists
  if (!existsSync(socketPath)) {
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
 * Clean up any orphaned daemon processes and sockets
 * Call this on CLI startup
 */
export async function cleanupOrphanedDaemons(): Promise<void> {
  const socketDir = getSocketDir();

  if (!existsSync(socketDir)) {
    return;
  }

  try {
    const files = await Array.fromAsync(new Bun.Glob('*.pid').scan(socketDir));

    for (const file of files) {
      const serverName = file.replace('.pid', '');
      const pidInfo = readPidFile(serverName);

      if (pidInfo && !isProcessRunning(pidInfo.pid)) {
        debug(`[daemon-client] Cleaning up orphaned daemon: ${serverName}`);
        removePidFile(serverName);
        removeSocketFile(serverName);
      }
    }
  } catch {
    // Ignore errors during cleanup scan
  }
}

/**
 * MCP-CLI Daemon - Background worker that maintains persistent MCP connections
 *
 * This is spawned as a detached process and manages a Unix socket for IPC.
 * It maintains the MCP server connection and forwards requests from CLI invocations.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  type ConnectedClient,
  callTool,
  connectToServer,
  listTools,
} from './client.js';
import {
  DAEMON_IPC_VERSION,
  type ServerConfig,
  debug,
  getConfigHash,
  getDaemonTimeoutMs,
  getLegacyPidPath,
  getLegacySocketPath,
  getPidPath,
  getSocketDir,
  getSocketPath,
} from './config.js';
import {
  FrameDecoder,
  MAX_FRAME_BYTES,
  type WriteQueue,
  encodeMessage,
  enqueueFrame,
  flushFrames,
} from './framed-socket.js';

// ============================================================================
// Types
// ============================================================================

export interface DaemonRequest {
  id: string;
  type: 'listTools' | 'callTool' | 'ping' | 'close' | 'getInstructions';
  toolName?: string;
  args?: Record<string, unknown>;
}

export interface DaemonResponse {
  id: string;
  success: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

interface PidFileContent {
  pid: number;
  configHash: string;
  startedAt: string;
  /** Missing on daemons that predate newline framing. */
  ipcVersion?: number;
  /** Absolute socket path this process bound. */
  socketPath?: string;
}

/**
 * Newline-delimited socket protocol. Older daemons parsed each chunk as a
 * whole JSON value and cannot read or write these frames.
 */
export { DAEMON_IPC_VERSION };

export function isCurrentDaemonIpc(
  info: { ipcVersion?: number } | null | undefined,
): boolean {
  return info?.ipcVersion === DAEMON_IPC_VERSION;
}

/**
 * Socket a pid file points at. Falls back to the path this generation would
 * have bound for that pid.
 */
export function resolveDaemonSocketPath(
  serverName: string,
  info: { pid: number; socketPath?: string },
): string {
  return info.socketPath ?? getSocketPath(serverName, info.pid);
}

// ============================================================================
// PID File Management
// ============================================================================

/**
 * Write PID file with config hash for stale detection
 */
export function writePidFile(
  serverName: string,
  configHash: string,
  socketPath = getSocketPath(serverName, process.pid),
): void {
  const pidPath = getPidPath(serverName);
  const dir = dirname(pidPath);

  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const content: PidFileContent = {
    pid: process.pid,
    configHash,
    startedAt: new Date().toISOString(),
    ipcVersion: DAEMON_IPC_VERSION,
    socketPath,
  };

  writeFileSync(pidPath, JSON.stringify(content), { mode: 0o600 });
}

/**
 * Read PID file content
 */
export function readPidFile(serverName: string): PidFileContent | null {
  return readPidFileAt(getPidPath(serverName));
}

/**
 * Remove PID file
 */
export function removePidFile(serverName: string): void {
  const pidPath = getPidPath(serverName);
  try {
    if (existsSync(pidPath)) {
      unlinkSync(pidPath);
    }
  } catch {
    // Ignore errors during cleanup
  }
}

/**
 * Remove one socket file. Pass the path this process bound, never a shared
 * name another daemon may have replaced.
 */
export function removeSocketFile(socketPath: string): void {
  try {
    if (existsSync(socketPath)) {
      unlinkSync(socketPath);
    }
  } catch {
    // Ignore errors during cleanup
  }
}

function readPidFileAt(pidPath: string): PidFileContent | null {
  if (!existsSync(pidPath)) {
    return null;
  }

  try {
    const content = readFileSync(pidPath, 'utf-8');
    return JSON.parse(content);
  } catch {
    return null;
  }
}

/**
 * Remove a framed pid file when its process is gone. The filename is a hash,
 * so the server name cannot be recovered from the directory listing; the
 * record stores the socket path.
 */
export function releaseStalePidFile(pidPath: string): void {
  const info = readPidFileAt(pidPath);
  if (!info || isProcessRunning(info.pid)) {
    return;
  }
  if (info.socketPath) {
    removeSocketFile(info.socketPath);
  }
  try {
    if (existsSync(pidPath)) {
      unlinkSync(pidPath);
    }
  } catch {
    // Ignore errors during cleanup
  }
}

/**
 * Read a pre-framing pid file (`{name}.pid`, no ipc generation in the name).
 */
export function readLegacyPidFile(serverName: string): PidFileContent | null {
  return readPidFileAt(getLegacyPidPath(serverName));
}

/**
 * Delete only the pre-framing socket and pid names.
 */
export function removeLegacyDaemonFiles(serverName: string): void {
  removeSocketFile(getLegacySocketPath(serverName));
  const pidPath = getLegacyPidPath(serverName);
  try {
    if (existsSync(pidPath)) {
      unlinkSync(pidPath);
    }
  } catch {
    // Ignore errors during cleanup
  }
}

/**
 * Drop pre-framing files when the recorded pid is already dead. A live pid
 * is left alone: the number may have been reused, so this function does not
 * signal it or unlink files a running process may still own. The old daemon
 * exits on idle timeout or when the user stops it, and that exit unlinks
 * only `{name}.sock` and `{name}.pid`.
 */
export function stopLegacyDaemon(serverName: string): void {
  const info = readLegacyPidFile(serverName);
  if (!info) {
    return;
  }

  if (isProcessRunning(info.pid)) {
    return;
  }

  removeLegacyDaemonFiles(serverName);
}

/**
 * Drop this process's socket, and its pid file only while it still names
 * this pid. A replacement that already published its own pid keeps that file.
 */
export function releaseDaemonFiles(
  serverName: string,
  ownerPid: number,
  socketPath: string,
): void {
  removeSocketFile(socketPath);
  if (readPidFile(serverName)?.pid === ownerPid) {
    removePidFile(serverName);
  }
}

/**
 * Check if a process is running
 */
export function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Kill a process by PID
 */
export function killProcess(pid: number): boolean {
  try {
    process.kill(pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

/**
 * True when `pid` is an mcp-cli daemon this program spawned:
 * `bun run <path>/daemon.ts --daemon <server> <config>`.
 * A reused pid does not match. Callers must not signal it.
 * The command line is not returned or logged; it can embed server config.
 */
export function isMcpCliDaemonProcess(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  let args = '';
  try {
    const result = Bun.spawnSync({
      cmd: ['ps', '-p', String(pid), '-o', 'args='],
      stdout: 'pipe',
      stderr: 'ignore',
    });
    if (result.exitCode !== 0) return false;
    args = result.stdout.toString();
  } catch {
    return false;
  }
  return (
    /(?:^|[\s/\\])daemon\.ts(?:\s|$)/.test(args) && args.includes('--daemon')
  );
}

// ============================================================================
// IPC server
// ============================================================================

/**
 * Unix socket server that reads one newline-delimited request at a time and
 * writes newline-delimited responses, including when the kernel splits them.
 */
export function startDaemonIpcServer(
  socketPath: string,
  handleRequest: (data: Buffer) => Promise<DaemonResponse>,
  options?: { maxFrameBytes?: number; label?: string },
): { stop: () => void } {
  const maxFrameBytes = options?.maxFrameBytes ?? MAX_FRAME_BYTES;
  const label = options?.label ?? 'ipc';
  const pendingWrites = new Map<unknown, WriteQueue>();
  const decoders = new Map<unknown, FrameDecoder>();
  const closeAfterFlush = new Set<unknown>();
  const active = new Set<{ end: () => void }>();

  const drop = (socket: unknown) => {
    active.delete(socket as { end: () => void });
    pendingWrites.delete(socket);
    decoders.delete(socket);
    closeAfterFlush.delete(socket);
  };

  const endIfFlushed = (socket: { end: () => void }) => {
    if (!closeAfterFlush.has(socket)) return;
    if (pendingWrites.has(socket)) return;
    closeAfterFlush.delete(socket);
    try {
      socket.end();
    } catch {
      // Ignore
    }
  };

  const fail = (
    socket: {
      write(data: Buffer): number;
      end(): void;
    },
    code: string,
    message: string,
    close: boolean,
  ) => {
    enqueueFrame(
      socket,
      encodeMessage({
        id: 'unknown',
        success: false,
        error: { code, message },
      } satisfies DaemonResponse),
      pendingWrites,
    );
    if (!close) return;
    closeAfterFlush.add(socket);
    endIfFlushed(socket);
  };

  const server = Bun.listen({
    unix: socketPath,
    socket: {
      open(socket) {
        active.add(socket);
        decoders.set(socket, new FrameDecoder(maxFrameBytes));
        debug(`[daemon:${label}] Client connected`);
      },
      data(socket, data) {
        // Return before awaiting the MCP server. Bun will not read the
        // child pipe while this callback's promise is pending, so an
        // awaited tools/call never receives its response.
        const decoder = decoders.get(socket);
        if (!decoder) return;
        const { frames, overflow } = decoder.push(data);
        for (const frame of frames) {
          void handleRequest(frame).then(
            (response) => {
              enqueueFrame(socket, encodeMessage(response), pendingWrites);
            },
            (error: unknown) => {
              const message =
                error instanceof Error ? error.message : String(error);
              fail(socket, 'EXECUTION_ERROR', message, false);
            },
          );
        }
        if (!overflow) return;
        decoders.delete(socket);
        fail(
          socket,
          'INVALID_REQUEST',
          `Message exceeds ${maxFrameBytes} bytes`,
          true,
        );
      },
      drain(socket) {
        flushFrames(socket, pendingWrites);
        endIfFlushed(socket);
      },
      close(socket) {
        drop(socket);
        debug(`[daemon:${label}] Client disconnected`);
      },
      error(socket, error) {
        debug(`[daemon:${label}] Socket error: ${error.message}`);
        drop(socket);
      },
    },
  });

  return {
    stop() {
      for (const conn of active) {
        try {
          conn.end();
        } catch {
          // Ignore
        }
      }
      active.clear();
      pendingWrites.clear();
      decoders.clear();
      closeAfterFlush.clear();
      server.stop(true);
    },
  };
}

// ============================================================================
// Daemon Worker
// ============================================================================

/**
 * Main daemon entry point - run as detached background process
 */
export async function runDaemon(
  serverName: string,
  config: ServerConfig,
): Promise<void> {
  const socketPath = getSocketPath(serverName, process.pid);
  const configHash = getConfigHash(config);
  const timeoutMs = getDaemonTimeoutMs();

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let mcpClient: ConnectedClient | null = null;
  let ipc: { stop: () => void } | null = null;

  // Cleanup function
  const cleanup = async () => {
    debug(`[daemon:${serverName}] Shutting down...`);

    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }

    // Close MCP connection
    if (mcpClient) {
      try {
        await mcpClient.close();
      } catch {
        // Ignore
      }
      mcpClient = null;
    }

    // Close socket server
    if (ipc) {
      try {
        ipc.stop();
      } catch {
        // Ignore
      }
      ipc = null;
    }

    // Only this process's socket. The pid file may already name a replacement.
    releaseDaemonFiles(serverName, process.pid, socketPath);

    debug(`[daemon:${serverName}] Cleanup complete`);
  };

  // Reset idle timer
  const resetIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
    }
    idleTimer = setTimeout(async () => {
      debug(`[daemon:${serverName}] Idle timeout reached, shutting down`);
      await cleanup();
      process.exit(0);
    }, timeoutMs);
  };

  // Handle signals
  process.on('SIGTERM', async () => {
    await cleanup();
    process.exit(0);
  });

  process.on('SIGINT', async () => {
    await cleanup();
    process.exit(0);
  });

  // Ensure socket dir exists
  const socketDir = getSocketDir();
  if (!existsSync(socketDir)) {
    mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  }

  // Drop a leftover file from a previous process that reused this pid.
  // Never unlink another live daemon's socket.
  removeSocketFile(socketPath);

  // Write PID file
  writePidFile(serverName, configHash, socketPath);

  // Connect to MCP server
  try {
    debug(`[daemon:${serverName}] Connecting to MCP server...`);
    mcpClient = await connectToServer(serverName, config);
    debug(`[daemon:${serverName}] Connected to MCP server`);
  } catch (error) {
    console.error(
      `[daemon:${serverName}] Failed to connect:`,
      (error as Error).message,
    );
    await cleanup();
    process.exit(1);
  }

  // Handle incoming request
  const handleRequest = async (data: Buffer): Promise<DaemonResponse> => {
    resetIdleTimer();

    let request: DaemonRequest;
    try {
      request = JSON.parse(data.toString());
    } catch {
      return {
        id: 'unknown',
        success: false,
        error: { code: 'INVALID_REQUEST', message: 'Invalid JSON' },
      };
    }

    debug(`[daemon:${serverName}] Request: ${request.type} (${request.id})`);

    if (!mcpClient) {
      return {
        id: request.id,
        success: false,
        error: { code: 'NOT_CONNECTED', message: 'MCP client not connected' },
      };
    }

    try {
      switch (request.type) {
        case 'ping':
          return { id: request.id, success: true, data: 'pong' };

        case 'listTools': {
          const tools = await listTools(mcpClient.client);
          return { id: request.id, success: true, data: tools };
        }

        case 'callTool': {
          if (!request.toolName) {
            return {
              id: request.id,
              success: false,
              error: { code: 'MISSING_TOOL', message: 'toolName required' },
            };
          }
          const result = await callTool(
            mcpClient.client,
            request.toolName,
            request.args ?? {},
          );
          return { id: request.id, success: true, data: result };
        }

        case 'getInstructions': {
          const instructions = mcpClient.client.getInstructions();
          return { id: request.id, success: true, data: instructions };
        }

        case 'close':
          // Graceful shutdown requested
          setTimeout(async () => {
            await cleanup();
            process.exit(0);
          }, 100);
          return { id: request.id, success: true, data: 'closing' };

        default:
          return {
            id: request.id,
            success: false,
            error: {
              code: 'UNKNOWN_TYPE',
              message: `Unknown request type: ${request.type}`,
            },
          };
      }
    } catch (error) {
      const err = error as Error;
      return {
        id: request.id,
        success: false,
        error: { code: 'EXECUTION_ERROR', message: err.message },
      };
    }
  };

  // Start Unix socket server
  try {
    ipc = startDaemonIpcServer(socketPath, handleRequest, {
      label: serverName,
    });

    debug(`[daemon:${serverName}] Listening on ${socketPath}`);

    // Start idle timer
    resetIdleTimer();

    // Signal readiness by writing to stdout (parent will read this)
    console.log('DAEMON_READY');
  } catch (error) {
    console.error(
      `[daemon:${serverName}] Failed to start socket server:`,
      (error as Error).message,
    );
    await cleanup();
    process.exit(1);
  }
}

// ============================================================================
// Entry point when run directly
// ============================================================================

// Check if running as daemon process
if (process.argv[2] === '--daemon') {
  const serverName = process.argv[3];
  const configJson = process.argv[4];

  if (!serverName || !configJson) {
    console.error('Usage: daemon.ts --daemon <serverName> <configJson>');
    process.exit(1);
  }

  let config: ServerConfig;
  try {
    config = JSON.parse(configJson);
  } catch {
    console.error('Invalid config JSON');
    process.exit(1);
  }

  runDaemon(serverName, config).catch((error) => {
    console.error('Daemon failed:', error);
    process.exit(1);
  });
}

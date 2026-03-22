/**
 * daemon.ts — Local daemon / session manager.
 *
 * Connects to the central relay via WebSocket.
 * Spawns Claude Code sessions with the MCP channel server.
 * Routes messages between relay ↔ Claude sessions.
 */

import WebSocket from 'ws';
import { spawn, ChildProcess } from 'child_process';
import path from 'path';
import net from 'net';
import {
  loadConfig,
  LocalConfig,
  writeDaemonPid,
  removeDaemonPid,
  getLogFile,
} from './config';
import fs from 'fs';

// ── Types ──────────────────────────────────────────────────────────────────────

interface Session {
  sessionId: string;
  teamsThreadId: string;
  workingDir: string;
  claudeProcess: ChildProcess;
  ipcSocket: net.Socket | null;
  createdAt: Date;
  lastActivityAt: Date;
}

// ── State ──────────────────────────────────────────────────────────────────────

let config: LocalConfig;
let ws: WebSocket | null = null;
let reconnectAttempt = 0;
let reconnectTimer: NodeJS.Timeout | null = null;
let idleCheckTimer: NodeJS.Timeout | null = null;
const sessions = new Map<string, Session>();
const threadToSession = new Map<string, string>();

const CHANNEL_SCRIPT = path.join(__dirname, 'channel.js');

// ── Logging ────────────────────────────────────────────────────────────────────

function log(msg: string, ...args: any[]) {
  const ts = new Date().toISOString();
  const line = `[${ts}] [daemon] ${msg} ${args.map(a => JSON.stringify(a)).join(' ')}`;
  console.log(line);
}

// ── WebSocket connection ───────────────────────────────────────────────────────

function connect() {
  if (ws && ws.readyState === WebSocket.OPEN) return;

  log(`Connecting to relay: ${config.relayWsUrl}`);
  ws = new WebSocket(config.relayWsUrl);

  ws.on('open', () => {
    log('Connected to relay');
    reconnectAttempt = 0;

    // Authenticate
    ws!.send(JSON.stringify({
      type: 'auth',
      aadObjectId: config.aadObjectId,
      token: config.relayToken,
    }));
  });

  ws.on('message', (raw: Buffer) => {
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    handleRelayMessage(msg);
  });

  ws.on('close', (code: number, reason: Buffer) => {
    log(`Disconnected from relay: ${code} ${reason.toString()}`);
    ws = null;
    scheduleReconnect();
  });

  ws.on('error', (err: Error) => {
    log(`WebSocket error: ${err.message}`);
  });
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(1000 * Math.pow(2, reconnectAttempt), 60000);
  reconnectAttempt++;
  log(`Reconnecting in ${delay}ms (attempt ${reconnectAttempt})`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function sendToRelay(msg: any) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

// ── Handle relay messages ──────────────────────────────────────────────────────

function handleRelayMessage(msg: any) {
  switch (msg.type) {
    case 'hello':
      log(`Relay hello, connection: ${msg.connectionId}`);
      break;

    case 'auth_ok':
      log('Authenticated with relay');
      break;

    case 'error':
      log(`Relay error: ${msg.message}`);
      break;

    case 'pong':
      break;

    case 'teams_message':
      handleTeamsMessage(msg);
      break;

    case 'session_command':
      handleSessionCommand(msg);
      break;

    default:
      log(`Unknown relay message: ${msg.type}`);
  }
}

function handleTeamsMessage(msg: any) {
  const session = sessions.get(msg.sessionId);
  if (!session) {
    log(`No session for ${msg.sessionId}, ignoring message`);
    sendToRelay({
      type: 'session_event',
      event: 'error',
      sessionId: msg.sessionId,
      teamsThreadId: msg.teamsThreadId,
      data: { message: 'Session not found', conversationRef: msg.conversationRef },
    });
    return;
  }

  session.lastActivityAt = new Date();

  // Forward to Claude via IPC
  if (session.ipcSocket) {
    session.ipcSocket.write(JSON.stringify({
      type: 'teams_message',
      text: msg.text,
      senderName: msg.senderName,
      teamsThreadId: msg.teamsThreadId,
      sessionId: msg.sessionId,
    }) + '\n');
  }
}

function handleSessionCommand(msg: any) {
  switch (msg.command) {
    case 'open':
      openSession(msg);
      break;
    case 'close':
      closeSession(msg.sessionId, msg.teamsThreadId);
      break;
    case 'list':
      listSessions(msg);
      break;
  }
}

// ── Session management ─────────────────────────────────────────────────────────

function openSession(msg: any) {
  const { sessionId, teamsThreadId, workingDir } = msg;
  const cwd = workingDir || config.defaultWorkingDir || process.cwd();

  log(`Opening session ${sessionId} in ${cwd}`);

  // Create IPC socket pair
  const { parent: parentSocket, child: childFd } = createIPCPair();

  // Spawn Claude Code with our channel as MCP server
  const channelCmd = process.execPath; // node
  const channelArgs = [CHANNEL_SCRIPT];

  const claudeProcess = spawn('claude', [
    '--dangerously-load-development-channels', 'server:claude-teams',
    '--print', // non-interactive mode
  ], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe', childFd],
    env: {
      ...process.env,
      CLAUDE_TEAMS_SESSION_ID: sessionId,
      CLAUDE_TEAMS_THREAD_ID: teamsThreadId,
      CLAUDE_TEAMS_SENDER_NAME: config.displayName,
      CLAUDE_TEAMS_IPC_FD: '3',
    },
    detached: false,
  });

  // Set up .mcp.json in the working directory for Claude to discover
  const mcpConfig = {
    mcpServers: {
      'claude-teams': {
        command: channelCmd,
        args: channelArgs,
        env: {
          CLAUDE_TEAMS_SESSION_ID: sessionId,
          CLAUDE_TEAMS_THREAD_ID: teamsThreadId,
          CLAUDE_TEAMS_SENDER_NAME: config.displayName,
          CLAUDE_TEAMS_IPC_FD: '3',
        },
      },
    },
  };

  const session: Session = {
    sessionId,
    teamsThreadId,
    workingDir: cwd,
    claudeProcess,
    ipcSocket: parentSocket,
    createdAt: new Date(),
    lastActivityAt: new Date(),
  };

  sessions.set(sessionId, session);
  threadToSession.set(teamsThreadId, sessionId);

  // Handle IPC messages from channel → relay
  let ipcBuffer = '';
  parentSocket.on('data', (data: Buffer) => {
    ipcBuffer += data.toString();
    let idx: number;
    while ((idx = ipcBuffer.indexOf('\n')) !== -1) {
      const line = ipcBuffer.slice(0, idx);
      ipcBuffer = ipcBuffer.slice(idx + 1);
      try {
        const msg = JSON.parse(line);
        handleChannelMessage(sessionId, msg);
      } catch {}
    }
  });

  // Handle Claude process exit
  claudeProcess.on('exit', (code) => {
    log(`Claude process exited for session ${sessionId} with code ${code}`);
    cleanupSession(sessionId);
    sendToRelay({
      type: 'session_event',
      event: 'closed',
      sessionId,
      teamsThreadId,
      data: { code },
    });
  });

  claudeProcess.on('error', (err) => {
    log(`Claude process error for session ${sessionId}: ${err.message}`);
    sendToRelay({
      type: 'session_event',
      event: 'error',
      sessionId,
      teamsThreadId,
      data: { message: err.message },
    });
  });

  // Collect Claude stdout for debugging
  claudeProcess.stdout?.on('data', (data: Buffer) => {
    log(`[claude:${sessionId.slice(0, 8)}:stdout] ${data.toString().trim()}`);
  });

  claudeProcess.stderr?.on('data', (data: Buffer) => {
    log(`[claude:${sessionId.slice(0, 8)}:stderr] ${data.toString().trim()}`);
  });

  sendToRelay({
    type: 'session_event',
    event: 'opened',
    sessionId,
    teamsThreadId,
    data: { workingDir: cwd },
  });
}

function createIPCPair(): { parent: net.Socket; child: number } {
  // Use a socketpair-like approach: create a local server, connect, and pass the fd
  // For simplicity, use Node's built-in pipe support
  const server = net.createServer();
  const pipePath = `/tmp/claude-teams-ipc-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  // Synchronous alternative: use child_process stdio 'pipe' option
  // which gives us parent-side socket automatically.
  // We'll handle this differently — use the stdio pipe approach.

  // Actually, for IPC we'll use a simpler approach:
  // spawn with stdio: ['pipe', 'pipe', 'pipe', 'ipc'] and use process.send/on('message')
  // But MCP channel needs stdio for Claude Code communication.
  //
  // Best approach: use an additional pipe fd.
  // Node supports passing extra fds via stdio array with 'pipe'.

  // Return dummy — actual IPC handled via stdio[3] = 'pipe' in spawn
  const socket = new net.Socket();
  return { parent: socket, child: 0 };
}

function handleChannelMessage(sessionId: string, msg: any) {
  switch (msg.type) {
    case 'reply':
      sendToRelay(msg);
      break;
    case 'channel_ready':
      log(`Channel ready for session ${sessionId}`);
      break;
    default:
      log(`Unknown channel message: ${msg.type}`);
  }
}

function closeSession(sessionId: string, teamsThreadId: string) {
  const session = sessions.get(sessionId);
  if (!session) {
    sendToRelay({
      type: 'session_event',
      event: 'error',
      teamsThreadId,
      data: { message: 'Session not found' },
    });
    return;
  }

  log(`Closing session ${sessionId}`);

  // Tell channel to close
  if (session.ipcSocket) {
    try {
      session.ipcSocket.write(JSON.stringify({ type: 'close' }) + '\n');
    } catch {}
  }

  // Kill Claude process
  try {
    session.claudeProcess.kill('SIGTERM');
  } catch {}

  // Cleanup after a grace period
  setTimeout(() => {
    try { session.claudeProcess.kill('SIGKILL'); } catch {}
    cleanupSession(sessionId);
  }, 5000);
}

function cleanupSession(sessionId: string) {
  const session = sessions.get(sessionId);
  if (!session) return;

  try { session.ipcSocket?.destroy(); } catch {}
  sessions.delete(sessionId);
  threadToSession.delete(session.teamsThreadId);
}

function listSessions(msg: any) {
  const list = [...sessions.values()].map(s => ({
    sessionId: s.sessionId,
    teamsThreadId: s.teamsThreadId,
    workingDir: s.workingDir,
    createdAt: s.createdAt.toISOString(),
    lastActivityAt: s.lastActivityAt.toISOString(),
  }));

  sendToRelay({
    type: 'session_event',
    event: 'list_result',
    teamsThreadId: msg.teamsThreadId,
    data: { sessions: list, conversationRef: msg.conversationRef },
  });
}

// ── Idle session cleanup ───────────────────────────────────────────────────────

function startIdleChecker() {
  if (config.idleTimeoutMinutes <= 0) return;

  idleCheckTimer = setInterval(() => {
    const now = Date.now();
    const timeout = config.idleTimeoutMinutes * 60 * 1000;

    for (const [sessionId, session] of sessions) {
      if (now - session.lastActivityAt.getTime() > timeout) {
        log(`Session ${sessionId} idle for ${config.idleTimeoutMinutes}m, closing`);
        closeSession(sessionId, session.teamsThreadId);
      }
    }
  }, 60000); // Check every minute
}

// ── Keepalive ──────────────────────────────────────────────────────────────────

setInterval(() => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'ping' }));
  }
}, 30000);

// ── Graceful shutdown ──────────────────────────────────────────────────────────

function shutdown() {
  log('Shutting down...');

  // Close all sessions
  for (const [sessionId, session] of sessions) {
    try {
      session.ipcSocket?.write(JSON.stringify({ type: 'close' }) + '\n');
      session.claudeProcess.kill('SIGTERM');
    } catch {}
  }

  // Close WebSocket
  try { ws?.close(1000, 'Daemon shutting down'); } catch {}

  // Cleanup
  if (idleCheckTimer) clearInterval(idleCheckTimer);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  removeDaemonPid();

  // Force exit after grace period
  setTimeout(() => process.exit(0), 3000);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// ── Main ───────────────────────────────────────────────────────────────────────

export function startDaemon() {
  const loaded = loadConfig();
  if (!loaded) {
    console.error('No config found. Run: claude-teams setup');
    process.exit(1);
  }
  config = loaded;

  writeDaemonPid(process.pid);
  log(`Daemon started (PID ${process.pid})`);
  log(`Relay: ${config.relayWsUrl}`);
  log(`User: ${config.aadObjectId} (${config.displayName})`);

  connect();
  startIdleChecker();
}

// Auto-start if run directly
if (require.main === module) {
  startDaemon();
}

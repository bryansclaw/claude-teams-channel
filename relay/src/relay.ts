/**
 * relay.ts — WebSocket server for local daemons.
 *
 * Each developer's daemon connects here. Messages are routed by Azure AD object ID.
 */

import { WebSocketServer, WebSocket } from 'ws';
import { Server as HttpServer } from 'http';
import { v4 as uuid } from 'uuid';

// ── Protocol types ─────────────────────────────────────────────────────────────

export interface RelayMessage {
  type: string;
  [key: string]: any;
}

// Messages FROM relay TO daemon
export interface InboundMessage extends RelayMessage {
  type: 'teams_message';
  sessionId: string;
  teamsThreadId: string;
  text: string;
  senderName: string;
  senderAadObjectId: string;
  conversationRef: any;
  serviceUrl: string;
  timestamp: string;
}

export interface SessionCommand extends RelayMessage {
  type: 'session_command';
  command: 'open' | 'close' | 'list';
  sessionId?: string;
  teamsThreadId: string;
  workingDir?: string;
  conversationRef: any;
  serviceUrl: string;
  senderAadObjectId: string;
}

// Messages FROM daemon TO relay
export interface OutboundReply extends RelayMessage {
  type: 'reply';
  sessionId: string;
  teamsThreadId: string;
  text: string;
}

export interface SessionEvent extends RelayMessage {
  type: 'session_event';
  event: 'opened' | 'closed' | 'error' | 'list_result';
  sessionId?: string;
  teamsThreadId: string;
  data?: any;
}

export interface AuthMessage extends RelayMessage {
  type: 'auth';
  aadObjectId: string;
  token?: string;
}

// ── Connection state ───────────────────────────────────────────────────────────

interface DaemonConnection {
  id: string;
  ws: WebSocket;
  aadObjectId: string | null;
  authenticated: boolean;
  connectedAt: Date;
}

const connections = new Map<string, DaemonConnection>();
/** aadObjectId → connectionId */
const userConnections = new Map<string, string>();

// ── Logging ────────────────────────────────────────────────────────────────────

function log(msg: string, ...args: any[]) {
  console.log(`[relay] ${msg}`, ...args);
}

// ── Public API ─────────────────────────────────────────────────────────────────

export function sendToDaemon(aadObjectId: string, message: RelayMessage): boolean {
  const connId = userConnections.get(aadObjectId);
  if (!connId) return false;
  const conn = connections.get(connId);
  if (!conn || conn.ws.readyState !== WebSocket.OPEN) return false;
  conn.ws.send(JSON.stringify(message));
  return true;
}

export function isDaemonConnected(aadObjectId: string): boolean {
  const connId = userConnections.get(aadObjectId);
  if (!connId) return false;
  const conn = connections.get(connId);
  return !!conn && conn.ws.readyState === WebSocket.OPEN;
}

export type ReplyHandler = (msg: OutboundReply) => Promise<void>;
export type SessionEventHandler = (msg: SessionEvent) => Promise<void>;

let onReply: ReplyHandler = async () => {};
let onSessionEvent: SessionEventHandler = async () => {};

export function setReplyHandler(handler: ReplyHandler) { onReply = handler; }
export function setSessionEventHandler(handler: SessionEventHandler) { onSessionEvent = handler; }

// ── WebSocket server setup ─────────────────────────────────────────────────────

export function createRelayServer(server: HttpServer): WebSocketServer {
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws: WebSocket) => {
    const connId = uuid();
    const conn: DaemonConnection = {
      id: connId,
      ws,
      aadObjectId: null,
      authenticated: false,
      connectedAt: new Date(),
    };
    connections.set(connId, conn);
    log(`Daemon connected: ${connId}`);

    // Send a hello so the daemon knows it's connected
    ws.send(JSON.stringify({ type: 'hello', connectionId: connId }));

    ws.on('message', async (raw: Buffer) => {
      let msg: RelayMessage;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON' }));
        return;
      }

      // First message must be auth
      if (!conn.authenticated) {
        if (msg.type !== 'auth') {
          ws.send(JSON.stringify({ type: 'error', message: 'Must authenticate first' }));
          return;
        }
        const authMsg = msg as AuthMessage;
        if (!authMsg.aadObjectId) {
          ws.send(JSON.stringify({ type: 'error', message: 'Missing aadObjectId' }));
          return;
        }

        // Simple token check — in production, verify a shared secret or JWT
        const expectedToken = process.env.RELAY_TOKEN;
        if (expectedToken && authMsg.token !== expectedToken) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid token' }));
          ws.close();
          return;
        }

        conn.aadObjectId = authMsg.aadObjectId;
        conn.authenticated = true;

        // Disconnect any previous connection for this user
        const prevConnId = userConnections.get(authMsg.aadObjectId);
        if (prevConnId && prevConnId !== connId) {
          const prev = connections.get(prevConnId);
          if (prev) {
            prev.ws.close(1000, 'Replaced by new connection');
            connections.delete(prevConnId);
          }
        }
        userConnections.set(authMsg.aadObjectId, connId);

        ws.send(JSON.stringify({ type: 'auth_ok', aadObjectId: authMsg.aadObjectId }));
        log(`Daemon authenticated: ${authMsg.aadObjectId}`);
        return;
      }

      // Route authenticated messages
      switch (msg.type) {
        case 'reply':
          await onReply(msg as OutboundReply);
          break;
        case 'session_event':
          await onSessionEvent(msg as SessionEvent);
          break;
        case 'ping':
          ws.send(JSON.stringify({ type: 'pong' }));
          break;
        default:
          log(`Unknown message type: ${msg.type}`);
      }
    });

    ws.on('close', () => {
      log(`Daemon disconnected: ${connId}`);
      if (conn.aadObjectId) {
        const current = userConnections.get(conn.aadObjectId);
        if (current === connId) userConnections.delete(conn.aadObjectId);
      }
      connections.delete(connId);
    });

    ws.on('error', (err) => {
      log(`WebSocket error for ${connId}:`, err.message);
    });
  });

  log('WebSocket relay server created on /ws');
  return wss;
}

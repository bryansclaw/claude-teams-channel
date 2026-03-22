#!/usr/bin/env node
/**
 * channel.ts — MCP Channel Server for Claude Code.
 *
 * Spawned by the daemon for each Claude Code session.
 * Communicates with the daemon via IPC (extra fd pipe) and with
 * Claude Code via stdio (MCP protocol).
 *
 * Declares the claude/channel capability so Claude Code registers
 * a notification listener, and exposes a `reply` tool for two-way chat.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import net from 'net';

// ── Configuration from environment ─────────────────────────────────────────────

const SESSION_ID = process.env.CLAUDE_TEAMS_SESSION_ID || 'unknown';
const TEAMS_THREAD_ID = process.env.CLAUDE_TEAMS_THREAD_ID || '';
const SENDER_NAME = process.env.CLAUDE_TEAMS_SENDER_NAME || '';
const IPC_FD = parseInt(process.env.CLAUDE_TEAMS_IPC_FD || '3', 10);

// ── IPC to daemon ──────────────────────────────────────────────────────────────

let ipcSocket: net.Socket | null = null;

function setupIPC(): net.Socket {
  const socket = new net.Socket({ fd: IPC_FD });
  let buffer = '';

  socket.on('data', (data: Buffer) => {
    buffer += data.toString();
    let newlineIdx: number;
    while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      try {
        const msg = JSON.parse(line);
        handleDaemonMessage(msg);
      } catch {}
    }
  });

  socket.on('error', () => {
    // Daemon disconnected, exit gracefully
    process.exit(0);
  });

  return socket;
}

function sendToDaemon(msg: any) {
  if (ipcSocket) {
    ipcSocket.write(JSON.stringify(msg) + '\n');
  }
}

// ── MCP Server ─────────────────────────────────────────────────────────────────

const mcp = new Server(
  { name: 'claude-teams', version: '1.0.0' },
  {
    capabilities: {
      experimental: { 'claude/channel': {} },
      tools: {},
    },
    instructions:
      `You are connected to Microsoft Teams via the claude-teams channel. ` +
      `Messages arrive as <channel source="claude-teams" sender="..." conversation_id="...">. ` +
      `The sender is a verified Teams user (Azure AD authenticated). ` +
      `Use the "reply" tool to respond. Always pass back the conversation_id from the message. ` +
      `Be helpful, concise, and professional. You can run commands and edit files as requested.`,
  }
);

// Tool: reply — sends a message back to Teams
mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'reply',
      description: 'Send a reply message back to the Teams conversation',
      inputSchema: {
        type: 'object' as const,
        properties: {
          conversation_id: {
            type: 'string',
            description: 'The conversation_id from the incoming channel message',
          },
          text: {
            type: 'string',
            description: 'The message text to send back to Teams',
          },
        },
        required: ['conversation_id', 'text'],
      },
    },
  ],
}));

mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name === 'reply') {
    const { conversation_id, text } = request.params.arguments as {
      conversation_id: string;
      text: string;
    };

    // Send reply through daemon → relay → Teams
    sendToDaemon({
      type: 'reply',
      sessionId: SESSION_ID,
      teamsThreadId: conversation_id || TEAMS_THREAD_ID,
      text,
    });

    return {
      content: [{ type: 'text', text: 'Reply sent to Teams.' }],
    };
  }

  return {
    content: [{ type: 'text', text: `Unknown tool: ${request.params.name}` }],
    isError: true,
  };
});

// ── Handle messages from daemon (IPC) ──────────────────────────────────────────

function handleDaemonMessage(msg: any) {
  if (msg.type === 'teams_message') {
    // Push to Claude Code as a channel notification
    mcp.notification({
      method: 'notifications/claude/channel',
      params: {
        content: msg.text,
        meta: {
          sender: msg.senderName || SENDER_NAME,
          conversation_id: msg.teamsThreadId || TEAMS_THREAD_ID,
          session_id: SESSION_ID,
        },
      },
    }).catch(() => {});
  } else if (msg.type === 'close') {
    process.exit(0);
  }
}

// ── Main ───────────────────────────────────────────────────────────────────────

async function main() {
  // Set up IPC with daemon
  try {
    ipcSocket = setupIPC();
  } catch {
    // If no IPC fd available (e.g. testing), run without daemon connection
    console.error('[channel] No IPC connection to daemon, running standalone');
  }

  // Connect to Claude Code over stdio
  const transport = new StdioServerTransport();
  await mcp.connect(transport);

  // Signal ready to daemon
  sendToDaemon({ type: 'channel_ready', sessionId: SESSION_ID });
}

main().catch((err) => {
  console.error('[channel] Fatal error:', err);
  process.exit(1);
});

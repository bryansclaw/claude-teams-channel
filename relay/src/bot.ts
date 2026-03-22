/**
 * bot.ts — Bot Framework message handler.
 *
 * Receives Teams messages, extracts Azure AD object ID for sender gating,
 * and routes them to the appropriate daemon via the relay.
 */

import {
  ActivityHandler,
  TurnContext,
  ConversationReference,
  ActivityTypes,
  BotFrameworkAdapter,
  ConversationParameters,
  Activity,
} from 'botbuilder';
import { v4 as uuid } from 'uuid';
import {
  upsertUser,
  getSessionByThread,
  getSessionsForUser,
  createSession,
  removeSession,
  SessionEntry,
} from './store';
import {
  sendToDaemon,
  isDaemonConnected,
  InboundMessage,
  SessionCommand,
  OutboundReply,
  SessionEvent,
  setReplyHandler,
  setSessionEventHandler,
} from './relay';

// ── Helpers ────────────────────────────────────────────────────────────────────

function getAadObjectId(context: TurnContext): string | undefined {
  return (context.activity.from as any)?.aadObjectId;
}

function getConversationRef(context: TurnContext): Partial<ConversationReference> {
  return TurnContext.getConversationReference(context.activity);
}

function isThreadMessage(context: TurnContext): boolean {
  const conv = context.activity.conversation;
  // In Teams, thread replies have an id like "19:...@thread.tacv2;messageid=..."
  return conv?.id?.includes(';messageid=') || false;
}

function getThreadId(context: TurnContext): string {
  return context.activity.conversation?.id || '';
}

// ── Bot class ──────────────────────────────────────────────────────────────────

export class TeamsRelayBot extends ActivityHandler {
  private adapter: BotFrameworkAdapter;

  constructor(adapter: BotFrameworkAdapter) {
    super();
    this.adapter = adapter;
    this.setupReplyHandlers();

    // Handle incoming messages
    this.onMessage(async (context, next) => {
      await this.handleMessage(context);
      await next();
    });

    // Welcome new members
    this.onMembersAdded(async (context, next) => {
      for (const member of context.activity.membersAdded || []) {
        if (member.id !== context.activity.recipient.id) {
          await context.sendActivity(
            '👋 Hi! I\'m the Claude Code bot. Send me a message or use `/help` to get started.\n\n' +
            'Make sure your local daemon is running (`claude-teams start`).'
          );
        }
      }
      await next();
    });
  }

  private setupReplyHandlers() {
    // Handle replies from daemons → send to Teams
    setReplyHandler(async (msg: OutboundReply) => {
      const session = getSessionByThread(msg.teamsThreadId);
      if (!session?.conversationRef) return;

      try {
        await this.adapter.continueConversation(
          session.conversationRef as ConversationReference,
          async (context) => {
            await context.sendActivity(msg.text);
          }
        );
      } catch (err: any) {
        console.error(`[bot] Failed to send reply to Teams:`, err.message);
      }
    });

    // Handle session events from daemons → send status to Teams
    setSessionEventHandler(async (msg: SessionEvent) => {
      const session = getSessionByThread(msg.teamsThreadId);
      const convRef = session?.conversationRef || msg.data?.conversationRef;
      if (!convRef) return;

      try {
        await this.adapter.continueConversation(
          convRef as ConversationReference,
          async (context) => {
            switch (msg.event) {
              case 'opened':
                await context.sendActivity(
                  `✅ Claude Code session started${msg.data?.workingDir ? ` in \`${msg.data.workingDir}\`` : ''}\n` +
                  `Session ID: \`${msg.sessionId}\``
                );
                break;
              case 'closed':
                if (msg.sessionId) removeSession(msg.sessionId);
                await context.sendActivity('🔴 Session closed.');
                break;
              case 'error':
                await context.sendActivity(`❌ Error: ${msg.data?.message || 'Unknown error'}`);
                break;
              case 'list_result':
                const sessions: SessionEntry[] = msg.data?.sessions || [];
                if (sessions.length === 0) {
                  await context.sendActivity('No active sessions.');
                } else {
                  const lines = sessions.map((s, i) =>
                    `${i + 1}. \`${s.sessionId.slice(0, 8)}\` — ${s.workingDir || '(no dir)'} — last active ${s.lastActivityAt}`
                  );
                  await context.sendActivity(`**Active sessions:**\n${lines.join('\n')}`);
                }
                break;
            }
          }
        );
      } catch (err: any) {
        console.error(`[bot] Failed to send session event to Teams:`, err.message);
      }
    });
  }

  private async handleMessage(context: TurnContext) {
    const aadObjectId = getAadObjectId(context);
    if (!aadObjectId) {
      await context.sendActivity('⚠️ Unable to identify you. Azure AD object ID is required.');
      return;
    }

    const text = (context.activity.text || '').trim();
    const senderName = context.activity.from?.name || 'Unknown';

    // Update user registry
    upsertUser(aadObjectId, senderName);

    // Check if daemon is connected
    if (!isDaemonConnected(aadObjectId)) {
      await context.sendActivity(
        '⚠️ Your local daemon is not connected.\n\n' +
        'Run `claude-teams start` on your machine to connect.'
      );
      return;
    }

    const threadId = getThreadId(context);
    const convRef = getConversationRef(context);
    const serviceUrl = context.activity.serviceUrl || '';

    // Handle commands
    if (text.startsWith('/')) {
      await this.handleCommand(context, text, aadObjectId, threadId, convRef, serviceUrl);
      return;
    }

    // Check if this is a message in an existing session thread
    const existingSession = getSessionByThread(threadId);
    if (existingSession) {
      // Route to existing session
      const msg: InboundMessage = {
        type: 'teams_message',
        sessionId: existingSession.sessionId,
        teamsThreadId: threadId,
        text,
        senderName,
        senderAadObjectId: aadObjectId,
        conversationRef: convRef,
        serviceUrl,
        timestamp: new Date().toISOString(),
      };
      if (!sendToDaemon(aadObjectId, msg)) {
        await context.sendActivity('⚠️ Failed to reach your daemon. Is it still running?');
      }
      return;
    }

    // New conversation — create a session
    await this.openNewSession(context, aadObjectId, threadId, convRef, serviceUrl);
  }

  private async handleCommand(
    context: TurnContext,
    text: string,
    aadObjectId: string,
    threadId: string,
    convRef: Partial<ConversationReference>,
    serviceUrl: string,
  ) {
    const parts = text.split(/\s+/);
    const cmd = parts[0].toLowerCase();

    switch (cmd) {
      case '/help':
        await context.sendActivity(
          '**Claude Code Teams Bot — Commands:**\n\n' +
          '• `/new` — Start a new Claude Code session\n' +
          '• `/open <path>` — Start a session in a specific directory\n' +
          '• `/list` — Show active sessions\n' +
          '• `/close` — Close the current thread\'s session\n' +
          '• `/help` — Show this help\n\n' +
          'Or just send a message to start/continue a session.'
        );
        break;

      case '/new':
        await this.openNewSession(context, aadObjectId, threadId, convRef, serviceUrl);
        break;

      case '/open': {
        const workingDir = parts.slice(1).join(' ') || undefined;
        await this.openNewSession(context, aadObjectId, threadId, convRef, serviceUrl, workingDir);
        break;
      }

      case '/list': {
        const cmd: SessionCommand = {
          type: 'session_command',
          command: 'list',
          teamsThreadId: threadId,
          conversationRef: convRef,
          serviceUrl,
          senderAadObjectId: aadObjectId,
        };
        if (!sendToDaemon(aadObjectId, cmd)) {
          await context.sendActivity('⚠️ Failed to reach your daemon.');
        }
        break;
      }

      case '/close': {
        const session = getSessionByThread(threadId);
        if (!session) {
          await context.sendActivity('No active session in this thread.');
          return;
        }
        const cmd: SessionCommand = {
          type: 'session_command',
          command: 'close',
          sessionId: session.sessionId,
          teamsThreadId: threadId,
          conversationRef: convRef,
          serviceUrl,
          senderAadObjectId: aadObjectId,
        };
        if (!sendToDaemon(aadObjectId, cmd)) {
          await context.sendActivity('⚠️ Failed to reach your daemon.');
        }
        break;
      }

      default:
        await context.sendActivity(`Unknown command: \`${cmd}\`. Use \`/help\` for available commands.`);
    }
  }

  private async openNewSession(
    context: TurnContext,
    aadObjectId: string,
    threadId: string,
    convRef: Partial<ConversationReference>,
    serviceUrl: string,
    workingDir?: string,
  ) {
    const sessionId = uuid();
    const now = new Date().toISOString();

    // Register the session
    const session: SessionEntry = {
      sessionId,
      aadObjectId,
      teamsThreadId: threadId,
      serviceUrl,
      conversationRef: convRef,
      workingDir,
      createdAt: now,
      lastActivityAt: now,
    };
    createSession(session);

    // Tell the daemon to open a session
    const cmd: SessionCommand = {
      type: 'session_command',
      command: 'open',
      sessionId,
      teamsThreadId: threadId,
      workingDir,
      conversationRef: convRef,
      serviceUrl,
      senderAadObjectId: aadObjectId,
    };

    if (!sendToDaemon(aadObjectId, cmd)) {
      removeSession(sessionId);
      await context.sendActivity('⚠️ Failed to reach your daemon. Is it running?');
      return;
    }

    await context.sendActivity('⏳ Starting Claude Code session...');
  }
}

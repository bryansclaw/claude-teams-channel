/**
 * index.ts — Relay server entry point.
 *
 * Starts Express + Bot Framework adapter + WebSocket relay.
 */

import express from 'express';
import { BotFrameworkAdapter } from 'botbuilder';
import { createServer } from 'http';
import { TeamsRelayBot } from './bot';
import { createRelayServer } from './relay';

// ── Configuration ──────────────────────────────────────────────────────────────

const PORT = parseInt(process.env.PORT || '3978', 10);
const MICROSOFT_APP_ID = process.env.MICROSOFT_APP_ID || '';
const MICROSOFT_APP_PASSWORD = process.env.MICROSOFT_APP_PASSWORD || '';

if (!MICROSOFT_APP_ID || !MICROSOFT_APP_PASSWORD) {
  console.warn(
    '[relay] WARNING: MICROSOFT_APP_ID and/or MICROSOFT_APP_PASSWORD not set.\n' +
    '        Bot Framework auth will be disabled (OK for local dev only).'
  );
}

// ── Bot Framework adapter ──────────────────────────────────────────────────────

const adapter = new BotFrameworkAdapter({
  appId: MICROSOFT_APP_ID,
  appPassword: MICROSOFT_APP_PASSWORD,
});

adapter.onTurnError = async (context, error) => {
  console.error(`[bot] Unhandled error:`, error);
  try {
    await context.sendActivity('❌ An internal error occurred. Please try again.');
  } catch {}
};

const bot = new TeamsRelayBot(adapter);

// ── Express app ────────────────────────────────────────────────────────────────

const app = express();

// Bot Framework messaging endpoint
app.post('/api/messages', async (req, res) => {
  await adapter.processActivity(req, res, async (context) => {
    await bot.run(context);
  });
});

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

// ── Start server ───────────────────────────────────────────────────────────────

const server = createServer(app);

// Attach WebSocket relay to the same HTTP server
createRelayServer(server);

server.listen(PORT, () => {
  console.log(`[relay] Server listening on port ${PORT}`);
  console.log(`[relay] Bot endpoint: http://localhost:${PORT}/api/messages`);
  console.log(`[relay] WebSocket relay: ws://localhost:${PORT}/ws`);
  console.log(`[relay] Health check: http://localhost:${PORT}/health`);
});

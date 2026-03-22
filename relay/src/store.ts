/**
 * store.ts — User registry and session mapping.
 *
 * Persists a simple JSON file that maps Azure AD object IDs to relay metadata.
 * Also maintains in-memory session state for active Teams threads ↔ daemon sessions.
 */

import fs from 'fs';
import path from 'path';

// ── Types ──────────────────────────────────────────────────────────────────────

export interface UserEntry {
  /** Azure AD object ID (oid claim) — the stable user identifier */
  aadObjectId: string;
  /** Display name from Teams */
  displayName: string;
  /** Timestamp of first registration */
  registeredAt: string;
  /** Timestamp of last activity */
  lastSeenAt: string;
}

export interface SessionEntry {
  /** Unique session ID (UUID) */
  sessionId: string;
  /** Azure AD object ID of the owner */
  aadObjectId: string;
  /** Teams conversation ID (thread) */
  teamsThreadId: string;
  /** Teams service URL for proactive messaging */
  serviceUrl: string;
  /** Teams conversation reference for proactive messaging */
  conversationRef: any;
  /** Working directory for the Claude Code session */
  workingDir?: string;
  /** When the session was created */
  createdAt: string;
  /** Last message timestamp */
  lastActivityAt: string;
}

// ── Registry (disk-backed) ─────────────────────────────────────────────────────

const REGISTRY_PATH = process.env.REGISTRY_PATH || path.join(process.cwd(), 'data', 'users.json');

function ensureDir(filePath: string) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function loadRegistry(): Map<string, UserEntry> {
  try {
    const raw = fs.readFileSync(REGISTRY_PATH, 'utf-8');
    const arr: UserEntry[] = JSON.parse(raw);
    return new Map(arr.map(u => [u.aadObjectId, u]));
  } catch {
    return new Map();
  }
}

function saveRegistry(reg: Map<string, UserEntry>) {
  ensureDir(REGISTRY_PATH);
  fs.writeFileSync(REGISTRY_PATH, JSON.stringify([...reg.values()], null, 2));
}

const registry = loadRegistry();

export function getUser(aadObjectId: string): UserEntry | undefined {
  return registry.get(aadObjectId);
}

export function upsertUser(aadObjectId: string, displayName: string): UserEntry {
  const existing = registry.get(aadObjectId);
  const now = new Date().toISOString();
  const entry: UserEntry = {
    aadObjectId,
    displayName,
    registeredAt: existing?.registeredAt || now,
    lastSeenAt: now,
  };
  registry.set(aadObjectId, entry);
  saveRegistry(registry);
  return entry;
}

export function listUsers(): UserEntry[] {
  return [...registry.values()];
}

// ── Sessions (in-memory) ───────────────────────────────────────────────────────

/** sessionId → SessionEntry */
const sessions = new Map<string, SessionEntry>();

/** teamsThreadId → sessionId */
const threadToSession = new Map<string, string>();

/** aadObjectId → Set<sessionId> */
const userSessions = new Map<string, Set<string>>();

export function createSession(entry: SessionEntry): void {
  sessions.set(entry.sessionId, entry);
  threadToSession.set(entry.teamsThreadId, entry.sessionId);
  const set = userSessions.get(entry.aadObjectId) || new Set();
  set.add(entry.sessionId);
  userSessions.set(entry.aadObjectId, set);
}

export function getSession(sessionId: string): SessionEntry | undefined {
  return sessions.get(sessionId);
}

export function getSessionByThread(teamsThreadId: string): SessionEntry | undefined {
  const sid = threadToSession.get(teamsThreadId);
  return sid ? sessions.get(sid) : undefined;
}

export function getSessionsForUser(aadObjectId: string): SessionEntry[] {
  const set = userSessions.get(aadObjectId);
  if (!set) return [];
  return [...set].map(sid => sessions.get(sid)!).filter(Boolean);
}

export function removeSession(sessionId: string): void {
  const entry = sessions.get(sessionId);
  if (!entry) return;
  sessions.delete(sessionId);
  threadToSession.delete(entry.teamsThreadId);
  const set = userSessions.get(entry.aadObjectId);
  if (set) {
    set.delete(sessionId);
    if (set.size === 0) userSessions.delete(entry.aadObjectId);
  }
}

export function touchSession(sessionId: string): void {
  const entry = sessions.get(sessionId);
  if (entry) entry.lastActivityAt = new Date().toISOString();
}

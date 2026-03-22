/**
 * config.ts — Local configuration management.
 *
 * Stores config in ~/.claude-teams/config.json.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';

// ── Types ──────────────────────────────────────────────────────────────────────

export interface LocalConfig {
  /** URL of the central relay server */
  relayUrl: string;
  /** WebSocket URL derived from relayUrl */
  relayWsUrl: string;
  /** Azure AD object ID of this user */
  aadObjectId: string;
  /** Display name */
  displayName: string;
  /** Shared auth token for relay */
  relayToken?: string;
  /** Idle session timeout in minutes (0 = disabled) */
  idleTimeoutMinutes: number;
  /** Default working directory for new sessions */
  defaultWorkingDir?: string;
  /** PID file location */
  pidFile: string;
  /** Log file location */
  logFile: string;
}

// ── Paths ──────────────────────────────────────────────────────────────────────

const CONFIG_DIR = path.join(os.homedir(), '.claude-teams');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const PID_FILE = path.join(CONFIG_DIR, 'daemon.pid');
const LOG_FILE = path.join(CONFIG_DIR, 'daemon.log');

export function getConfigDir(): string { return CONFIG_DIR; }
export function getConfigFile(): string { return CONFIG_FILE; }
export function getPidFile(): string { return PID_FILE; }
export function getLogFile(): string { return LOG_FILE; }

// ── Config operations ──────────────────────────────────────────────────────────

function ensureConfigDir() {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
  }
}

export function loadConfig(): LocalConfig | null {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf-8');
    return JSON.parse(raw) as LocalConfig;
  } catch {
    return null;
  }
}

export function saveConfig(config: LocalConfig): void {
  ensureConfigDir();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

export function configExists(): boolean {
  return fs.existsSync(CONFIG_FILE);
}

/** Convert an HTTP(S) relay URL to a WebSocket URL */
export function toWsUrl(relayUrl: string): string {
  const url = new URL(relayUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/ws';
  return url.toString();
}

/** Read daemon PID if running */
export function getDaemonPid(): number | null {
  try {
    const pid = parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim(), 10);
    // Check if process is alive
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

export function writeDaemonPid(pid: number): void {
  ensureConfigDir();
  fs.writeFileSync(PID_FILE, String(pid));
}

export function removeDaemonPid(): void {
  try { fs.unlinkSync(PID_FILE); } catch {}
}

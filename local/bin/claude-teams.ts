#!/usr/bin/env node
/**
 * claude-teams CLI — setup / start / stop / status
 */

import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import {
  loadConfig,
  configExists,
  getDaemonPid,
  removeDaemonPid,
  getLogFile,
  getConfigFile,
} from '../src/config';
import { runSetup } from '../src/pairing';

const DAEMON_SCRIPT = path.join(__dirname, '..', 'dist', 'src', 'daemon.js');
// If running via tsx/ts-node, use the .ts source
const DAEMON_SCRIPT_TS = path.join(__dirname, '..', 'src', 'daemon.ts');

function getDaemonPath(): string {
  if (fs.existsSync(DAEMON_SCRIPT)) return DAEMON_SCRIPT;
  return DAEMON_SCRIPT_TS;
}

async function main() {
  const command = process.argv[2] || 'help';

  switch (command) {
    case 'setup':
      await runSetup();
      break;

    case 'start':
      await startDaemon();
      break;

    case 'stop':
      stopDaemon();
      break;

    case 'status':
      showStatus();
      break;

    case 'logs':
      showLogs();
      break;

    case 'help':
    default:
      showHelp();
  }
}

async function startDaemon() {
  if (!configExists()) {
    console.log('No config found. Running setup first...\n');
    await runSetup();
  }

  const existingPid = getDaemonPid();
  if (existingPid) {
    console.log(`Daemon already running (PID ${existingPid})`);
    console.log('Use "claude-teams stop" first, or "claude-teams status" for info.');
    return;
  }

  const logFile = getLogFile();
  const logFd = fs.openSync(logFile, 'a');

  const daemonPath = getDaemonPath();
  const isTs = daemonPath.endsWith('.ts');

  const child = spawn(
    isTs ? 'npx' : 'node',
    isTs ? ['tsx', daemonPath] : [daemonPath],
    {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: { ...process.env },
    }
  );

  child.unref();
  fs.closeSync(logFd);

  console.log(`✅ Daemon started (PID ${child.pid})`);
  console.log(`   Logs: ${logFile}`);
  console.log(`   Config: ${getConfigFile()}`);
}

function stopDaemon() {
  const pid = getDaemonPid();
  if (!pid) {
    console.log('Daemon is not running.');
    return;
  }

  try {
    process.kill(pid, 'SIGTERM');
    console.log(`✅ Sent SIGTERM to daemon (PID ${pid})`);
    removeDaemonPid();
  } catch (err: any) {
    if (err.code === 'ESRCH') {
      console.log('Daemon process not found (stale PID file). Cleaning up.');
      removeDaemonPid();
    } else {
      console.error(`Failed to stop daemon: ${err.message}`);
    }
  }
}

function showStatus() {
  if (!configExists()) {
    console.log('❌ Not configured. Run: claude-teams setup');
    return;
  }

  const config = loadConfig();
  const pid = getDaemonPid();

  console.log('\n📊 Claude Teams Status\n');
  console.log(`  Config:    ${getConfigFile()}`);
  console.log(`  Relay:     ${config?.relayUrl || '(not set)'}`);
  console.log(`  User:      ${config?.displayName || '(not set)'} (${config?.aadObjectId || '?'})`);
  console.log(`  Daemon:    ${pid ? `Running (PID ${pid})` : 'Stopped'}`);
  console.log(`  Logs:      ${getLogFile()}`);
  console.log(`  Idle timeout: ${config?.idleTimeoutMinutes || 0} minutes`);
  console.log();
}

function showLogs() {
  const logFile = getLogFile();
  if (!fs.existsSync(logFile)) {
    console.log('No log file found.');
    return;
  }

  // Tail last 50 lines
  const content = fs.readFileSync(logFile, 'utf-8');
  const lines = content.split('\n');
  const tail = lines.slice(-50).join('\n');
  console.log(tail);
}

function showHelp() {
  console.log(`
claude-teams — Claude Code ↔ Microsoft Teams integration

Usage:
  claude-teams <command>

Commands:
  setup     Configure relay URL and user identity
  start     Start the local daemon (background)
  stop      Stop the local daemon
  status    Show configuration and daemon status
  logs      Tail daemon logs
  help      Show this help

Getting started:
  1. claude-teams setup    # Configure your connection
  2. claude-teams start    # Start the daemon
  3. Message the Teams bot # Start coding!
`);
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});

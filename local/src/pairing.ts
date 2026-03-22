/**
 * pairing.ts — Interactive setup / pairing flow.
 *
 * Prompts the user for relay URL and Azure AD object ID,
 * then saves config to ~/.claude-teams/config.json.
 */

import readline from 'readline';
import { saveConfig, toWsUrl, LocalConfig, getConfigFile } from './config';

function ask(rl: readline.Interface, question: string): Promise<string> {
  return new Promise((resolve) => {
    rl.question(question, (answer) => resolve(answer.trim()));
  });
}

export async function runSetup(): Promise<LocalConfig> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  console.log('\n🔧 Claude Teams — Setup\n');
  console.log('This will configure your local daemon to connect to the relay server.\n');

  const relayUrl = await ask(rl, 'Relay server URL (e.g. https://relay.example.com): ');
  if (!relayUrl) {
    console.error('Relay URL is required.');
    process.exit(1);
  }

  // Validate URL
  try { new URL(relayUrl); } catch {
    console.error('Invalid URL.');
    process.exit(1);
  }

  const aadObjectId = await ask(rl, 'Your Azure AD object ID: ');
  if (!aadObjectId) {
    console.error('Azure AD object ID is required.');
    process.exit(1);
  }

  const displayName = await ask(rl, 'Your display name: ');
  const relayToken = await ask(rl, 'Relay auth token (leave blank if none): ');

  const defaultDir = await ask(rl, 'Default working directory (leave blank for cwd): ');
  const idleStr = await ask(rl, 'Session idle timeout in minutes (default: 30, 0 to disable): ');
  const idleTimeoutMinutes = idleStr ? parseInt(idleStr, 10) : 30;

  rl.close();

  const config: LocalConfig = {
    relayUrl: relayUrl.replace(/\/$/, ''),
    relayWsUrl: toWsUrl(relayUrl),
    aadObjectId,
    displayName: displayName || 'Developer',
    relayToken: relayToken || undefined,
    idleTimeoutMinutes: isNaN(idleTimeoutMinutes) ? 30 : idleTimeoutMinutes,
    defaultWorkingDir: defaultDir || undefined,
    pidFile: '', // will use default
    logFile: '', // will use default
  };

  saveConfig(config);

  console.log(`\n✅ Config saved to ${getConfigFile()}`);
  console.log('\nNext steps:');
  console.log('  1. Make sure the relay server is running');
  console.log('  2. Message the Teams bot to pair your account');
  console.log('  3. Run: claude-teams start\n');

  return config;
}

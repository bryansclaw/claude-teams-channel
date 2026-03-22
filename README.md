# claude-teams-channel

Microsoft Teams channel integration for [Claude Code](https://code.claude.com). Chat with Claude Code from Teams — it runs on your machine, you talk to it from anywhere.

## Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                        Microsoft Teams                              │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐                         │
│  │ Thread 1  │  │ Thread 2  │  │ Thread 3  │  ← one thread/session │
│  └─────┬─────┘  └─────┬─────┘  └─────┬─────┘                      │
│        │              │              │                              │
└────────┼──────────────┼──────────────┼──────────────────────────────┘
         │              │              │
         ▼              ▼              ▼
┌──────────────────────────────────────────────┐
│           Central Relay Server               │
│                                              │
│  Express + Bot Framework SDK                 │
│  ┌────────────┐    ┌─────────────────────┐   │
│  │ /api/msgs  │    │ WebSocket /ws        │   │
│  │ (Teams→)   │    │ (↔ local daemons)   │   │
│  └────────────┘    └──────────┬──────────┘   │
│                               │              │
└───────────────────────────────┼──────────────┘
                                │
              ┌─────────────────┼─────────────────┐
              │                 │                  │
              ▼                 ▼                  ▼
   ┌──────────────┐  ┌──────────────┐  ┌──────────────┐
   │ Dev Machine A │  │ Dev Machine B │  │ Dev Machine C │
   │              │  │              │  │              │
   │  Daemon      │  │  Daemon      │  │  Daemon      │
   │  ├─Session 1 │  │  ├─Session 1 │  │  └─Session 1 │
   │  └─Session 2 │  │  └─Session 2 │  │              │
   │              │  │              │  │              │
   │  Claude Code │  │  Claude Code │  │  Claude Code │
   │  (local)     │  │  (local)     │  │  (local)     │
   └──────────────┘  └──────────────┘  └──────────────┘
```

**Two components:**

| Component | What it does | Where it runs |
|-----------|-------------|---------------|
| **Relay server** (`relay/`) | Bridges Teams ↔ developer daemons via Bot Framework + WebSocket | Your server / cloud |
| **Local daemon** (`local/`) | Manages Claude Code sessions, runs MCP channel server | Each dev machine |

## Quick Start

### 1. Deploy the Relay Server (admin, one-time)

```bash
cd relay/
npm install
npm run build

# Set credentials from Azure Bot registration
export MICROSOFT_APP_ID="your-app-id"
export MICROSOFT_APP_PASSWORD="your-app-password"

# Optional: shared secret for daemon auth
export RELAY_TOKEN="a-shared-secret"

npm start
# → Server on port 3978
```

Point your Azure Bot's messaging endpoint to `https://your-relay.example.com/api/messages`.

#### Docker deployment

```bash
cd relay/
docker build -t claude-teams-relay .
docker run -d \
  -p 3978:3978 \
  -e MICROSOFT_APP_ID="..." \
  -e MICROSOFT_APP_PASSWORD="..." \
  -e RELAY_TOKEN="..." \
  -v $(pwd)/data:/app/data \
  claude-teams-relay
```

### 2. Set Up Each Developer Machine

```bash
# Install globally
npm install -g claude-teams
# Or use npx
npx claude-teams setup

# Interactive setup
claude-teams setup
#   → Relay URL: https://your-relay.example.com
#   → Azure AD object ID: (from your Teams profile / Azure portal)
#   → Display name: Your Name
#   → Relay token: (the shared secret)

# Start the daemon
claude-teams start

# Check status
claude-teams status
```

### 3. Use It!

In Teams, message the bot:
- Just type a message → creates a new thread with a Claude session
- `/open ~/repos/my-project` → session in a specific directory
- `/list` → show active sessions
- `/close` → close the current session
- `/help` → show commands

## Commands Reference

### Teams Bot Commands

| Command | Description |
|---------|-------------|
| `/new` | Start a new Claude Code session (default directory) |
| `/open <path>` | Start a session in a specific directory |
| `/list` | List all active sessions |
| `/close` | Close the current thread's session |
| `/help` | Show available commands |

### CLI Commands

| Command | Description |
|---------|-------------|
| `claude-teams setup` | Configure relay URL, user identity |
| `claude-teams start` | Start the daemon in background |
| `claude-teams stop` | Stop the daemon |
| `claude-teams status` | Show config and daemon status |
| `claude-teams logs` | Tail daemon logs |

## Azure Bot Registration

1. Go to [Azure Portal](https://portal.azure.com) → **Create a resource** → **Azure Bot**
2. Fill in:
   - **Bot handle**: `claude-code-bot` (or whatever you like)
   - **Type of App**: Multi Tenant
   - **Creation Type**: Create new Microsoft App ID
3. After creation, go to **Configuration**:
   - **Messaging endpoint**: `https://your-relay.example.com/api/messages`
4. Go to **Channels** → Add **Microsoft Teams**
5. Copy the **Microsoft App ID** and **Password** (from Certificates & secrets) into your relay env vars

### Finding Your Azure AD Object ID

Your Azure AD object ID is used for sender gating (not your email or conversation ID).

- **Azure Portal**: Azure Active Directory → Users → your profile → Object ID
- **Teams Admin**: Users → select user → Object ID
- **PowerShell**: `Get-AzureADUser -ObjectId you@company.com | Select ObjectId`
- **Graph API**: `GET https://graph.microsoft.com/v1.0/me` → `id` field

## Running as a System Service

### macOS (launchd)

Create `~/Library/LaunchAgents/com.claude-teams.daemon.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.claude-teams.daemon</string>
    <key>ProgramArguments</key>
    <array>
        <string>/usr/local/bin/claude-teams</string>
        <string>start</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/tmp/claude-teams-daemon.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/claude-teams-daemon.log</string>
</dict>
</plist>
```

```bash
launchctl load ~/Library/LaunchAgents/com.claude-teams.daemon.plist
```

### Linux (systemd)

Create `~/.config/systemd/user/claude-teams.service`:

```ini
[Unit]
Description=Claude Teams Daemon
After=network.target

[Service]
Type=simple
ExecStart=/usr/local/bin/claude-teams start
Restart=on-failure
RestartSec=10
Environment=PATH=/usr/local/bin:/usr/bin:/bin

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable claude-teams
systemctl --user start claude-teams
```

## Configuration

Config is stored in `~/.claude-teams/config.json`:

```json
{
  "relayUrl": "https://relay.example.com",
  "relayWsUrl": "wss://relay.example.com/ws",
  "aadObjectId": "12345678-abcd-...",
  "displayName": "Your Name",
  "relayToken": "shared-secret",
  "idleTimeoutMinutes": 30,
  "defaultWorkingDir": "/home/you/repos"
}
```

| Field | Description | Default |
|-------|-------------|---------|
| `relayUrl` | Central relay server URL | Required |
| `aadObjectId` | Your Azure AD object ID | Required |
| `displayName` | Your display name in Teams | `"Developer"` |
| `relayToken` | Shared auth token | Optional |
| `idleTimeoutMinutes` | Auto-close idle sessions | `30` |
| `defaultWorkingDir` | Default `cwd` for new sessions | Current directory |

## WebSocket Protocol

All messages are JSON with a `type` field.

### Daemon → Relay

| Type | Description |
|------|-------------|
| `auth` | `{ type, aadObjectId, token }` — first message after connect |
| `reply` | `{ type, sessionId, teamsThreadId, text }` — Claude's reply |
| `session_event` | `{ type, event, sessionId, teamsThreadId, data }` — session lifecycle |
| `ping` | Keepalive |

### Relay → Daemon

| Type | Description |
|------|-------------|
| `hello` | `{ type, connectionId }` — sent on connect |
| `auth_ok` | Authentication confirmed |
| `teams_message` | `{ type, sessionId, teamsThreadId, text, senderName, ... }` |
| `session_command` | `{ type, command, sessionId, teamsThreadId, ... }` |
| `pong` | Keepalive response |
| `error` | `{ type, message }` |

## Security

- **Sender gating**: Messages are gated on Azure AD object ID, NOT conversation ID. This prevents prompt injection from shared channels.
- **Relay auth**: Optional shared token (`RELAY_TOKEN`) for daemon authentication.
- **Local only**: Claude Code runs locally on the developer's machine. No code leaves the machine.
- **Bot Framework auth**: Standard Microsoft bot authentication via App ID + Password.
- **IPC isolation**: Each Claude session gets its own IPC channel to the daemon.

## How the MCP Channel Works

The channel server (`local/src/channel.ts`) implements the [Claude Code channels contract](https://code.claude.com/docs/en/channels-reference):

1. **Declares `claude/channel` capability** → Claude Code registers a notification listener
2. **Emits `notifications/claude/channel`** events when a Teams message arrives
3. **Exposes a `reply` tool** so Claude can send messages back to Teams
4. **Communicates via stdio** with Claude Code (MCP protocol)
5. **Communicates via IPC** with the daemon (for relay routing)

## Relay Server Environment Variables

| Variable | Description | Required |
|----------|-------------|----------|
| `MICROSOFT_APP_ID` | Azure Bot App ID | Yes |
| `MICROSOFT_APP_PASSWORD` | Azure Bot App Password | Yes |
| `PORT` | HTTP port | No (default: `3978`) |
| `RELAY_TOKEN` | Shared daemon auth token | No |
| `REGISTRY_PATH` | Path to user registry JSON | No (default: `./data/users.json`) |

## Troubleshooting

**"Your local daemon is not connected"**
→ Run `claude-teams start` on your machine. Check `claude-teams status`.

**"Must authenticate first"**
→ Check that your `aadObjectId` in config matches your Teams identity.

**"Invalid token"**
→ `RELAY_TOKEN` on relay and `relayToken` in local config must match.

**Session not starting**
→ Make sure `claude` CLI is installed and in PATH. Check `claude-teams logs`.

**Bot not responding in Teams**
→ Verify Azure Bot messaging endpoint points to relay. Check relay logs.

## License

MIT

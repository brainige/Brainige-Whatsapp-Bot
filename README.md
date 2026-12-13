# Brainige WhatsApp Bot

![version](https://img.shields.io/badge/version-6.5.0-informational)
![license](https://img.shields.io/badge/license-Apache%202.0-blue)
![node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)

Brainige WhatsApp Bot answers customer questions on business and personal WhatsApp accounts. It searches a hand-edited knowledge base first. When no answer matches, it asks a local large language model (LLM). An LLM answer enters the knowledge base only after the owner approves it.

You run the bot on your own machine, so customer data stays local. It controls WhatsApp Web through headless Chrome and runs the LLM in LM Studio. The optional VirusTotal link check is the only external call.

- [What it does](#what-it-does)
- [Tech stack](#tech-stack)
- [Requirements](#requirements)
- [Setup](#setup)
- [Running it](#running-it)
- [The knowledge base](#the-knowledge-base)
- [Reviewing what the LLM wants to learn](#reviewing-what-the-llm-wants-to-learn)
- [Admin commands](#admin-commands)
- [The dashboard](#the-dashboard)
- [Testing](#testing)
- [GitHub CI](#github-ci)
- [Project layout](#project-layout)
- [Roadmap](#roadmap)
- [Community](#community)
- [Support](#support)
- [Troubleshooting](#troubleshooting)
- [Notes and limits](#notes-and-limits)
- [License](#license)

## What it does

The bot includes the following features:

- **Hybrid search:** Combines word overlap with `all-MiniLM-L6-v2` embeddings to match questions without shared keywords
- **Multilingual replies:** Answers in English, Bengali, or Hindi, including greetings and unknown-answer fallbacks
- **Local LLM fallback:** Uses any LM Studio model when no stored answer matches, with Qwen3-1.7B as the default and a three-sentence cap
- **Human review queue:** Requires owner approval before an LLM-generated pair enters the knowledge base
- **Human-needed detection:** Uses all three detection layers for complaints, pricing disputes, or urgent requests
- **Link safety:** Checks VirusTotal, records local verdicts, and alerts the owner about malicious links without notifying customers
- **Send pacing:** Adds 3 to 6 second gaps, queues replies above roughly 25 per hour, and suppresses duplicates
- **Name-triggered pause:** Pauses auto-replies when a customer addresses the owner by name
- **Owner handoff:** Pauses replies for 30 minutes after an owner phone reply, while logging and learning continue
- **Media sending:** Sends files with `!sendmedia` under the same 20 MB cap and logging as incoming media
- **Miss log:** Records unanswered questions for `!misses`
- **Group support:** Answers in approved groups and learns only from the owner's replies there
- **Daily digest:** Summarizes activity at 21:00
- **Local logging:** Stores chats, errors, saved media, and link verdicts locally

The review queue, miss log, and owner handoff reduce the risk of a small model giving a customer the wrong answer.

## Tech stack

| Part | Tools |
|---|---|
| Runtime | Node.js 20 or newer, JavaScript |
| WhatsApp | `whatsapp-web.js`, headless Chrome |
| Storage | `better-sqlite3`, JSON files |
| Knowledge search | `@xenova/transformers`, `all-MiniLM-L6-v2` |
| Local AI | LM Studio, Qwen3-1.7B by default |
| Dashboard | React and Vite with Lenis scrolling and bundled local fonts; live data over local HTTP and SSE |

## Requirements

- Install Node.js 20 or newer. The bot still runs on Node.js; Bun is only the package manager
- Install [Bun](https://bun.sh/docs/installation). Bun 1.3.14 is the version verified for this project
- Install Google Chrome so `whatsapp-web.js` can control it headlessly
- Install LM Studio on the same machine and load a model. Any model served by LM Studio works. The default config expects Qwen3-1.7B at `http://127.0.0.1:1234`. If you choose another model, set `LLM_MODEL`
- Add a VirusTotal API key if you want link scanning. You can use the free tier. If you don't add a key, the bot records links without scanning them

## Setup

Once you've cloned the repository, run these commands in your terminal:

```bash
git clone https://github.com/brainige/Brainige-Whatsapp-Bot.git
cd Brainige-Whatsapp-Bot
bun install
cp .env.example .env
```

If `cp` isn't available in your Windows terminal, use your file manager to copy `.env.example` to `.env` instead.

Bun is the default package manager for this project. Use `bun.lock` for normal installs. `package-lock.json` is kept temporarily as a rollback reference, not as a second lockfile to update.

On Windows, `better-sqlite3` uses its bundled prebuilt binary. Only `sharp` is trusted to run its native install script. If either native module doesn't load, review the package's install script and run `bun pm trust sharp` or `bun pm trust better-sqlite3`, then run `bun install`. The trust command adds that package to `trustedDependencies`, so do not run it for packages you have not reviewed.

Open `.env` and fill in the values below. If you don't have a VirusTotal key yet, leave it empty.

| Variable | What it is |
|---|---|
| `VT_API_KEY` | VirusTotal key. Leave empty to skip link scanning. |
| `ADMIN` | Your WhatsApp number in JID form: country code + number + `@c.us`. Commands only work from this number. |
| `LLM_URL` | Where LM Studio listens. Default `http://127.0.0.1:1234/v1/chat/completions`. |
| `LLM_MODEL` | Model name as LM Studio shows it. Default `Qwen3-1.7B-Instruct`. |
| `DASHBOARD_TOKEN` | Bearer token for the local dashboard. Leave it empty to keep the dashboard off while the bot runs normally. |
| `DASHBOARD_PORT` | Port for the dashboard. Default `7800`. |
| `BRAND_NAME` | Product name on the terminal banner, `!help`, and the daily digest. Default `Brainige`. |
| `OWNER_DISPLAY` | Your name in customer replies. Default `Utsab/Avi`. |
| `OWNER_DISPLAY_BN` / `OWNER_DISPLAY_HI` | Your name in Bengali and Hindi replies. Default `উৎসব/আভি` / `उत्सब/अवि`. |
| `PAUSE_NAMES` | Comma-separated names that pause replies when a customer addresses you. Default `utsab,avi`. An empty value turns the trigger off. |

## Running it

Before you start the bot, load a model in LM Studio and install Chrome.

1. Run `bun run start`.
2. Scan the QR code shown in the terminal. Open WhatsApp on your phone, then go to **Linked devices** and **Link a device**. You'll only need to do this once.
3. Keep the session in `.wwebjs_auth/`. You won't need another scan. When you want to log out, stop the bot and delete that folder.

## The knowledge base

Edit `memory/knowledge.json` by hand. It's the single source of truth:

```json
{
  "entries": [
    { "message": "what are your opening hours", "reply": "We're open 10am to 8pm, Monday to Saturday." }
  ]
}
```

Don't edit `knowledge.db`. It's only a rebuild cache of the JSON file. At startup, the bot checks a content hash and rebuilds the database when the JSON changes. A warm restart takes milliseconds. The bot doesn't edit the JSON for you.

After you edit the file by hand, you'll need to restart the bot to rebuild the cache and search your new pairs.

You'll find `knowledge.example.json` in the repository root. It contains three sample pairs. Copy it to `memory/knowledge.json` if you want examples instead of an empty base.

Unknown questions go to the LLM. Their answers wait in the review queue before they can enter the knowledge base.

## Reviewing what the LLM wants to learn

Send these commands from your admin WhatsApp number in any chat. Review each pair before you approve it:

- `!review` shows the next queued pair
- `!approve` adds it to the knowledge base
- `!reject` discards it

The queue ignores duplicate pending questions, so you won't review the same pair twice.

Use `!review 5` when a backlog builds up. You'll see the next five pairs numbered from 1 to 5. Run `!approve 1-5` or `!reject 1-5` on that batch. You can also select entries with a list like `1,3`.

There's no "approve everything" command. This prevents one wrong tap from adding a hundred unreviewed pairs to the knowledge base.

## Admin commands

Send these commands from the admin number in any chat:

| Command | What it does |
|---|---|
| `!help` | List all commands |
| `!pause` / `!resume` | Pause or resume replies globally |
| `!train q\|a` | Add a Q&A pair directly |
| `!forget q` | Remove a pair |
| `!correct old\|new` | Change the reply of an existing pair |
| `!blacklist n` / `!whitelist n` | Block or allow a number |
| `!group_allow [id]` / `!group_block [id]` | Manage which groups the bot answers in |
| `!learning on/off` | Turn learning on or off |
| `!export_kb` | Export the knowledge base |
| `!review N` / `!approve 1-3` / `!reject 1-3` | Review and act on a numbered batch of queued pairs |
| `!misses [N]` | List unanswered questions, most frequent first |
| `!sendmedia <jid> <path> [caption]` | Send a file to a chat. Reply to a customer's message with `!sendmedia <path> [caption]` to send it there |
| `!backup` | Create one complete backup containing all three state stores |
| `!stats` | Show counters since the last restart |
| `!quiet on/off` | Hide or show the per-message decision line in the terminal |
| `!digest` | Print today's digest now |
| `!dnd_set 22:00 08:00` | Set quiet hours |

## The dashboard

The optional local dashboard is wired to live bot data. It runs inside the bot process, binds to `127.0.0.1`, and makes no external runtime requests. Other devices on your network can't reach it.

- **Status** shows live counters, the digest, misses and contexts, plus owner handoffs.
- **Console** shows the five log files and filterable VirusTotal results.
- **Messages** shows DM and group history with THEM, BOT, and YOU labels. Media appears as text notes, not clickable files.
- **Review** supports single and batch approval or rejection using real queue IDs.
- **Admin** provides all 32 non-review command forms through the same behavior as the WhatsApp admin commands.

Chat updates, logs, link verdicts, and stats ticks arrive over Server-Sent Events (SSE). The browser gets a single-use, 15-second ticket for each stream; the main token never enters the stream URL.

Only the built login shell and its assets are public. Health and data routes are protected, along with mutations and SSE-ticket creation. They require `Authorization: Bearer <DASHBOARD_TOKEN>`. You enter the token once per tab. It's kept in `sessionStorage`, not `localStorage` or page URLs, and is cleared on logout or a `401`. If the browser can't clear it, the page tells you to close the tab.

Reads use separate read-only database connections. Mutations go through the existing admin functions and write a `[DASHBOARD]` audit entry. There's no second implementation of the bot's business rules.

If you leave `DASHBOARD_TOKEN` empty or choose a busy port, the server won't start. It prints one clear error, and your bot continues running. Shutdown gives active requests a short grace period before closing remaining connections.

To use the dashboard:

1. Set `DASHBOARD_TOKEN` and `DASHBOARD_PORT` in `.env`.
2. Build the frontend:

   ```bash
   bun run build:dashboard
   ```

3. Run `bun run start` and open `http://127.0.0.1:7800`, or your configured port.

You'll need to rerun that build command after changing the frontend. Without a build, `/` returns `503 frontend_not_built`. To check the authenticated health route, set `DASHBOARD_TOKEN` in your terminal to the same value and run:

```bash
curl -H "Authorization: Bearer $DASHBOARD_TOKEN" http://127.0.0.1:7800/health
```

Browser file upload and clickable saved-media links are not included. The WhatsApp self-chat commands remain available as the full-control backup.

## Testing

Use Node.js 26 or newer for the isolated test runner. The bot itself still supports Node.js 20 or newer.

For normal backend, dashboard API, and frontend-logic verification, run:

```bash
bun run --no-env-file test
```

`npm test` works too. The default command does not run OS-specific or real-browser suites. The boot test starts the real `bot.js` with stubbed WhatsApp and checks a clean Ctrl+C shutdown.

Run native platform checks and real-browser checks separately:

```bash
bun run --no-env-file test:os
bun run --no-env-file test:browser
```

`test:os` checks the real Node platform/architecture and native SQLite binding, then runs the real sharp image, ONNX runtime, Transformers, ZIP, and BiDi dependency checks on that OS. `test:browser` builds the production frontend, then runs frontend and full-stack browser suites. To run those browser suites against an existing `src/dashboard/dist` without rebuilding, use `bun run --no-env-file test:browser:only`. `bun run --no-env-file test:all` combines the default, OS, and browser groups when you want them in one run.

Focused dashboard groups and the separate performance check remain available:

```bash
bun run --no-env-file test:dashboard
bun run --no-env-file test:dashboard:frontend
bun run --no-env-file test:dashboard:browser
bun run --no-env-file test:dashboard:fullstack
bun run --no-env-file test:dashboard:performance
```

The performance suite has 18 checks. It is separate because frame cadence depends on your browser and hardware.

Every full or focused test command uses a temporary workspace. Only public source and test inputs are copied there; `.env`, customer data, logs, media, WhatsApp sessions, and existing `node_modules` are not. Dependencies install separately from the frozen Bun lockfile. Node's file permissions deny reads and writes outside the workspace, including child Node processes. Tests use synthetic stores and loopback servers only. This protects normal project tests from accidental private-file access; it is not a security sandbox for hostile non-Node programs.

Run `bun run --no-env-file security:audit` for the dependency policy check. It runs Bun's full production and development dependency audit against a temporary copy of the public manifests, so your real `.env` is not loaded. Every critical advisory and every new or worse high advisory blocks. Reviewed existing findings remain visible in `security/audit-baseline.json`. After an intentional dependency change, review the new report and update that baseline only with `bun run --no-env-file security:audit:baseline`.

Do not run `bun audit fix` or `bun audit fix --latest` just to reach zero. Review every version change first; major upgrades are separate work. `extract-zip` has no patched upstream release at the time of writing, so its two high advisories remain visible rather than being hidden.

## GitHub CI

The workflows run on pushes to `main` and `worktree-for-experiments-and-testing`, pull requests targeting `main`, and manual dispatch. A pull request is still needed to put these checks on `main`.

| Check | What it covers |
|---|---|
| Detect affected areas | Selects backend, frontend, both, or neither. Missing or invalid comparison SHAs fail open to a full run. |
| Lint, format, and bug checks | ESLint for JS/JSX/GSAP, HTML validation, Stylelint, Prettier, workflow YAML/contracts, and seven final-gate scenarios. |
| Build, Check, Test / Backend | All isolated default suites, including real native image, ONNX, ZIP, and security-policy checks. |
| Build, Check, Test / Native | Real SQLite, sharp image, ONNX graph, Transformers, ZIP, and BiDi checks on Linux, Windows, and macOS, each on x64 and arm64. |
| Build Frontend and Frontend pass | Production Vite build, frontend browser tests, and full-stack browser tests. |
| Security checks | Dependency review on pull requests, the audit baseline gate, and CodeQL security-and-quality analysis. |
| All required checks pass | The single required gate. It rejects failed jobs, invalid affected-area outputs, and incorrect skips. |

Local equivalents are `bun run --no-env-file quality`, `bun run --no-env-file test`, `bun run --no-env-file test:os`, `bun run --no-env-file test:browser`, and `bun run --no-env-file security:audit`. The performance suite remains manual because timing depends on hardware.

### Auto-fix pull requests

On a `main` push, the separate Auto-fix workflow applies ESLint and Prettier fixes, runs quality checks, then creates a separate fix branch and pull request. **It never pushes a fix directly to `main`.** It also dispatches CI on the fix branch. GitHub may ask a maintainer with write access to select **Approve workflows to run** for a pull request created by automation. Review the fix diff before merging.

### Required GitHub setup

1. Push the branch containing `.github/workflows/` and confirm the CI run is green in the Actions tab.
2. In **Settings → Actions → General**, allow the Auto-fix workflow to create pull requests. Its separate permissions are limited to Actions, contents, and pull requests; the CI workflow itself has read-only contents permission.
3. In **Settings → Rules → Rulesets**, protect `main`: require pull requests, require branches to be up to date, block force pushes, and require the status check named **All required checks pass**.
4. Enable CodeQL code-scanning merge protection and secret scanning with push protection where available. Review open dependency alerts instead of treating the accepted baseline as zero risk.

## Project layout

```
bot.js                entry point: client setup, boot order, graceful shutdown
src/
  config.js           every tunable number in one place
  handler.js          message pipeline: intake, media, links, search, decision, send
  knowledge.js        the base itself: rebuild, cache, search, learning gates
  llm.js              LM Studio calls, watchdog, system prompt
  security.js         URL extraction, VirusTotal, link ledger
  sendGuard.js        send pacing, hourly cap, identical-text suppression
  embeddings.js       all-MiniLM-L6-v2 wrapper
  humanNeeded.js      three-layer human-needed detection
  dashboard.js        the live local dashboard server: auth, routes, and SSE
  dashboardData.js    bounded read-only queries and log/chat readers
  eventBus.js         in-process live-event bridge
  dashboard/web/      the live React dashboard and its bundled assets
  memory.js           chat memory, retention sweeps, flush timer
  admin.js            the self-chat command surface
  ...                 tracking, digest, notify, pause, reconnect, logging, db, text,
                      state, util, embedCache, handoff, mediaSend, misses
test/                 unit, integration, browser, durability, performance, and boot suites
```

## Roadmap

- **6.6.0** is being prepared with live dashboard screens for chat, link scans, logs, review, or admin controls.
- **Later versions** may cover the postponed Baileys migration, voice messages, text extraction from images, scheduled broadcasts, and group moderation.
- **Cloud LLMs, a plugin system, and multi-session support** aren't planned for now.

The full dashboard plan isn't included in this repository.

## Community

This personal project has one maintainer. Please read these documents before opening an issue or pull request:

- [Code of Conduct](CODE_OF_CONDUCT.md): Community expectations and enforcement
- [Security Policy](SECURITY.md): Private vulnerability reporting
- [Changelog](CHANGELOG.md): Changes by version

## Support

If you find a bug or need a feature, use [GitHub Issues](https://github.com/brainige/Brainige-Whatsapp-Bot/issues). Please don't use public issues for security reports. Follow the [Security Policy](SECURITY.md) instead.

## Troubleshooting

**`better-sqlite3` or `sharp` won't load after install.** Review the package's install script, then run `bun pm trust better-sqlite3` or `bun pm trust sharp` and `bun install`. Only trust packages you have reviewed.

**The embedding model won't load, but the bot still answers.** Repair `sharp` with `bun pm trust sharp`, run `bun install`, then restart. Without the model, semantic search falls back to word overlap. Your answers can get weaker without an obvious failure.

**You don't see a QR code.** Check that Chrome is installed and no other process is using the default session folder. Stop the bot, delete `.wwebjs_auth/`, and start again.

**The dashboard prints `DISABLED`.** Set `DASHBOARD_TOKEN` and `DASHBOARD_PORT` in `.env`. You can also leave them empty and run without the dashboard.

**`/` returns `503 frontend_not_built`.** Run `bun run build:dashboard`, then restart the bot so it can serve `src/dashboard/dist/index.html`.

**A customer gets no reply.** Check `logs/human_needed.txt` and `logs/errors.txt`. The human-needed path may have paused the reply deliberately.

## Notes and limits

- The bot depends on your knowledge base and a small local model. Small models sometimes give generic or wrong answers. Review the miss log regularly and add the answers your customers need.
- Customer replies keep the `QUICK REPLY : ` prefix. It distinguishes bot replies from owner replies and is deliberate.
- The `memory/`, `logs/`, `media/`, and `llm_context/` directories hold data. The bot creates them on first run, and Git ignores them.
- The bot sends through a WhatsApp Web session, which is against the consumer app's terms. Use a number you can afford to lose, and avoid high message volumes. The send guard reduces risk but doesn't remove it.
- If you enable the dashboard, generate a unique `DASHBOARD_TOKEN` with at least 32 random bytes. It protects your logs and admin actions from anyone who can reach the port.

## License

Apache 2.0. See [LICENSE](LICENSE).

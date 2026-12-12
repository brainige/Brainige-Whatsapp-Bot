# Brainige bot algorithm

This document explains the algorithm used by Brainige WhatsApp Bot v6.6.0. It follows the current `bot.js` file and the modules in `src/`.

## The main idea

The bot receives a WhatsApp event, records it, checks whether a reply is allowed, and then chooses one action. It can send a quick reply, send a knowledge-base answer, ask the local language model, stay silent, or mark the message for human attention.

The bot uses this order:

```text
Receive an event
-> Reject duplicates
-> Separate owner messages from incoming messages
-> Log the message and handle media
-> Apply blocks, link checks, group rules, pauses, and handoff
-> Detect intent, language, context, and human-needed signals
-> Search the knowledge base
-> Choose the reply path
-> Apply the send guard
-> Send or stay silent
-> Record the result and learn when the rules allow it
```

## Algorithm 1: Start the bot

1. **Load configuration.** `src/config.js` reads environment values through `dotenv`. It also sets paths, limits, reply thresholds, owner names, and storage rules.
2. **Prepare local folders.** The bot creates the data, log, media, model, backup, and LLM-context folders when they are missing.
3. **Load saved state.** The bot reads `settings.json`, `chat_memory.json`, `knowledge.json`, `typo.json`, and `HumanInterference.json`.
4. **Protect saved data.** Invalid JSON files are preserved as `.corrupt_<timestamp>` files. The bot tries to restore a valid backup and reports the recovery.
5. **Open the databases.** `src/db.js` opens `conversations.db`, `knowledge.db`, and `review.db`. It creates missing tables and turns on SQLite WAL mode.
6. **Check the knowledge cache.** The bot compares the SHA-256 hash and row-count fingerprint of `knowledge.db` with `knowledge.json`.
7. **Rebuild only when needed.** A matching fingerprint skips the rebuild. A stale fingerprint causes a verified replacement from `knowledge.json`, never a merge with old rows.
8. **Restore runtime tracking.** The bot loads recent processed message IDs and restores recent conversation memory.
9. **Clear old LLM context.** Text files under `llm_context/` are emptied on every restart.
10. **Start background jobs.** Timers handle memory flushes, cache cleanup, retention, notifications, the daily digest, and LM Studio recovery checks.
11. **Run retention checks.** The bot removes saved media older than 60 days and persistent chat-memory users inactive for more than 60 days. Chat logs and `conversations.db` remain intact.
12. **Load the embedding model.** After a three-second delay, the bot loads `all-MiniLM-L6-v2`. If loading fails, word-based search continues without semantic scores.
13. **Build the knowledge cache.** The bot loads knowledge rows into memory, prepares word vectors, builds a word index, and schedules missing embeddings.
14. **Check LM Studio.** The bot requests the local `/v1/models` route derived from `LLM_URL`. The result enables or disables the LLM fallback.
15. **Start the dashboard.** The local server starts only when a dashboard token and valid port are available. A dashboard failure does not stop the bot.
16. **Connect WhatsApp.** `bot.js` creates a `whatsapp-web.js` client with `LocalAuth` and headless Chrome.
17. **Show the QR code when needed.** A new or revoked session needs a phone scan. A saved session can connect without another scan.
18. **Finish startup.** On the `ready` event, the bot resolves its self-chat, reports the knowledge-entry count, sends pending notices, and fills missing embeddings.

## Algorithm 2: Handle a WhatsApp event

### Step 1: Accept the event

1. Ignore an event that has neither text nor media.
2. Read the serialized WhatsApp message ID.
3. Ignore the event when that ID is already in the processed set.
4. Store a new ID in memory and append it to `processed_ids.jsonl`.
5. Check whether the event came from the owner or from someone else.

Processed IDs survive restarts. The bot keeps IDs for up to 48 hours and caps the active set at 5,000 IDs.

### Step 2: Handle an owner event

When `message.fromMe` is true, the bot first checks whether the text came from the bot itself.

1. Recognize bot text through a tracked message ID, a recently registered reply, or the `QUICK REPLY :` prefix.
2. Skip normal customer handling for bot-written events.
3. Run a command in the owner self-chat when the text starts with `!`.
4. Log a manual owner reply in the chat log, conversation database, and LLM-context file.
5. Start or extend a 30-minute handoff when the owner replies in a direct chat.
6. Keep group handoffs disabled so one owner reply does not mute a group.
7. Learn from a direct-chat owner reply when learning is enabled and the chat is not blocked:
   - A quoted customer question provides a clear question-and-answer pair.
   - Without a quote, the bot uses the latest stored customer question.
   - A strongly related pair can enter the knowledge base directly.
   - A weaker pair goes to the review queue.
8. Return without running the incoming-message algorithm.

### Step 3: Log an incoming message

1. Identify the chat as a direct message or a group.
2. Resolve and register a safe group-folder name when needed.
3. Add quoted-message context to the log when a group message quotes another message.
4. Write every incoming message to its chat or group log.
5. Save incoming media under these rules:
   - Read the reported size before downloading when WhatsApp provides it.
   - Reject media larger than 20 MB.
   - Check the downloaded size again before saving.
   - Allow only letters and digits in the saved file extension.
   - Keep at most 400 files in each chat media folder.
   - Record downloads, skips, quota events, and failures in the log.
6. Save a blocked direct message in `conversations.db`, count it, and return without replying or learning.

### Step 4: Route media and other non-text messages

1. Treat media, locations, contacts, voice messages, and other non-text types as human-needed events.
2. Apply the direct-chat name-trigger pause when its rule matches.
3. Save the event and update conversation memory.
4. Write the reason to `logs/human_needed.txt`.
5. Send a batched owner notice for a direct chat or an allowed group.
6. Return without an automatic customer reply.

### Step 5: Check text, groups, and links

1. Save the incoming text in `conversations.db` and append it to the LLM-context file.
2. Update message and contact counters.
3. Apply group engagement rules:
   - The group must be on the allowlist.
   - The group must not be on the blocklist.
   - The message must contain `utsab` or `avi`, or quote a bot message.
4. Scan links only for a direct message or an engaged group message.
5. Scan at most the first 4,000 characters and tell the owner when a longer message crosses that limit.
6. Handle more than three links as follows:
   - Do not scan them with VirusTotal.
   - Record each link as `not_checked`.
   - Mark the message as human-needed.
   - Return without a customer reply.
7. Check one to three links in parallel while spacing VirusTotal submissions:
   - A trusted hostname is recorded as safe without a VirusTotal call.
   - A cached verdict is reused for 24 hours.
   - A new untrusted link goes through the VirusTotal submission and analysis flow when a key exists.
   - A missing key or a full wait queue produces a `not_checked` record.
   - Repeated VirusTotal failures also produce `not_checked` and an immediate owner alert. The current policy allows the message to continue.
8. Stop the message when any checked link is unsafe:
   - Record the verdict in `memory/links.jsonl`.
   - Alert the owner without sending link-scan details to the customer.
   - Mark the message as human-needed.
9. Return after a safe pure-link message when fewer than three non-link characters remain.
10. Normalize the original text and return when it has no usable content.

### Step 6: Apply commands, memory, and reply blocks

1. Give an authorized admin command the first chance to handle the text.
2. Check the direct-chat name-trigger pause.
3. Detect intent, such as greeting, apology, anger, emotion, thanks, goodbye, help, question, short text, or general chat.
4. Mark a topic shift when the text contains a topic-change phrase.
5. Update short-term conversation memory and persistent user history.
6. Store a suitable direct-chat question for a later owner reply.
7. Queue a group-member quote as a possible learning pair when it quotes the bot and passes the source rules.
8. Stop the automatic reply when any of these controls is active:
   - Owner handoff
   - Name-triggered chat pause
   - Existing chat pause
   - Global pause
   - Do-not-disturb hours
9. Keep logging and allowed learning active while a reply control blocks sending.

## Algorithm 3: Choose an answer

### Step 1: Search the knowledge base

1. Correct known query-time typos and canonicalize the input.
2. Build a word-frequency vector and request the input embedding.
3. Read up to four recent context messages.
4. Compare the input with knowledge entries:
   - Word-vector cosine similarity measures weighted word similarity.
   - Jaccard similarity measures shared word sets.
   - A length factor reduces some mismatched-length scores.
   - Embedding cosine similarity measures meaning when the model is available.
5. Blend lexical and semantic scores into a hybrid score.
6. Add small recent-context bonuses and cap the score at 1.0.
7. Reduce the winning score when it beats the second result by less than 0.06.
8. Combine 70% of the adjusted knowledge score with 30% of the intent weight.

For up to 400 entries, the bot scans every entry. Above 400 entries, it uses a word index and runs full scoring on up to 200 word-matched candidates. It falls back to a full scan when no entry shares a meaningful word.

### Step 2: Check for a human-needed message

The bot uses three safeguards across two modules:

1. `src/humanNeeded.js` checks configured text patterns, emotional emoji, and currency symbols.
2. `src/humanNeeded.js` compares the message embedding with saved human-needed examples when semantic search is ready.
3. `src/llm.js` lets the local model return `[[NEEDS_HUMAN]]` for money, meetings, emergencies, strong emotion, private matters, or similar requests.

A human-needed decision writes to `logs/human_needed.txt` and does not send an automatic answer.

### Step 3: Apply the decision rules

The decision engine uses this order:

| Condition | Action |
|---|---|
| A human-needed check matches | Record the event and stay silent |
| The message contains only a link | Stay silent after the link workflow |
| The group is not engaged | Stay silent |
| An engaged group has a fused score of at least 0.75 and a stored reply | Send the knowledge-base reply |
| An engaged group stays below 0.75 | Stay silent |
| A very short direct message has no useful match or quick reply | Stay silent |
| A high-confidence direct-chat intent has a suitable quick reply | Send the quick reply |
| The direct-chat fused score is at least 0.60 | Send the knowledge-base reply |
| The fused score is at least 0.42 and context, help, or question intent supports it | Send the knowledge-base reply |
| LM Studio is available after a weaker knowledge match | Ask the local LLM |
| No rule can answer | Stay silent and record a question in the miss log |

A greeting with active context does not use the greeting quick reply. Angry or sad profiles also bypass the generic `chat` and `help` quick replies.

### Step 4: Prepare the selected reply

- **Quick replies:** Pick a canned line for the detected intent. Use the Bengali or Hindi pool when language detection selects one of those languages.
- **Knowledge replies:** Add an empathy prefix for a sad profile when needed, soften assertive wording for an angry profile, and vary some repeated phrases.
- **LLM replies:** Send recent role-labelled history and the system rules to LM Studio. Limit the request to 150 tokens and eight seconds, then cap the answer at three sentences.
- **LLM human flag:** Record the event and stay silent when the model returns `[[NEEDS_HUMAN]]`.
- **LLM unsure reply:** Send the configured unsure line, translate that line for Bengali or Hindi, record the miss, and never learn the unsure answer.
- **No LLM text:** Use an eligible medium-score knowledge reply when one is available. Otherwise, stay silent.

## Algorithm 4: Send the reply

1. Add the `QUICK REPLY : ` prefix to customer replies.
2. In dry-run mode, print and log the intended reply instead of sending it through WhatsApp. Run the selected post-send callback as part of the dry run.
3. Register the text so the later `message_create` event is recognized as bot-written.
4. Pass the reply through `src/sendGuard.js`.
5. Suppress the reply when the same text has already reached four sent or queued copies in that chat during the rolling hour.
6. Queue the reply when a send gap or hourly limit requires a wait.
7. Keep a random three-to-six-second minimum gap between customer sends.
8. Allow up to 25 customer sends in the rolling one-hour window.
9. Drop and report a queued reply older than 10 minutes.
10. Recheck blocks, handoff, chat pause, global pause, and do-not-disturb hours immediately before sending.
11. Cancel and report the reply when permission changed during the wait.
12. Send through `message.reply()` when the guard allows it.
13. During a live send, record the sent reply in the chat log, `conversations.db`, LLM context, digest counters, and knowledge-use counts.
14. Return any dropped or cancelled reply to the owner through the admin log and a batched notice.

Admin and self-chat messages bypass the customer send guard.

## Algorithm 5: Learn a question-and-answer pair

### Step 1: Apply quality gates

A possible pair must pass all applicable checks:

1. The question and answer must contain useful text.
2. The answer must not be a trivial filler.
3. The answer must not echo the question.
4. The answer must not contain detected profanity.
5. Both sides must contain enough meaningful content.
6. The question must not duplicate an existing or near-duplicate entry.
7. The answer must relate to the question through word overlap and, when available, semantic similarity.
8. An LLM pair must have a pre-LLM hybrid score below 0.30.
9. An answer that is itself a question cannot enter directly. An LLM answer with that shape is not queued.

### Step 2: Route the pair by source

| Source | Destination |
|---|---|
| `!train question|answer` from the admin | Direct commit after quality checks |
| Owner quoted reply in a direct chat | Direct commit after quality checks, or review when the answer is a question |
| Owner reply paired with a stored customer question | Direct commit only after strong relatedness; otherwise review |
| Group member quoting the bot | Always review |
| LLM answer after its send callback | Always review after quality and score checks |
| LLM unsure answer | Never learn |

In live mode, the send callback follows a real customer send. Dry-run mode also runs the callback.

### Step 3: Commit or review

1. Store pending pairs in `review.db` and suppress duplicate pending questions.
2. Let the owner inspect one pair with `!review` or a batch with `!review N`.
3. Show the full question and answer, plus link, payment, and long-number warnings.
4. On approval, insert the normalized question and trimmed reply into `knowledge.db` and `knowledge.json`.
5. Update the in-memory cache, word index, and embedding cache.
6. Remove the approved pair from the review queue.
7. On rejection, remove the pending pair without changing the knowledge base.

`memory/knowledge.json` remains the hand-editable source of truth. `knowledge.db` is its searchable rebuild cache.

## Algorithm 6: Run background work

- **Flush memory:** Save changed persistent memory, compact processed IDs when due, and flush the embedding cache every 30 seconds.
- **Clean context:** Remove expired short-term contexts, bot-text tracking, and old LLM activity records.
- **Wipe LLM context:** Clear an LLM-context file after 10 minutes without recorded activity and clear all files on restart.
- **Retry LM Studio:** Check every three minutes while the LLM is offline and restore the fallback when it returns.
- **Batch notices:** Combine low-priority owner notices by category every five minutes. Send safety-critical notices immediately.
- **Send the digest:** Send activity totals at about 21:00 IST, then reset the daily counters.
- **Apply retention:** Remove media and inactive persistent-memory users after 60 days while keeping conversation records.
- **Rotate errors:** Rotate `errors.txt` to `errors.old.txt` after the file grows beyond about 1 MB.

## Algorithm 7: Reconnect and shut down

### Reconnect

1. Ignore the expected disconnect produced by the bot's own client cleanup.
2. Allow only one reconnect chain at a time.
3. Wait 10, 20, or 40 seconds according to the retry number.
4. Destroy the old client with a 15-second timeout.
5. Rebuild the knowledge database only when `knowledge.json` changed.
6. Create a fresh WhatsApp client and bind all event handlers again.
7. After `initialize()` returns, treat missing `ready` for 90 seconds as a failed reconnect attempt.
8. Stop automatic retries and wait for a human when WhatsApp requests a new QR scan.
9. Reset the retry counter only after a real `ready` event.
10. Exit after three failed attempts or stop reconnecting after an authentication failure.

### Shutdown

1. Handle `Ctrl+C`, `SIGTERM`, or `SIGHUP` once.
2. Mark the client inactive so reconnect work stops.
3. Flush settings, persistent memory, processed IDs, pending notices, and the embedding cache.
4. Report queued customer replies that were never sent.
5. Destroy the WhatsApp client and its hidden browser.
6. Stop the dashboard before closing the databases.
7. Close all three SQLite databases.
8. Print the shutdown-complete message and exit.

A fatal startup error prints only the error message. The bot does not dump request configuration or API-key material.

## Folder and bot structure

The tree below covers the files and folders that have a bot, test, configuration, documentation, or runtime-data role. It does not expand Git metadata, installed dependencies, local review reports, or generated dashboard assets.

```text
Whatsapp Bot 5 (Hermes)/
│
├── bot.js                         # Startup, WhatsApp events, reconnect wiring, and shutdown
├── package.json                   # Version, dependencies, and npm scripts
├── package-lock.json              # Locked npm dependency tree
├── knowledge.example.json         # Three sample knowledge pairs
├── .env.example                   # Safe configuration placeholders
├── .env                           # Local secrets; never commit or copy into documents
├── .wwebjs_auth/                  # Saved WhatsApp session created by LocalAuth
├── .gitignore                     # Keeps secrets, runtime data, and build output out of Git
│
├── README.md                      # Setup, features, commands, testing, and limits
├── ALGORITHM.md                   # This algorithm and structure guide
├── WORKING.md                     # Bulleted explanation of how the bot works
├── CHANGELOG.md                   # Release history
├── CODE_OF_CONDUCT.md             # Community rules
├── DESIGN.md                      # Dashboard design direction
├── SECURITY.md                    # Private security-reporting policy
├── LICENSE                        # Apache 2.0 license
│
├── .github/
│   └── ISSUE_TEMPLATE/
│       ├── bug_report.md           # Bug-report form
│       └── feature_request.md      # Feature-request form
│
├── src/
│   ├── admin.js                   # Admin commands, review actions, stats, backup, and settings
│   ├── config.js                  # Environment values, constants, paths, JSON safety, and backups
│   ├── dashboard.js               # Loopback-only authenticated dashboard server
│   ├── db.js                      # SQLite tables, writes, review queue, and close operations
│   ├── digest.js                  # Daily counters and 21:00 IST digest
│   ├── embedCache.js              # Compact disk cache for text embeddings
│   ├── embeddings.js              # Loads all-MiniLM-L6-v2 and creates embeddings
│   ├── handler.js                 # Main event pipeline and reply decision engine
│   ├── handoff.js                 # Thirty-minute owner-handoff window
│   ├── humanNeeded.js             # Rule-based and semantic human-needed checks
│   ├── knowledge.js               # Knowledge rebuild, hybrid search, learning, and review routing
│   ├── llm.js                     # LM Studio requests, prompt rules, history, and watchdog
│   ├── logging.js                 # Chat, human-needed, miss, admin, and error logs
│   ├── mediaSend.js               # Admin media sending with a 20 MB limit
│   ├── memory.js                  # Context, profiles, persistent memory, retention, and LLM files
│   ├── misses.js                  # Groups and reports unanswered questions
│   ├── notify.js                  # Admin-channel checks and immediate or batched notices
│   ├── pause.js                   # Name pauses, global pause, and do-not-disturb hours
│   ├── reconnect.js               # Single-flight reconnect and retry controller
│   ├── security.js                # URL extraction, trusted hosts, VirusTotal, and link ledger
│   ├── sendGuard.js               # Send gaps, hourly cap, queue, and duplicate suppression
│   ├── state.js                   # Shared mutable runtime state
│   ├── text.js                    # Normalization, similarity, intents, questions, and languages
│   ├── tracking.js                # Processed IDs, pending questions, and bot-reply tracking
│   ├── util.js                    # Time, path, size, hash, sleep, and mode helpers
│   │
│   └── dashboard/
│       ├── dist/                  # Generated production frontend; not hand-edited
│       └── web/
│           ├── index.html          # Frontend HTML entry
│           ├── vite.config.mjs     # Vite build configuration
│           ├── public/
│           │   └── favicon.svg     # Local dashboard icon
│           └── src/
│               ├── App.jsx         # Demo route selection and app shell
│               ├── main.jsx        # React entry point
│               ├── components/
│               │   ├── AdminCommandRow.jsx
│               │   ├── AppShell.jsx
│               │   ├── ConversationList.jsx
│               │   ├── DemoConfirmDialog.jsx
│               │   ├── DemoDataState.jsx
│               │   ├── ErrorBoundary.jsx
│               │   ├── HeroActionLink.jsx
│               │   ├── Icons.jsx
│               │   ├── LogFileTabs.jsx
│               │   ├── MessageThread.jsx
│               │   ├── ReviewEntry.jsx
│               │   ├── RouteField.jsx
│               │   ├── SmoothScroll.jsx
│               │   └── routeRenderer.mjs
│               ├── data/
│               │   ├── adminData.mjs
│               │   ├── demoData.mjs
│               │   ├── demoLogic.mjs
│               │   └── reviewData.mjs
│               ├── pages/
│               │   ├── AdminPage.jsx
│               │   ├── ConsolePage.jsx
│               │   ├── MessagesPage.jsx
│               │   ├── PlaceholderPage.jsx
│               │   ├── ReviewPage.jsx
│               │   └── StatusPage.jsx
│               └── styles/
│                   ├── admin.css
│                   ├── app.css
│                   ├── base.css
│                   ├── console.css
│                   ├── demo.css
│                   ├── messages.css
│                   ├── review.css
│                   ├── shell.css
│                   ├── status.css
│                   └── tokens.css
│
├── test/
│   ├── boot_test.js               # Stubbed startup and clean shutdown
│   ├── smoke_test.js              # Module smoke checks
│   ├── dashboard_test.js          # Server authentication and lifecycle
│   ├── dashboard_frontend_test.mjs
│   ├── dashboard_frontend_browser_test.mjs
│   ├── dashboard_frontend_performance_test.mjs
│   ├── handler_test.js            # Message decision checks
│   ├── workflow_test.js           # End-to-end local workflow
│   ├── workflow_child.js          # Workflow child-process helper
│   ├── reliability_test.js        # Recovery and persistence checks
│   ├── core_test.js               # Core behavior checks
│   ├── scoring_test.js            # Search and scoring checks
│   ├── hardening_test.js          # Safety and security regressions
│   ├── sendguard_test.js          # Reply pacing and queue checks
│   ├── efficiency_test.js         # Cache and efficiency checks
│   ├── language_test.js           # English, Bengali, and Hindi checks
│   ├── media_test.js              # Media save and send checks
│   ├── handoff_test.js            # Owner-handoff checks
│   ├── reviewbatch_test.js        # Review batch selection checks
│   ├── misses_test.js             # Miss-log grouping and clearing checks
│   └── stubs/
│       ├── axios.js               # Offline HTTP stub
│       ├── qrcode-terminal.js     # Offline QR stub
│       ├── transformers.js        # Offline embedding stub
│       └── whatsapp-web.js        # Offline WhatsApp client stub
│
├── memory/                        # Private local state; ignored by Git
│   ├── knowledge.json             # Hand-editable source of truth
│   ├── knowledge.db               # Searchable knowledge rebuild cache
│   ├── conversations.db           # Permanent incoming and outgoing message records
│   ├── review.db                  # Pending question-and-answer pairs
│   ├── chat_memory.json           # Persistent per-user history and last-seen data
│   ├── settings.json              # Pauses, lists, learning, DND, and digest state
│   ├── HumanInterference.json     # Human-needed patterns and semantic examples
│   ├── typo.json                  # Query-time typo replacements
│   ├── links.jsonl                # One verdict record per processed link
│   ├── processed_ids.jsonl        # Recent message IDs used for deduplication
│   ├── embeddings_cache.json      # Reusable compact text embeddings
│   ├── models/                    # Downloaded local embedding-model cache
│   ├── *.bak                      # Rolling JSON backups
│   ├── *.db-wal                   # SQLite write-ahead logs
│   └── *.db-shm                   # SQLite shared-memory sidecars
│
├── logs/                          # Private local logs; ignored by Git
│   ├── chats/                     # One text log per direct chat
│   ├── groups/                    # One text log per group
│   ├── backups/                   # Startup, export, and manual backups
│   ├── admin.txt                  # Commands and owner notices
│   ├── errors.txt                 # Runtime errors; rotates to errors.old.txt
│   ├── human_needed.txt           # Messages that need the owner
│   └── misses.txt                 # Unanswered questions
│
├── media/                         # Private saved media; ignored by Git
│   ├── chats/                     # Direct-chat media folders
│   └── groups/                    # Group media folders
│
├── llm_context/                   # Private short-lived model transcripts
│   ├── chats/                     # Direct-chat LLM history
│   └── groups/                    # Group LLM history
│
├── node_modules/                  # Installed packages; not bot source
├── .git/                          # Local Git metadata
├── AGENTS.md                      # Local project rules and status; ignored by Git
├── IDEA.md                        # Local project note; ignored by Git
├── Bot Reviews/                   # Local audits, plans, and improvement history
└── whatsapp-bot-dashboard-frontend/
                                   # Separate local dashboard worktree; not started by root bot.js
```

## The main data flow

```text
knowledge.json
-> knowledge.db
-> in-memory knowledge cache and word index
-> hybrid search
-> decision engine
-> send guard
-> WhatsApp reply
-> chat log, conversations.db, LLM context, and counters

LLM answer in live mode
-> real customer send and send callback
-> quality gates
-> review.db
-> owner approval
-> knowledge.json and knowledge.db
```

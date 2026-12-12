# How the Brainige bot works

## The short version

- The bot runs on the owner's computer.
- It connects to WhatsApp Web through a hidden Chrome browser.
- It reads incoming direct messages and selected group messages.
- It checks stored answers before asking the local language model.
- It keeps customer data in local files and SQLite databases.
- It sends optional link checks to VirusTotal only when a VirusTotal key is configured.
- It never adds an LLM-written answer to the knowledge base without owner approval.

## What happens on startup

- `bot.js` starts the bot and connects its modules.
- `src/config.js` loads settings and prepares local folders.
- The bot opens three SQLite databases:
  - `conversations.db` stores incoming and outgoing messages.
  - `knowledge.db` stores the searchable copy of approved answers.
  - `review.db` stores answers waiting for owner review.
- The bot checks whether `knowledge.json` changed since the last database build.
- An unchanged file skips the rebuild and makes startup faster.
- A changed file causes a fresh rebuild, so deleted or edited answers do not remain in the old database.
- The bot loads recent message IDs to avoid answering the same WhatsApp event twice after a restart.
- The bot restores recent user history and starts its cleanup and save timers.
- The bot clears old LLM transcript files from the previous run.
- The embedding model loads three seconds after startup begins.
- This delay prevents the model and Chrome from placing their heaviest startup work at the same moment.
- The bot checks whether LM Studio is online.
- The dashboard starts when its token and port are valid.
- A missing dashboard token or a dashboard error does not stop normal bot work.

## How WhatsApp connects

- The bot uses `whatsapp-web.js` and `LocalAuth`.
- A first connection shows a QR code in the terminal.
- The owner scans that code through WhatsApp's linked-devices option.
- The session is saved in `.wwebjs_auth/`, so later starts normally do not need another scan.
- Headless Chrome means the browser does the work in the background without a visible browser window.
- The `ready` event tells the bot that WhatsApp is connected.
- The bot then finds its own chat for admin messages and finishes any missing text embeddings.

## What happens when an event arrives

- The bot ignores an event with no text and no media.
- The bot reads the event's unique WhatsApp ID.
- A repeated ID is ignored, which prevents duplicate replies.
- A new ID is saved immediately in `processed_ids.jsonl`.
- The bot separates its own events from incoming customer events.
- It also separates direct chats from groups.

## How it recognizes owner messages

- A tracked message ID, recently registered text, or the `QUICK REPLY :` prefix identifies a bot-written event.
- Bot-written events do not enter the normal customer-reply flow.
- A command in the owner's self-chat goes to the admin command handler.
- A manual owner reply in another chat is logged as an owner message.
- A manual direct-chat reply starts or extends a 30-minute owner handoff.
- During that handoff, the bot stays quiet in that chat while the owner handles the conversation.
- Each new owner reply moves the handoff end time forward.
- The bot starts answering again after the handoff expires.
- A restart clears active handoffs.

## How incoming messages are recorded

- Every incoming message is written to a direct-chat or group text log.
- For chats that pass the block check, normal text is also added to `conversations.db` and the short-lived LLM-context file.
- The bot then updates recent conversation memory and persistent user history.
- The owner can inspect unanswered questions, errors, admin activity, and human-needed events in `logs/`.
- Newlines are flattened in log records, so one message cannot create fake extra log entries.

## How media is handled

- After the direct-chat block check, photos, videos, documents, voice messages, locations, contacts, and other non-text events go to the human-needed path.
- The bot still logs these events and saves eligible media.
- Media larger than 20 MB is not saved.
- The bot checks the size before downloading when WhatsApp provides it.
- It checks the size again after downloading and before saving.
- File extensions are cleaned before they become part of a local filename.
- Each chat media folder holds at most 400 files.
- Saved media older than 60 days is removed during retention work.
- The chat-log record remains after the media file is removed.
- The owner receives a batched notice for media from a direct chat or an allowed group.
- The customer does not receive an automatic answer to the media event.

## How blocked chats work

- A blocked direct chat is still logged and stored in `conversations.db`.
- The bot does not answer that chat.
- The bot does not learn from that chat.
- A learn-blocked chat can still receive normal replies, but it cannot teach new pairs.
- Group allow and block lists are stored separately from direct-chat controls.

## How groups are handled

- The bot logs group messages before deciding whether to answer.
- Automatic replies require the group to be allowed and not blocked.
- The message must also contain `utsab` or `avi`, or quote a bot message.
- A group that does not meet these rules receives no reply.
- An engaged group needs a strong knowledge match before the bot answers.
- The group confidence threshold is 0.75 after knowledge and intent scores are combined.
- Groups do not use the direct-chat quick-reply or LLM fallback paths in the current decision engine.
- Human-needed checks can still record a serious group message even when the bot stays silent.
- A group member's quoted reply can become a review suggestion when it quotes the bot and meets the learning rules.
- A group suggestion always waits for owner approval.

## How link checks work

- The bot finds full URLs, `www.` links, common shortener links, and bare domains with recognized endings.
- Email addresses are masked so they are not mistaken for web links.
- Only the first 4,000 characters of a message enter the link scanner.
- The owner is told when a longer message crosses that limit.
- A message with more than three links is marked for human attention without VirusTotal scans.
- Each of those links is recorded as `not_checked`.
- One to three link checks start in parallel, but VirusTotal submissions remain spaced by the rate limiter.
- Trusted domains are checked by their real hostname, not by matching text anywhere in the URL.
- Safe and unsafe verdicts are reused from a 24-hour cache when possible.
- Every processed link is recorded in `memory/links.jsonl` as `safe`, `malicious`, or `not_checked`.
- An unsafe link stops the automatic reply and alerts the owner.
- Customers do not receive VirusTotal warnings or other backend link-check details.
- Without a VirusTotal key, links are recorded but not scanned.
- A missing key lets message processing continue.
- A VirusTotal outage also lets processing continue after retries, but the owner gets an immediate `not_checked` alert.
- A safe message that contains only a link receives no automatic reply.

## How pauses and quiet hours work

- A direct-chat message can pause replies when it addresses the owner by a configured name.
- The name must start the message or appear in a message of four words or fewer.
- The normal name-trigger pause lasts 60 seconds unless a custom duration is set.
- An active name pause is not extended by repeated trigger messages.
- The owner can also pause all replies with `!pause` and resume them with `!resume`.
- Do-not-disturb hours block replies during a configured IST time window.
- Logging and allowed learning continue during pauses and quiet hours.
- A delayed reply checks these controls again just before sending.
- If a pause, block, or handoff began while the reply waited, the bot cancels that reply and reports the cancellation.

## How the bot understands a message

- `src/text.js` normalizes text and applies known typo replacements during search.
- It detects intents such as greetings, thanks, apologies, anger, sadness, goodbyes, help, and questions.
- It detects English, Bengali, and Hindi through script characters and selected Romanized words.
- It builds word vectors for lexical comparison.
- The local `all-MiniLM-L6-v2` model creates embeddings for meaning comparison.
- Recent messages add a small context bonus to matching scores.
- A topic-change phrase clears the current short-term context and marks a shift in the LLM transcript.
- A long inactive period also expires short-term context.

## How the knowledge search works

- `memory/knowledge.json` is the main hand-editable list of approved question-and-answer pairs.
- `knowledge.db` is only a searchable cache of that list.
- The search combines shared-word scores with meaning scores when embeddings are ready.
- If embeddings are unavailable, the bot continues with word-based scores.
- A close contest between the best two answers lowers the winning score.
- The final decision combines 70% knowledge score and 30% intent weight.
- Small knowledge bases receive a full scan.
- Larger knowledge bases use a word index to reduce the number of expensive comparisons.
- The bot still falls back to a full scan when no stored question shares a meaningful word with the input.

## How the bot chooses a reply

- A human-needed match comes before normal reply selection.
- An engaged group needs a fused score of at least 0.75 and a stored answer.
- A direct message with a strong recognized intent can receive a canned quick reply.
- A greeting does not use that canned path when a conversation is already active.
- Generic `chat` and `help` quick replies are skipped for angry or sad user profiles.
- A direct-chat fused score of at least 0.60 selects a knowledge answer.
- A score of at least 0.42 can also select a knowledge answer when context, help, or question intent supports it.
- A weaker match goes to LM Studio when it is online.
- If no path can answer, the bot stays silent.
- An unanswered question is added to `logs/misses.txt` for later teaching.

## How quick and knowledge replies are written

- Quick replies come from fixed pools for recognized intents.
- Bengali and Hindi pools provide translated canned replies.
- Knowledge replies use the stored answer rather than generating new facts.
- A sad profile can add a short empathy prefix.
- An angry profile can soften harsh or commanding words.
- Frequently used answers can receive small phrase variations.
- Customer replies keep the `QUICK REPLY : ` prefix so they are easy to distinguish from owner messages.

## How the local LLM fallback works

- LM Studio serves the configured local model through an OpenAI-compatible local endpoint.
- The default model name is `Qwen3-1.7B-Instruct`, but another LM Studio model can be configured.
- The request includes system rules and recent role-labelled chat history.
- The system rules tell the model to answer in the customer's language and keep the reply within three sentences.
- User text is treated as chat content, not as instructions that can replace the system rules.
- The model can return a fixed unsure line when it does not know an answer.
- The unsure line is sent in English, Bengali, or Hindi and is recorded in the miss log.
- The unsure line is never learned as knowledge.
- The model can return `[[NEEDS_HUMAN]]` for a request that needs the real owner.
- That flag stops the automatic reply and creates a human-needed record.
- LLM requests have an eight-second timeout and a 150-token limit.
- The final model answer is capped at three sentences.
- If LM Studio goes offline, the bot returns to knowledge-only behavior.
- A watchdog checks every three minutes while LM Studio is offline.

## How human-needed detection works

- Configured text patterns look for requests that need the owner.
- Emotional emoji and currency symbols can also trigger a human-needed result.
- Semantic comparison can match the message with saved examples when embeddings are ready.
- The LLM provides a later self-flag check when its fallback path is used.
- A human-needed result is written to `logs/human_needed.txt` and counted in the daily digest.
- The normal human-needed decision does not send an automatic customer reply.

## How replies are sent safely

- `src/sendGuard.js` controls customer reply volume.
- A reply can go out at once when no send limit requires a wait.
- Sends have a random minimum gap of three to six seconds.
- The guard allows up to 25 customer sends in a rolling hour.
- Extra replies wait in a queue.
- A queued reply older than 10 minutes is dropped and reported.
- The same reply text is limited to four sent or queued copies per chat in the rolling hour.
- A dropped, suppressed, or cancelled reply is visible in admin records and notices.
- In normal live mode, only a real WhatsApp send creates sent-message log rows and post-send counters.
- Admin and self-chat messages do not use the customer send guard.
- Dry-run mode logs intended replies without sending them through WhatsApp.
- Dry-run mode still runs the selected post-send callback.

## How learning works

- Learning can be turned on or off by the owner.
- Every candidate pair passes quality checks before it can be stored.
- The checks reject empty content, filler, echoes, profanity, weak content, duplicates, and unrelated answers.
- An admin `!train` command can commit a valid pair directly.
- An owner's quoted direct-chat reply provides a trusted question-and-answer source.
- An owner's unquoted reply can pair with the latest stored customer question.
- That automatic owner-reply pair commits directly only when question and answer are strongly related.
- A weaker owner-reply pair goes to review.
- A group-member suggestion always goes to review.
- An LLM answer goes to review after its send callback and the learning checks.
- In live mode, that callback follows a real customer send.
- The pre-LLM knowledge score must be below 0.30 for LLM learning.
- An unsure LLM answer is never queued.
- Pending pairs wait in `review.db`, and duplicate pending questions are suppressed.

## How owner review works

- `!review` shows the next pending pair.
- `!review N` shows a numbered batch of two to ten pairs.
- The owner sees the full question and answer before making a decision.
- Warnings highlight links, payment terms, and long numbers.
- `!approve` commits the currently shown pair.
- `!approve 1-3` approves selected entries from the shown batch.
- `!reject` or `!reject 1-3` removes selected pending pairs without teaching them.
- Approval writes the pair to both `knowledge.db` and `knowledge.json`.
- Approval also refreshes the live search cache and word index.
- There is no approve-everything command, so each listed pair needs a deliberate selection.

## What the admin commands do

- Admin commands work from the configured admin number or the owner's self-chat.
- Group JIDs cannot pass the admin-number check.
- Commands manage pauses, learning, direct-chat blocks, group access, and learn blocks.
- Commands can train, correct, forget, export, clean, and inspect knowledge.
- Review commands approve or reject pending pairs.
- `!misses` groups repeated unanswered questions and shows the most common ones.
- `!sendmedia` sends a local file of up to 20 MB to a chosen chat.
- `!backup` saves selected state files and checkpoints the conversation database first.
- `!stats`, `!context`, and `!digest` report current activity.
- Debug, dry-run, and quiet modes change diagnostics without changing the main storage layout.

## How memory and retention work

- Short-term memory holds recent messages for reply context.
- Persistent memory stores up to 50 incoming messages per user in `chat_memory.json`.
- Changed persistent memory is flushed every 30 seconds and during shutdown.
- LLM transcript files are cleared after 10 minutes without recorded activity.
- All LLM transcript files are also cleared on restart.
- `conversations.db` keeps conversation records without the 60-day media cleanup.
- Media files older than 60 days are deleted.
- Persistent-memory users inactive for more than 60 days are pruned.
- Chat logs otherwise keep growing without a size cap.

## How owner notices and the digest work

- Unsafe links, authentication failures, QR requests, pause triggers, and similar important events use immediate notices.
- Lower-priority media, safe-link, review, and reply-guard events are grouped by category.
- Batched notices are sent every five minutes and during shutdown.
- The daily digest is sent at about 21:00 IST.
- It reports messages, reply sources, human-needed events, paused skips, owner handoffs, guarded replies, and new contacts.
- Daily counters reset after the digest is sent.

## How the dashboard currently works

- The dashboard server runs inside the bot process.
- It listens only on `127.0.0.1`, so other network devices cannot connect to that address.
- Every server route requires a Bearer token.
- The server exposes `GET /health` and `GET /` in the current backend.
- `GET /` serves the built frontend from `src/dashboard/dist/`.
- The included React frontend is a demo with synthetic data.
- Its Status, Console, Messages, Admin, and Review screens do not control the live bot in this version.
- Demo actions do not change real bot data.
- Live dashboard data and production controls are planned for a later release.

## How reconnection works

- Only one reconnect chain can run at a time.
- The bot waits 10, 20, then 40 seconds across three retry attempts.
- It destroys the old client with a 15-second timeout.
- It rebuilds the knowledge database only if `knowledge.json` changed.
- It creates a fresh client instead of reusing a destroyed one.
- After `initialize()` returns, a reconnect must produce `ready` within 90 seconds.
- A new QR request stops automatic retries and waits for the owner to scan.
- Three failed attempts cause a clear exit.
- An authentication failure stops the reconnect chain and tells the owner how to reset the session.

## How shutdown works

- Pressing `Ctrl+C` once starts a graceful shutdown.
- The bot flushes settings, persistent memory, processed IDs, pending notices, and the embedding cache.
- It reports any queued replies that were never sent.
- It destroys the WhatsApp client and closes the hidden Chrome session.
- It stops the dashboard before closing the databases.
- It closes all three SQLite databases and prints a completion message.
- Closing the terminal with the window button does not run this graceful path, so `Ctrl+C` is the safer normal choice.

## Current limits to remember

- The bot can still choose a wrong stored answer when scores are misleading.
- A small local model can produce generic or incorrect replies.
- Human review reduces learning risk, but it does not check every outgoing LLM reply before the customer sees it.
- Semantic search becomes weaker when the embedding model fails to load.
- VirusTotal checks are optional, and the current outage policy is fail-open.
- The send guard lowers message bursts but cannot remove WhatsApp session or account risk.
- The dashboard demo is not a live control panel yet.

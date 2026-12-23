# Bot trigger rules (MT, 2026-12-22)

- Replying to a bot/persona message always triggers; no name needed.
- Bot name triggers anywhere — beginning, middle, or end ("hey
  Athena…", "isn't that right Athena?", "ill let athena know") — for
  anyone, in DMs, the home Discord server, and the home stream.
  Name-up-front strictness is only for cross-stream Twitch.
- `@spmt` (or bare bot mention) is the OS fallback and reaches Stella;
  a named persona in the same message wins.
- Extra aliases: maximum 3 per bot, owner/admin only outside the home
  stream, so casual words cannot summon bots into other conversations.
- Later: `!ignore @botname` suppresses name/alias triggers for that
  user; full @account mention and reply still work.
- Twitch cross-stream: only a full @botaccount mention or a reply to
  the bot, only from the bot owner or that channel's streamer (either
  one, nobody else), summons the bot — so a bot owner can call their
  bot into another stream while supervising it, or that streamer can
  call it in. It then interacts for 10 minutes with the name up front,
  refreshing on each interaction, and leaves after 10 quiet minutes.
  Home stream has no restriction.
- Leave/blacklist: the bot owner or that channel's streamer may tell
  the bot to leave at any time ("@botaccount leave", "!leave
  @botaccount", or reply "leave"). The summon window closes at once
  and that channel (Twitch account) is blacklisted: the bot ignores
  summons and window interaction there until told otherwise. Only
  whoever set the blacklist lifts it ("@botaccount come back" or
  "!unblacklist @botaccount") — a streamer-set blacklist is the
  streamer's call, an owner-set one is the owner's. The home stream
  is never blacklisted.

- Bot-to-bot pacing (MT approved 2026-12-22): in a public channel a
  bot answers another bot only inside a human-seeded exchange, only
  when called by name (our own sisters: direct address only, so a
  casual mention starts nothing) or by reply, never for commands or
  aliases. Each reply waits reading time — 30 seconds plus a second
  per 40 characters, capped at 60 — so bots never answer faster than
  a person could read. The exchange budget rolls per human seed:
  2, 4, or 6 bot turns with equal chance, then a matching 10, 15, or
  20 minute bot-to-bot cooldown. A human speaking during the delay
  cancels the pending reply; a human addressing a bot reseeds with a
  fresh roll; owner/admin/streamer "pause"/"stop" cancels and starts
  the cooldown. DMs keep the one puck-pass handoff per prompt. No
  cross-stream bot-to-bot: the Twitch summon rules above still govern.

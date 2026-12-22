# Bot trigger rules (MT, 2026-12-22)

- Replying to a bot/persona message always triggers; no name needed.
- Bot name addressed at the start ("hey Athena…") triggers for anyone.
- `@spmt` (or bare bot mention) is the OS fallback and reaches Stella;
  a named persona in the same message wins.
- Extra aliases: maximum 3 per bot, owner/admin only outside the home
  stream, so casual words cannot summon bots into other conversations.
- Later: `!ignore @botname` suppresses name/alias triggers for that
  user; full @account mention and reply still work.
- Twitch cross-stream: only a full @botaccount mention or a reply to
  the bot, only from the bot owner or that channel's streamer, summons
  the bot. It then interacts normally for 10 minutes, refreshing on
  each interaction, and leaves after 10 quiet minutes. Home stream has
  no restriction.

# Gemini Chat Backend (WIP fork)

Fork of `qwen-chat-backend` @ `abaa1ce` (2026-11-26), created 2026-12-11.

The goal of this repo is to run the same mobile chat app against the **Google Gemini API**
instead of a local Ollama model, without changing the app, the database, or the
`/api/chat` SSE contract.

**Status: scaffold.** The `.js`/`.py`/`.sql` files here are verbatim copies of the source repo and
still talk to Ollama; only `package.json`, this file and `.env.example` were rebranded. Nothing has
been migrated yet. Read [HANDOFF.md](HANDOFF.md) first — it is
the full brief (architecture, the exact change list, verified Gemini facts, gotchas,
open decisions).

## Layout

| Program | Port | Job |
| --- | --- | --- |
| `server.js` | 3000 | Accounts, conversations, messages, photos (Express + PostgreSQL). Proxies chat and voice. |
| `ai-service.js` | 3001 | OpenAI-style `/v1` facade over Ollama. **This is the file the migration changes.** |
| `whisper_server.py` | 8001 | Optional voice transcription with faster-whisper. |

`server.js` never runs a model itself: it POSTs OpenAI-shaped JSON to `${AI_BASE_URL}/chat/completions`
and reads back SSE chunks. That seam is why switching providers is cheap.

## Run it (same as the source repo, for now)

```
npm install
createdb chat_app
psql -d chat_app -f schema.sql
psql -d chat_app -f api_keys.sql
copy .env.example .env      # fill in JWT_SECRET, PG*, AI_API_KEY
node ai-service.js          # terminal 1  (needs Ollama + the vision model)
node server.js              # terminal 2
python whisper_server.py    # terminal 3, optional
```

`.env` is git-ignored and must stay that way: it holds real credentials. The source repo's
`.env` was committed early on, so treat every secret it contained as leaked and rotate them
before this repo goes anywhere.

## What changes, in one line each

1. `ai-service.js`: `ollamaStream()` → a Gemini `/v1beta/openai/chat/completions` call, behind `AI_PROVIDER=ollama|gemini`.
2. `.env`: add `GEMINI_API_KEY`, `AI_MODEL`, `AI_PROVIDER`.
3. `server.js`: nothing structural — only the "don't call yourself Gemini" line moves into its system prompt.
4. `whisper_server.py`: untouched unless you decide to move voice to Gemini too.

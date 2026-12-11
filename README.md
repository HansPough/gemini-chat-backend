# Gemini Chat Backend (WIP fork)

Fork of `qwen-chat-backend` @ `abaa1ce` (2026-11-26), created 2026-12-11.

The goal of this repo is to run the same mobile chat app against the **Google Gemini API**
instead of a local Ollama model, without changing the app, the database, or the
`/api/chat` SSE contract.

**Status: phase 1 done.** `ai-service.js` now speaks to either provider behind `AI_PROVIDER`
(`ollama` default, `gemini` opt-in), and the whole path has been run end to end against Gemini.
Phase 2 (retry/backoff, quota-vs-busy messaging, `content_filter`, token accounting) is still open —
see [HANDOFF.md](HANDOFF.md) for the full brief and the remaining gotchas.

## Layout

| Program | Port | Job |
| --- | --- | --- |
| `server.js` | 3000 | Accounts, conversations, messages, photos (Express + PostgreSQL). Proxies chat and voice. |
| `ai-service.js` | 3001 | OpenAI-style `/v1` facade over Ollama **or** Gemini. The only program that knows the model. |
| `whisper_server.py` | 8001 | Optional voice transcription with faster-whisper. |

`server.js` never runs a model itself: it POSTs OpenAI-shaped JSON to `${AI_BASE_URL}/chat/completions`
and reads back SSE chunks. That seam is why switching providers is cheap.

## Run it

```
npm install
createdb chat_app
psql -d chat_app -f schema.sql
psql -d chat_app -f api_keys.sql
copy .env.example .env      # fill in JWT_SECRET, PG*, AI_API_KEY, GEMINI_API_KEY

node ai-service.js          # terminal 1  (logs the live provider + model at startup)
node server.js              # terminal 2
python whisper_server.py    # terminal 3, optional
```

To start the Node chat and AI services together, use:

```powershell
npm run start:all
```

This launches `ai-service.js`, `server.js`, and Whisper when a Python 3.12
environment is available. The optional Whisper server is skipped with:

```powershell
npm run start:all:no-whisper
```

PostgreSQL must already be running. Ollama is not started by this command and
is only needed when `AI_PROVIDER=ollama`.

Ollama is no longer required when `AI_PROVIDER=gemini`; it stays as the offline fallback:

```
# .env
AI_PROVIDER=gemini
GEMINI_API_KEY=...
AI_MODEL=gemini-3.5-flash-lite
```

`GET http://localhost:3001/health` reports which provider is live and whether it is reachable:

```json
{ "status": "ok", "provider": "gemini", "gemini": "up", "model": "mashfyai" }
```

`.env` is git-ignored and must stay that way: it holds real credentials. The source repo's
`.env` was committed early on, so treat every secret it contained as leaked and rotate them
before this repo goes anywhere.

## What changed, in one line each

1. `ai-service.js`: added `geminiStream()` next to `ollamaStream()`, a shared `{text, finish, usage}`
   shape, a provider-aware `/health`, and a startup log naming the live provider and model.
2. `.env`: `AI_PROVIDER`, `GEMINI_API_KEY`, `GEMINI_BASE_URL`, `AI_MODEL`, `GEMINI_TIMEOUT_MS`,
   `GEMINI_MAX_TOKENS`, `AI_REASONING_EFFORT`.
3. `server.js`: untouched — the "don't call yourself Gemini" line is still injected by
   `ai-service.js`'s `BRAND_PROMPT`, so the app sees no difference.
4. `whisper_server.py`: untouched unless you decide to move voice to Gemini too.

Note: `gemini-2.5-flash` (the model HANDOFF.md recommends) is **no longer available to new users**
— the API answers 404 and points at `gemini-3.5-flash-lite`. That is the default here.

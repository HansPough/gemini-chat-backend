# Handoff — migrating this backend from Ollama/Qwen to the Google Gemini API

> **How to use this file:** open the new conversation with this repo open and paste either this
> whole file or just the line: *"Read HANDOFF.md and do phase 1."* It is written to be
> self-contained — the reader has no access to the chat that produced it.

- Source repo: `G:\Code\APP_DEVELOPMENT\qwen-chat-backend` @ `abaa1ce` (2026-11-26), working tree clean.
- This repo: `G:\Code\APP_DEVELOPMENT\gemini-chat-backend`, created 2026-12-11. All `.js`/`.py`/`.sql`
  files are verbatim copies of the source; `package.json`, `README.md` and `.env.example` were
  rebranded/extended here.
- Node v26.12.1 is installed. Postgres and Ollama are the source repo's assumptions.
- **Nothing has been migrated yet.** The copied code still runs against Ollama exactly as before,
  which is deliberate: there is a working baseline to diff against and fall back to.

---

## 1. The goal

Run the existing React Native chat app against **Google Gemini** instead of a local Ollama model,
**without touching the app, the database schema, or the `/api/chat` SSE contract**.

The app is out of scope. If a change would force an app release, the design is wrong.

## 2. Why this is small

`server.js` never talks to a model. It POSTs OpenAI-shaped JSON to `${AI_BASE_URL}/chat/completions`
and parses `data: {...}` SSE chunks (`server.js:805-868`). Google ships an OpenAI-compatible
endpoint on the *same path shape*, so the only real work is inside `ai-service.js`, which is one
462-line file whose Ollama-specific code is three functions.

## 3. Current architecture (as copied)

| File | Port | Job | Changes in this migration |
| --- | --- | --- | --- |
| `server.js` | 3000 | accounts, conversations, messages, photos, SSE chat proxy, Serper web search, `/api/transcribe` | ~1 line (system prompt) |
| `ai-service.js` | 3001 | OpenAI-style `/v1` facade over Ollama; the only process that knows the model | most of the work |
| `whisper_server.py` | 8001 | faster-whisper voice transcription, local CPU | none |
| `mailer.js` | — | SMTP one-time codes | none |
| `schema.sql`, `api_keys.sql` | — | Postgres schema (`users`, `conversations`, `messages`, `email_codes`, `api_keys`) | none |

Data flow for one message:

```
RN app --POST /api/chat (SSE)--> server.js --POST /v1/chat/completions (SSE)--> ai-service.js --NDJSON--> Ollama
                                  |  saves user msg + reply to Postgres
                                  |  optional: serper.dev web search injected into the prompt
```

The SSE contract `server.js` sends to the app, which must not change:

```
data: {"content":"token"}   repeated
data: {"done":true}         on success
data: {"error":"..."}       on failure
```

## 4. The seam — read these three places before editing anything

1. **`server.js:805-868` `aiStream()`** — builds the message array (photos as `image_url` data URLs)
   and parses the upstream SSE. `finish_reason === 'length'` is what produces the
   "[reply cut off]" note.
2. **`ai-service.js:115-170` `ollamaStream()`** — the only function that speaks Ollama. It POSTs to
   `${OLLAMA_URL}/api/chat`, reads NDJSON lines, and yields them.
3. **`ai-service.js:201-247` `generateReply()`** — consumes those objects, forwards text pieces to
   `onPiece()`, watches for loops, and reads `done_reason` / `prompt_eval_count` / `eval_count`.

Everything else in `ai-service.js` (auth, rate limiting, validation, the SSE re-emission at
`ai-service.js:353-395`) is provider-agnostic and should be left alone.

## 5. Chosen approach

**Provider switch inside `ai-service.js`** — keep it as the single process that talks to a model,
add `AI_PROVIDER=ollama|gemini`, and implement a `geminiStream()` next to `ollamaStream()`.

Rejected alternatives, for the record:

- *Point `AI_BASE_URL` straight at `https://generativelanguage.googleapis.com/v1beta/openai` and skip
  `ai-service.js`.* Works today with zero code, but loses the `AI_NAME` branding prompt, the loop
  detector, the `MAX_CONCURRENT` cap, the per-IP limiter and the real-model-name masking on
  `/v1/models`. Fine as a 10-minute experiment, not as the product.
- *Add an OpenAI/Gemini SDK dependency.* Not needed: Node 18+ has `fetch`, and the code already
  does streaming by hand.

### Why the Gemini side is actually simpler than Ollama

Ollama emits NDJSON that `ai-service.js` has to translate into OpenAI chunks. Gemini's compat layer
already speaks OpenAI SSE, so `geminiStream()` can mostly *re-emit* the upstream chunks — rewriting
`model` to `PUBLIC_MODEL_NAME` so the real provider name never reaches a client. Net new code is
roughly 60–80 lines: one fetch, one line splitter (reuse the buffer/decoder pattern already at
`ai-service.js:138-169`), and a mapping for usage/finish.

## 6. Change list

### Phase 1 — wire it up, no behaviour polish

1. **`ai-service.js` config block** (`:19-59`): add
   - `AI_PROVIDER` (`ollama` default, so nothing breaks if unset)
   - `GEMINI_API_KEY` and `GEMINI_BASE_URL` (default `https://generativelanguage.googleapis.com/v1beta/openai`)
   - `AI_MODEL` as the provider-neutral model id; keep `MODEL_NAME` as the Ollama alias so old
     `.env` files keep working
   - `GEMINI_TIMEOUT_MS` — the current 4-minute Ollama budget (`OLLAMA_TIMEOUT_MS`, `:50`) is
     generous; a cloud call that takes 4 minutes is a failure, not a slow success.
2. **`geminiStream(messages, signal, opts)`**: `fetch(`${GEMINI_BASE_URL}/chat/completions`)` with
   `Authorization: Bearer ${GEMINI_API_KEY}`, body `{ model: AI_MODEL, messages, stream: true,
   stream_options: { include_usage: true }, max_tokens, temperature }`. Yield parsed `data:` JSON
   objects; treat `[DONE]` as end of stream.
3. **Branch in `generateReply()`** (`:218`): `for await (const p of (AI_PROVIDER === 'gemini' ?
   geminiStream(...) : ollamaStream(...)))`. Normalise the two shapes there so the rest of the
   function (loop detection, `onPiece`, return value) is untouched.
4. **`/health`** (`:254-261`): report `provider` and, for Gemini, a 2s `GET /models` reachability
   check instead of the Ollama `/api/tags` probe.
5. **Startup log** (`:453-461`): print which provider and model are live. This is the first thing
   you will want when debugging at 2am.

### Phase 2 — behaviour fixes that only matter on a paid API

6. **Retry/backoff.** Gemini returns 429 (`RESOURCE_EXHAUSTED`) and 503 under load. Currently a
   single failure surfaces as "The model failed to respond." Add 1 retry with jitter on 429/503/5xx
   only — never on 400/401.
7. **Separate "we are busy" from "Google says you are out of quota".** `server.js:832-836` shows the
   caller the 429 text verbatim; make sure a quota exhaustion does not tell users "try again in a few
   seconds" when the fix is billing.
8. **`content_filter`.** A safety block can arrive as empty content with
   `finish_reason: "content_filter"`. `server.js:1103-1110` currently reacts to an empty reply by
   regenerating with minimal history — a silent second paid call. Detect the filter reason upstream
   and return a clear message instead.
9. **Log token usage per request** (`usage.prompt_tokens` / `completion_tokens`). It is the only way
   to see what the app costs.

### Phase 3 — optional

10. Voice: `whisper_server.py` stays as-is. Gemini accepts `input_audio` parts, but the app records
    m4a and the compat layer's `format` field is documented for wav — verify before touching anything.

## 7. Ollama → Gemini mapping

| Concern | Ollama (today) | Gemini compat |
| --- | --- | --- |
| Endpoint | `${OLLAMA_URL}/api/chat` | `${GEMINI_BASE_URL}/chat/completions` |
| Auth | none (local) | `Authorization: Bearer <GEMINI_API_KEY>` |
| Stream format | NDJSON | OpenAI SSE (`data: {...}`, `data: [DONE]`) |
| Text piece | `p.message.content` | `choices[0].delta.content` |
| End reason | `p.done_reason` | `choices[0].finish_reason` (`stop` / `length` / `content_filter`) |
| Usage | `p.prompt_eval_count` / `p.eval_count` | `usage.prompt_tokens` / `completion_tokens`, only present with `stream_options.include_usage` |
| Max reply length | `num_predict` | `max_tokens` (`max_completion_tokens` also accepted) |
| Context window | `num_ctx: 8192` | model-defined; **no equivalent setting** |
| Temperature | `temperature` | `temperature` (same range use; current clamp 0–1.5 at `ai-service.js:331` is fine) |
| Images | `images: [b64]` sibling field | `image_url` parts with `data:image/jpeg;base64,...` — **already exactly what `server.js` sends** |
| Errors | `{error: "..."}` line | OpenAI-shaped `{error:{message,type,code}}` + HTTP status |

## 8. Verified Gemini facts (checked 2026-12-11, not from memory)

- Base URL: `https://generativelanguage.googleapis.com/v1beta/openai/`
  ([docs](https://ai.google.dev/gemini-api/docs/openai)). The chat path is
  `/v1beta/openai/chat/completions`; I probed it unauthenticated and it answered
  `400 "Missing or invalid Authorization header."` — so the path is live and the key must go in the
  `Authorization` header, **not** a `?key=` query parameter (that returns 404).
- Image understanding via `image_url` with a `data:image/jpeg;base64,...` URL is documented and
  matches the shape `server.js:812` already produces.
- Streaming, `models.list`, and `stream_options.include_usage` are supported.
- `reasoning_effort` (`minimal`/`low`/`medium`/`high`/`xhigh`) maps to Gemini's thinking level.
  **`"none"` only works on 2.5 models; thinking cannot be disabled on Gemini 3 or 4.**
- Unknown parameters are **silently ignored** by the compatibility layer — do not assume a setting
  took effect because the request succeeded.
- Model ids in the docs' examples as of today include `gemini-4-hydrogen`, `gemini-3.8-flash`,
  `gemini-3-flash`, `gemini-2.5-flash`. Enumerate the real list for the actual key with
  `GET /v1beta/openai/models` before pinning one.

## 9. Gotchas

- **Thinking tokens eat `max_tokens`.** `ai-service.js` hard-caps replies at `num_predict = 1024`.
  On Gemini 3/4, reasoning tokens count against the same budget, so a 1024 cap can produce a stub or
  an empty visible reply. Either raise the cap for Gemini, or default to a 2.5 model with
  `reasoning_effort: "none"`, or `"low"` on 3/4.
- **The loop detector is tuned for a 7B model.** `tailRepeats()` and `looksLikeLoop()`
  (`ai-service.js:174-183`) were written because the small local model repeats itself. On Gemini they
  will mostly no-op, but `looksLikeLoop()`'s "few distinct words" heuristic can false-positive on a
  long list or a data table. Re-check before trusting a "repetition detected" error.
- **Branding is now load-bearing.** `BRAND_PROMPT` (`ai-service.js:37-40`) tells the model not to call
  itself Gemini. `server.js`'s own system prompt (`:998-1012`) does not contain that line. If you ever
  bypass `ai-service.js`, add it there.
- **`PUBLIC_MODEL_NAME` masking.** `/v1/models` and every chunk report the fictional name. Preserve
  that when re-emitting Gemini chunks, or API clients start seeing `gemini-4-hydrogen`.
- **Timeouts.** `server.js` waits 4.5 min (`:64`), `ai-service.js` aborts at 4 min (`:50`). Keep
  server > service, or the app gets a generic network error instead of your error message.
- **Two layers of rate limiting, different meanings.** `ai-service.js` enforces 120 req/min/IP and
  `MAX_CONCURRENT=6` (`:56-59`) as self-protection; Google's quota is per project and unrelated.
  A user hitting Google's quota must not look like "the AI is busy".
- **Cost starts now.** Web search + the empty-reply retry + any user retry is billable. Nothing in
  the current code counts tokens.

## 10. Open decisions (ask the human, do not guess)

1. **Model.** Recommendation: `gemini-2.5-flash` first — cheap, multimodal, and the only family where
   thinking can be switched off, which keeps latency close to what the app has today. Move to
   `gemini-3-flash` / `gemini-4-*` after measuring.
2. **Keep the Ollama path?** Recommendation: yes, behind `AI_PROVIDER`. It is the offline fallback
   and the diff baseline, and costs ~15 lines.
3. **Who owns the key / billing project**, and whether `GEMINI_API_KEY` lives only in `.env` on the
   server (recommended) or in a secret manager.
4. **Voice.** Keep local Whisper (free, private, already working) or move to Gemini audio. Default:
   keep Whisper.

## 11. Test plan

```bash
# Windows PowerShell: set an env var for one process with
#   $env:AI_PROVIDER='gemini'; node ai-service.js
# The lines below use POSIX inline syntax; both mean the same thing.

# 0. baseline still works (proves you did not break the Ollama path)
node ai-service.js   # with AI_PROVIDER unset
curl http://localhost:3001/health
curl -X POST http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer $AI_API_KEY" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"hello"}]}'

# 1. Gemini, non-streaming
AI_PROVIDER=gemini node ai-service.js
curl http://localhost:3001/health                       # expect provider: gemini
curl -X POST http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer $AI_API_KEY" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"who are you?"}]}'
# expect: the AI_NAME identity, not "Gemini"

# 2. streaming
curl -N -X POST http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer $AI_API_KEY" -H "Content-Type: application/json" \
  -d '{"stream":true,"messages":[{"role":"user","content":"count to 5"}]}'
# expect: data: {...delta...} lines then data: [DONE]

# 3. vision — the shape the app sends
curl -X POST http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer $AI_API_KEY" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":[{"type":"text","text":"what is this?"},
       {"type":"image_url","image_url":{"url":"data:image/jpeg;base64,<b64>"}}]}]}'

# 4. end to end through the backend (needs a JWT + a conversation id)
curl -N -X POST http://localhost:3000/api/chat \
  -H "Authorization: Bearer <jwt>" -H "Content-Type: application/json" \
  -d '{"conversationId":1,"message":"hello"}'
# expect: data:{"content":...} ... data:{"done":true}

# 5. failure paths
#    wrong GEMINI_API_KEY -> 401, generic message to the user, real reason in the console
#    empty reply        -> one retry, then {"error":"..."}
```

Definition of done: 1–5 pass, the reply in step 4 is the `AI_NAME` persona, the app's chat screen
needs no change, and killing `ai-service.js` still yields the app's normal error state.

## 12. House rules

- `.env` is git-ignored and must stay that way. The source repo committed it in early history, so
  **every secret in it should be treated as leaked** — rotate `JWT_SECRET`, `PGPASSWORD`,
  `SMTP_PASS`, `SERPER_API_KEY`, `AI_API_KEY`.
- Do not rewrite `server.js`'s routes, auth, or the SSE contract to make Gemini "cleaner".
- Do not add an SDK dependency for this. `fetch` is enough.
- Keep `AI_API_KEY` as the shared key between `server.js` and `ai-service.js`. It must be ≥24 chars
  or every `/v1` call is refused by design.
- `npm install` regenerates `node_modules`; `.venv/` is for Whisper only.

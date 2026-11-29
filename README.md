# Kural Angadi (குரல் அங்காடி)

Voice-first grocery billing for Indian counter-service stores.  
Customers have a hands-free spoken conversation with a friendly AI shop assistant in **English, Tamil, Malayalam, or Hindi** (including Tanglish/Manglish/Hinglish like *"rendu kilo arisi, 1 litre Gold Winner oil, sugar venam"*). The assistant builds an itemised bill using only the shop's product database, asks about unclear items one at a time, reads back the order when done, and confirms it by voice or tap. The shopkeeper sees confirmed orders live on a **New → Packing → Ready** board.

## Features

- **Hands-Free Voice Conversation (`/customer`)**:
  - **Start order / Stop** loop with visible **Listening**, **Thinking**, and **Speaking** states, **barge-in** (echo-cancelled mic VAD interrupts assistant speech if the customer speaks), and **1.5s pause-before-speak**.
  - **Phrase-by-phrase processing**: Browser Web Speech API sends each final phrase immediately via a sequential queue; Sarvam AI (`MediaRecorder`) sends audio after a ~1.2s pause.
  - **Sarvam AI + Browser Fallback**: Uses Sarvam STT (`saaras:v4`) and TTS (`bulbul:v3`) when `SARVAM_API_KEY` is set, or falls back automatically to browser `SpeechRecognition` and `speechSynthesis`.
  - **4-Language Selector**: `English` (`en-IN`), `தமிழ்` (`ta-IN`), `മലയാളം` (`ml-IN`), `हिन्दी` (`hi-IN`) with Google Fonts (`Noto Sans Tamil`, `Noto Sans Malayalam`) and Sarvam language auto-detection.
- **DB-Grounded AI Billing Agent**:
  - **Pydantic AI** + **RapidFuzz** over 50 Indian grocery products (`>=90` auto-add, `70–89` in-place yellow pending row + linked question, `<70` unknown flag).
  - **One-at-a-time clarification** with fast-path resolution (resolves option replies `>=80` without calling the LLM) and **6-turn conversation memory** (`"make that 3"`, `"remove the last one"`).
  - **Voice finishing**: *"that's all" / "pothum" / "mathi" / "bas"* triggers a Python-computed read-back; *"yes" / "aamaa" / "sari" / "haan"* confirms and saves the order with DB-verified prices.
  - Automatic **Groq** backup if Gemini fails or times out, plus a **10 req/min** rate limit on `/api/agent`.
- **Live Shopkeeper Board (`/shopkeeper`)**:
  - Three-column **New / Packing / Ready** board with live counts, `en-IN` currency formatting, slide-in highlight + chime on new orders via **SSE** (`GET /api/orders/stream`), and one-click status moves (`PATCH /api/orders/{id}`).
- **Zero-Key Startup**:
  - Starts cleanly with **no `.env` file** and **no API keys**; key-dependent endpoints (`/api/agent`, `/api/speech`, `/api/tts`) return HTTP `503` with `"key not set"`, while `/`, `/customer`, `/shopkeeper`, `/api/products`, and `/api/orders` work out of the box.

## Quick Start (Docker — No API Keys Needed)

```bash
git clone <repo-url>
cd voicefirst
docker compose up --build
```

Open **http://localhost:3000** in your browser.

## With API Keys (Optional)

```bash
cp .env.example .env
# Edit .env and add GEMINI_API_KEY, GROQ_API_KEY, and/or SARVAM_API_KEY
docker compose up -d --force-recreate
```

The `/api/health` badge shows active AI and speech modes (`ready` / `key not set`, `sarvam` / `browser`).

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `GEMINI_API_KEY` | _(empty)_ | Primary LLM key (Google Gemini) |
| `GROQ_API_KEY` | _(empty)_ | Backup LLM key (Groq) |
| `SARVAM_API_KEY` | _(empty)_ | Sarvam AI STT (`saaras:v4`) & TTS (`bulbul:v3`) |
| `LLM_PROVIDER` | `gemini` | Primary provider: `gemini` or `groq` |
| `LLM_MODEL` | `gemini-3.5-flash-lite` | Override primary Gemini model |
| `GROQ_MODEL` | `qwen/qwen3.8-27b` | Override Groq model |
| `PORT` | `3000` | Server port |

## Tech Stack

- **Backend**: Python 3.12, FastAPI, Uvicorn (single worker)
- **AI Agent**: Pydantic AI (tool calling, `UsageLimits`, 10s timeout, 10 req/min rate limit), Gemini Flash / Groq, RapidFuzz
- **Speech**: Sarvam AI (`saaras:v4` STT, `bulbul:v3` TTS) or Browser Web Speech API & `speechSynthesis`
- **Database**: SQLite via SQLModel (50 Indian grocery products auto-seeded on startup)
- **Live Updates**: Server-Sent Events (`sse-starlette`)
- **Frontend**: React 18, Vite, Tailwind CSS, `lucide-react`
- **Container**: Multi-stage `Dockerfile` (Node 20 build → Python 3.12 runtime)

# VoiceFirst

Voice-first grocery billing for Indian counter-service stores.  
Customers speak their order in English, Tamil, or Hindi (including Tanglish/Hinglish like *"rendu kilo arisi, 1 litre Gold Winner oil, sugar venam"*); an AI agent turns speech into an itemised bill using only the shop's product database. Customers review or tap-correct items and confirm with Cash or UPI, while the shopkeeper sees confirmed orders live and updates status (`New → Packing → Ready`).

## Features

- **Voice & Text Ordering (`/customer`)**:
  - Uses **Sarvam AI** (`saaras:v4`) when `SARVAM_API_KEY` is configured, or falls back automatically to the browser's **Web Speech API (`en-IN`)** + text input.
  - **Pydantic AI Billing Agent** with **RapidFuzz** product matching (`>=90` auto-add, `70–89` clarifying question chips, `<70` unknown flag) and server-side Python price/total enforcement.
  - Automatic **Groq** backup if Gemini fails or times out (when `GROQ_API_KEY` is set).
  - Tap `+` / `−` / remove corrections, **Cash / UPI** payment selection, and server-verified order confirmation (`POST /api/orders`).
- **Live Shopkeeper Dashboard (`/shopkeeper`)**:
  - Real-time order feed via **Server-Sent Events** (`GET /api/orders/stream` with `sse-starlette`).
  - New orders appear automatically without page refresh with a highlight badge, newest first.
  - One-tap status workflow: `New → Packing → Ready` (`PATCH /api/orders/{id}`).
- **Zero-Key Startup**:
  - Starts cleanly with no `.env` file and no API keys; key-dependent features display `"key not set"` instead of crashing, while `/api/products`, `/api/orders`, and `/shopkeeper` work out of the box.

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

The `/api/health` badge on the home page shows active AI and speech modes (`ready` / `key not set`, `sarvam` / `browser`).

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `GEMINI_API_KEY` | _(empty)_ | Primary LLM key (Google Gemini) |
| `GROQ_API_KEY` | _(empty)_ | Backup LLM key (Groq) |
| `SARVAM_API_KEY` | _(empty)_ | Sarvam AI speech-to-text (`saaras:v4`) |
| `LLM_PROVIDER` | `gemini` | Primary provider: `gemini` or `groq` |
| `LLM_MODEL` | `gemini-3.5-flash-lite` | Override primary model name |
| `GROQ_MODEL` | `qwen/qwen3.8-27b` | Override Groq model name |
| `PORT` | `3000` | Server port |

## Tech Stack

- **Backend**: Python 3.12, FastAPI, Uvicorn (single worker)
- **AI Agent**: Pydantic AI (tool calling + `UsageLimits` + 10 req/min rate limit), Gemini Flash / Groq, RapidFuzz
- **Speech-to-Text**: Sarvam AI (`saaras:v4`) or Browser Web Speech API (`en-IN`)
- **Database**: SQLite via SQLModel (50 Indian grocery products auto-seeded on startup)
- **Live Updates**: Server-Sent Events (`sse-starlette`)
- **Frontend**: React 18, Vite, Tailwind CSS
- **Container**: Multi-stage `Dockerfile` (Node 20 build → Python 3.12 runtime)

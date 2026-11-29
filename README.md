# VoiceFirst

Voice-first grocery billing for Indian counter-service stores.  
Customers speak their order; an AI agent turns it into an itemised bill.

## Quick start (Docker — no API keys needed)

```bash
git clone <repo-url>
cd voicefirst
docker compose up --build
```

Open **http://localhost:3000** in your browser.

## With API keys (optional)

```bash
cp .env.example .env
# edit .env and fill in GEMINI_API_KEY and/or SARVAM_API_KEY
docker compose up --build
```

The `/api/health` badge on the home page shows which features are active.

## Local dev (without Docker)

**Backend**
```bash
cd backend
python -m venv .venv
.venv\Scripts\activate        # Windows
# source .venv/bin/activate   # macOS/Linux
pip install -r requirements.txt
uvicorn main:app --reload --port 3000
```

**Frontend** (separate terminal)
```bash
cd frontend
npm install
npm run dev        # proxies /api → localhost:3000
```

## Env vars

| Variable | Default | Description |
|---|---|---|
| `GEMINI_API_KEY` | _(empty)_ | Gemini Flash LLM key |
| `GROQ_API_KEY` | _(empty)_ | Groq backup LLM key |
| `SARVAM_API_KEY` | _(empty)_ | Sarvam speech-to-text |
| `LLM_PROVIDER` | `gemini` | `gemini` or `groq` |
| `LLM_MODEL` | _(empty)_ | Override model name |
| `PORT` | `3000` | Server port |

## Tech stack

- **Backend**: Python 3.12, FastAPI, Uvicorn
- **Agent**: Pydantic AI, Gemini Flash / Groq
- **Speech**: Sarvam AI (if key set) or browser Web Speech API
- **DB**: SQLite via SQLModel
- **Frontend**: React 18 + Vite + Tailwind CSS
- **Container**: Single multi-stage Docker image

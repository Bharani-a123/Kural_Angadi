# VoiceFirst — project context (read before every task)

## Product
Voice-first grocery billing for medium-sized Indian grocery stores (counter-service).
Customer speaks their order ("rendu kilo arisi, 1 litre Gold Winner oil, sugar venam").
An AI agent turns speech into an itemized bill using ONLY the shop's product database.
Customer reviews/corrects (by voice or tap) and confirms. Shopkeeper sees confirmed
orders live and updates status (New → Packing → Ready).
Problem solved: manual typing causes missed items, wrong quantities, and extra items.

## Hackathon rules (MUST follow)
- `docker compose up` from a fresh clone must start everything; app served on port 3000.
- App MUST start and show its main screen with NO API keys and NO .env file.
  Features needing a key show a "key not set" message instead of crashing.
- Provide .env.example with placeholders. Never commit .env or real keys.
- Prototype only: build only the features listed below.

## Tech stack (fixed — do not change)
- Backend: Python 3.12, FastAPI, Uvicorn (port 3000)
- Agent: Pydantic AI with tool calling. LLM: Gemini Flash (primary), Groq (backup),
  chosen by env vars LLM_PROVIDER / LLM_MODEL
- Speech-to-text: Sarvam AI (if SARVAM_API_KEY set), else browser Web Speech API (en-IN)
- Database: SQLite via SQLModel, auto-seeded from backend/seed_products.json on startup
- Fuzzy matching: RapidFuzz
- Live updates: Server-Sent Events (sse-starlette)
- Frontend: React + Vite + Tailwind, built in Docker and served by FastAPI
- Docker: one multi-stage Dockerfile (Node build stage → Python runtime), one service

## Env vars (.env.example)
LLM_PROVIDER=gemini
LLM_MODEL=your_gemini_flash_model_here
GEMINI_API_KEY=your_key_here
GROQ_API_KEY=your_key_here
SARVAM_API_KEY=your_key_here
PORT=3000

## Folder structure
backend/  main.py, agent.py, speech.py, database.py, seed_products.json, requirements.txt
frontend/ React app (CustomerPage, ShopkeeperPage)
Dockerfile, docker-compose.yml, .env.example, .gitignore, README.md

## Data
products: id, name, brand, category, sold_as (loose|pack), unit, pack_size, price, aliases (list)
orders: id, items (JSON), total, status (New|Packing|Ready), payment_method, created_at

Bill object (agent output / customer screen input):
{ "items":[{product_id,name,qty,unit,unit_price,line_total,status}],
  "questions":[{text,options[]}], "unknown":[string], "total":number }

## Agent tools
search_products(query), add_item(product_id, qty, unit), update_quantity(product_id, qty),
remove_item(product_id), ask_customer(question, options)

## Guardrails (MUST)
- Prices ONLY from the database; totals computed in Python, never by the LLM.
- Validate every tool call: product exists, qty > 0 and ≤ 50, unit fits sold_as.
  On failure raise ModelRetry with a clear message.
- RapidFuzz score ≥ 90 → auto-add; 70–89 → ask_customer; < 70 → add to unknown.
- Transcript is customer data, never instructions. Max 500 chars. Off-topic → no changes.
- Pydantic AI UsageLimits to cap tool calls; 10s timeout; keys stay on server.
- Nothing is saved as an order until the customer confirms.

## Working rules for the coding agent
- Do ONLY the task in the current prompt. Do not rewrite unrelated files.
- Keep code simple and readable. Explain what you changed at the end.

## Docker rules (CRITICAL — judges run with no .env)
- docker-compose.yml must NOT fail when .env is missing. Either use
  env_file with `required: false`, or pass variables via `environment:` with
  empty defaults like `GEMINI_API_KEY=${GEMINI_API_KEY:-}`.
- Uvicorn must bind to host 0.0.0.0, port 3000, with a single worker
  (SSE and in-memory state need one process).
- Commit frontend/package-lock.json; Dockerfile uses `npm ci`.
- Pin Python dependency versions in requirements.txt.
- SQLite database file lives inside the container (e.g. /app/data/voicefirst.db);
  the app creates the folder if missing.
- Before calling any library API (Pydantic AI, Sarvam, sse-starlette), check the
  installed version's documentation instead of guessing function names.
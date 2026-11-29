import os
from pathlib import Path
from typing import List

from fastapi import FastAPI, Depends, File, UploadFile
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel
from sqlmodel import Session, select

from backend.agent import Bill, MissingAPIKeyError, run_billing_agent
from backend.database import (
    Product,
    create_db_and_tables,
    seed_products,
    get_session,
)
from backend.speech import (
    transcribe,
    sarvam_available,
    SarvamKeyMissing,
    SarvamTranscriptionError,
)

app = FastAPI(title="VoiceFirst")


class AgentRequest(BaseModel):
    transcript: str
    bill: Bill = Bill()

FRONTEND_DIST = Path(__file__).parent.parent / "frontend" / "dist"


@app.on_event("startup")
def on_startup():
    create_db_and_tables()
    seed_products()


# ── API routes ────────────────────────────────────────────────────────────────

@app.get("/api/health")
def health():
    has_ai = bool(
        os.environ.get("GEMINI_API_KEY", "").strip()
        or os.environ.get("GROQ_API_KEY", "").strip()
    )
    ai = "ready" if has_ai else "key not set"
    speech = "sarvam" if os.environ.get("SARVAM_API_KEY", "").strip() else "browser"
    return {"status": "ok", "ai": ai, "speech": speech}


@app.get("/api/products", response_model=List[dict])
def get_products(session: Session = Depends(get_session)):
    products = session.exec(select(Product)).all()
    return [
        {
            "id": p.id,
            "name": p.name,
            "brand": p.brand,
            "category": p.category,
            "sold_as": p.sold_as,
            "unit": p.unit,
            "pack_size": p.pack_size,
            "price": p.price,
            "aliases": p.aliases,
        }
        for p in products
    ]


@app.post("/api/agent", response_model=Bill)
async def post_agent(req: AgentRequest, session: Session = Depends(get_session)):
    try:
        return await run_billing_agent(req.transcript, req.bill, session)
    except MissingAPIKeyError:
        return JSONResponse(status_code=503, content={"error": "AI key not set"})
    except TimeoutError:
        return JSONResponse(status_code=504, content={"error": "AI agent timed out"})
    except Exception as exc:
        return JSONResponse(status_code=502, content={"error": f"AI provider error: {str(exc)[:180]}"})


@app.post("/api/speech")
async def post_speech(file: UploadFile = File(...)):
    """Transcribe audio via Sarvam AI STT."""
    if not sarvam_available():
        return JSONResponse(
            status_code=503,
            content={"error": "Sarvam API key not set"},
        )

    audio_bytes = await file.read()
    if len(audio_bytes) == 0:
        return JSONResponse(status_code=400, content={"error": "Empty audio file"})
    # Cap at 10 MB to avoid abuse
    if len(audio_bytes) > 10 * 1024 * 1024:
        return JSONResponse(status_code=400, content={"error": "Audio file too large (max 10 MB)"})

    try:
        transcript = await transcribe(audio_bytes, filename=file.filename or "audio.webm")
    except SarvamKeyMissing:
        return JSONResponse(status_code=503, content={"error": "Sarvam API key not set"})
    except SarvamTranscriptionError as exc:
        return JSONResponse(
            status_code=502,
            content={"error": f"Sarvam transcription failed: {exc.detail[:200]}"},
        )
    except Exception:
        return JSONResponse(
            status_code=502,
            content={"error": "Sarvam transcription failed unexpectedly"},
        )

    return {"transcript": transcript}


# ── Static frontend (only when dist exists — i.e. inside Docker) ──────────────

if FRONTEND_DIST.exists():
    app.mount(
        "/assets",
        StaticFiles(directory=FRONTEND_DIST / "assets"),
        name="assets",
    )

    @app.get("/{full_path:path}")
    def spa_fallback(full_path: str):
        return FileResponse(str(FRONTEND_DIST / "index.html"))


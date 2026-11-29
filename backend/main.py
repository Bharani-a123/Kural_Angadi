import asyncio
import json
import os
import time
from collections import defaultdict, deque
from pathlib import Path
from typing import Deque, Dict, List, Optional

from fastapi import FastAPI, Depends, File, Form, Request, UploadFile
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel
from sqlmodel import Session, select
from sse_starlette.sse import EventSourceResponse

from backend.agent import AgentResponse, Bill, MissingAPIKeyError, run_billing_agent
from backend.database import (
    Order,
    Product,
    create_db_and_tables,
    get_catalogue,
    seed_products,
    get_session,
)
from backend.orders import (
    OrderValidationError,
    VALID_ORDER_STATUSES,
    _order_subscribers,
    broadcast_order_event,
    save_verified_order,
    serialize_order,
)
from backend.speech import (
    synthesize_speech,
    transcribe_with_language,
    sarvam_available,
    SarvamKeyMissing,
    SarvamTranscriptionError,
)

app = FastAPI(title="Kural Angadi")


class AgentRequest(BaseModel):
    transcript: str
    bill: Bill = Bill()
    recent_turns: list = []
    active_question_id: Optional[str] = None
    language: str = "en-IN"
    state: str = "ordering"
    payment_method: str = "cash"


class OrderItemInput(BaseModel):
    product_id: int
    qty: float
    unit: str = ""


class CreateOrderRequest(BaseModel):
    items: List[OrderItemInput]
    payment_method: str = "cash"


class UpdateOrderStatusRequest(BaseModel):
    status: str


class TTSRequest(BaseModel):
    text: str
    language: str = "en-IN"


# Sliding-window rate limiter for /api/agent: max 10 requests per 60s per client
AGENT_RATE_LIMIT = 10
AGENT_RATE_WINDOW_SECONDS = 60.0
_agent_rate_buckets: Dict[str, Deque[float]] = defaultdict(deque)


def _check_agent_rate_limit(client_ip: str) -> bool:
    """Return True if allowed, False if client exceeded 10 req/min."""
    now = time.monotonic()
    bucket = _agent_rate_buckets[client_ip]
    while bucket and (now - bucket[0]) >= AGENT_RATE_WINDOW_SECONDS:
        bucket.popleft()
    if len(bucket) >= AGENT_RATE_LIMIT:
        return False
    bucket.append(now)
    return True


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


@app.post("/api/agent", response_model=AgentResponse)
async def post_agent(req: AgentRequest, request: Request):
    client_ip = request.client.host if request.client else "unknown"
    if not _check_agent_rate_limit(client_ip):
        return JSONResponse(
            status_code=429,
            content={"error": "Rate limit exceeded (max 10 requests/minute). Please wait a moment."},
        )
    try:
        return await run_billing_agent(
            req.transcript,
            req.bill,
            catalogue=get_catalogue(),
            active_question_id=req.active_question_id,
            language=req.language,
            recent_turns=req.recent_turns,
            current_state=req.state,
            payment_method=req.payment_method,
        )
    except MissingAPIKeyError:
        return JSONResponse(status_code=503, content={"error": "AI key not set"})
    except Exception as exc:
        return JSONResponse(status_code=502, content={"error": f"AI provider error: {str(exc)[:180]}"})


@app.post("/api/speech")
async def post_speech(
    file: UploadFile = File(...),
    language: Optional[str] = Form(None),
):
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
        transcript, detected_lang = await transcribe_with_language(
            audio_bytes,
            filename=file.filename or "audio.webm",
            language_code=language,
        )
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

    return {"transcript": transcript, "text": transcript, "language": detected_lang}


@app.post("/api/tts")
async def post_tts(req: TTSRequest):
    """Synthesize speech via Sarvam AI TTS and return WAV audio."""
    if not sarvam_available():
        return JSONResponse(status_code=503, content={"error": "key not set"})

    if not req.text.strip():
        return JSONResponse(status_code=400, content={"error": "Text cannot be empty"})

    try:
        audio_bytes = await synthesize_speech(req.text, language=req.language)
    except SarvamKeyMissing:
        return JSONResponse(status_code=503, content={"error": "key not set"})
    except SarvamTranscriptionError as exc:
        return JSONResponse(
            status_code=502,
            content={"error": f"Sarvam TTS failed: {exc.detail[:200]}"},
        )
    except Exception:
        return JSONResponse(
            status_code=502,
            content={"error": "Sarvam TTS failed unexpectedly"},
        )

    return Response(content=audio_bytes, media_type="audio/wav")


# ── Orders & SSE ──────────────────────────────────────────────────────────────

@app.post("/api/orders")
def create_order(req: CreateOrderRequest, session: Session = Depends(get_session)):
    """Confirm and save an order after re-checking every price against the DB."""
    try:
        return save_verified_order(
            session,
            [i.model_dump() for i in req.items],
            req.payment_method,
        )
    except OrderValidationError as exc:
        return JSONResponse(status_code=400, content={"error": str(exc)})


@app.get("/api/orders")
def list_orders(session: Session = Depends(get_session)):
    """Return all confirmed orders, newest first."""
    orders = session.exec(select(Order).order_by(Order.id.desc())).all()
    return [serialize_order(o) for o in orders]


@app.patch("/api/orders/{order_id}")
def update_order_status(
    order_id: int,
    req: UpdateOrderStatusRequest,
    session: Session = Depends(get_session),
):
    """Update an order's status (New -> Packing -> Ready) and broadcast via SSE."""
    if req.status not in VALID_ORDER_STATUSES:
        return JSONResponse(
            status_code=400,
            content={"error": "Status must be 'New', 'Packing', or 'Ready'"},
        )

    order = session.get(Order, order_id)
    if order is None:
        return JSONResponse(status_code=404, content={"error": "Order not found"})

    order.status = req.status
    session.add(order)
    session.commit()
    session.refresh(order)

    order_data = serialize_order(order)
    broadcast_order_event("order_updated", order_data)
    return order_data


@app.get("/api/orders/stream")
async def stream_orders(request: Request):
    """Server-Sent Events stream pushing new and updated orders."""
    queue: asyncio.Queue = asyncio.Queue()
    _order_subscribers.add(queue)

    async def event_generator():
        try:
            while True:
                if await request.is_disconnected():
                    break
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=1.0)
                    yield {
                        "event": event["type"],
                        "data": json.dumps(event["order"]),
                    }
                except asyncio.TimeoutError:
                    continue
        finally:
            _order_subscribers.discard(queue)

    return EventSourceResponse(event_generator(), ping=15)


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


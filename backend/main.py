import asyncio
import json
import os
import time
from collections import defaultdict, deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Deque, Dict, List, Set

from fastapi import FastAPI, Depends, File, Request, UploadFile
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel
from sqlmodel import Session, select
from sse_starlette.sse import EventSourceResponse

from backend.agent import Bill, MissingAPIKeyError, run_billing_agent
from backend.database import (
    Order,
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


class OrderItemInput(BaseModel):
    product_id: int
    qty: float
    unit: str = ""


class CreateOrderRequest(BaseModel):
    items: List[OrderItemInput]
    payment_method: str = "cash"


class UpdateOrderStatusRequest(BaseModel):
    status: str


VALID_ORDER_STATUSES = {"New", "Packing", "Ready"}
VALID_PAYMENT_METHODS = {"cash", "upi"}

# In-memory SSE subscriber queues (single Uvicorn worker per AGENTS.md)
_order_subscribers: Set[asyncio.Queue] = set()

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


def _serialize_order(order: Order) -> dict:
    return {
        "id": order.id,
        "items": order.items,
        "total": order.total,
        "status": order.status,
        "payment_method": order.payment_method,
        "created_at": order.created_at,
    }


def _broadcast_order_event(event_type: str, order_data: dict) -> None:
    payload = {"type": event_type, "order": order_data}
    for queue in list(_order_subscribers):
        queue.put_nowait(payload)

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
async def post_agent(
    req: AgentRequest,
    request: Request,
    session: Session = Depends(get_session),
):
    client_ip = request.client.host if request.client else "unknown"
    if not _check_agent_rate_limit(client_ip):
        return JSONResponse(
            status_code=429,
            content={"error": "Rate limit exceeded (max 10 requests/minute). Please wait a moment."},
        )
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


# ── Orders & SSE ──────────────────────────────────────────────────────────────

@app.post("/api/orders")
def create_order(req: CreateOrderRequest, session: Session = Depends(get_session)):
    """Confirm and save an order after re-checking every price against the DB."""
    if not req.items:
        return JSONResponse(status_code=400, content={"error": "Order must contain at least one item"})

    payment = req.payment_method.strip().lower()
    if payment not in VALID_PAYMENT_METHODS:
        return JSONResponse(status_code=400, content={"error": "Payment method must be 'cash' or 'upi'"})

    verified_items = []
    total = 0.0

    for item in req.items:
        product = session.get(Product, item.product_id)
        if product is None:
            return JSONResponse(
                status_code=400,
                content={"error": f"Product id {item.product_id} not found"},
            )
        if item.qty <= 0 or item.qty > 50:
            return JSONResponse(
                status_code=400,
                content={"error": f"Invalid quantity {item.qty} for {product.name}"},
            )

        unit_price = float(product.price)
        line_total = round(float(item.qty) * unit_price, 2)
        total = round(total + line_total, 2)
        display_name = f"{product.brand} {product.name}" if product.brand else product.name

        verified_items.append(
            {
                "product_id": product.id,
                "name": display_name,
                "qty": float(item.qty),
                "unit": item.unit or product.unit,
                "unit_price": unit_price,
                "line_total": line_total,
            }
        )

    order = Order(
        items_json=json.dumps(verified_items, ensure_ascii=False),
        total=total,
        status="New",
        payment_method=payment,
        created_at=datetime.now(timezone.utc).isoformat(),
    )
    session.add(order)
    session.commit()
    session.refresh(order)

    order_data = _serialize_order(order)
    _broadcast_order_event("order_created", order_data)
    return order_data


@app.get("/api/orders")
def list_orders(session: Session = Depends(get_session)):
    """Return all confirmed orders, newest first."""
    orders = session.exec(select(Order).order_by(Order.id.desc())).all()
    return [_serialize_order(o) for o in orders]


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

    order_data = _serialize_order(order)
    _broadcast_order_event("order_updated", order_data)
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


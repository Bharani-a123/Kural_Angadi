"""Shared order confirmation, DB price verification, and SSE broadcast."""

import asyncio
import json
from datetime import datetime, timezone
from typing import List, Set

from sqlmodel import Session

from backend.database import Order, Product

VALID_ORDER_STATUSES = {"New", "Packing", "Ready"}
VALID_PAYMENT_METHODS = {"cash", "upi"}

# In-memory SSE subscriber queues (single Uvicorn worker per AGENTS.md)
_order_subscribers: Set[asyncio.Queue] = set()


class OrderValidationError(Exception):
    """Raised when order items or payment method fail server-side validation."""


def serialize_order(order: Order) -> dict:
    return {
        "id": order.id,
        "items": order.items,
        "total": order.total,
        "status": order.status,
        "payment_method": order.payment_method,
        "created_at": order.created_at,
    }


def broadcast_order_event(event_type: str, order_data: dict) -> None:
    payload = {"type": event_type, "order": order_data}
    for queue in list(_order_subscribers):
        queue.put_nowait(payload)


def save_verified_order(
    session: Session,
    items: List[dict],
    payment_method: str = "cash",
) -> dict:
    """Re-check every price against DB, save Order, and broadcast SSE event."""
    if not items:
        raise OrderValidationError("Order must contain at least one item")

    payment = (payment_method or "cash").strip().lower()
    if payment not in VALID_PAYMENT_METHODS:
        raise OrderValidationError("Payment method must be 'cash' or 'upi'")

    verified_items = []
    total = 0.0

    for item in items:
        pid = item.get("product_id")
        qty = float(item.get("qty", 0))
        unit = str(item.get("unit", "") or "")

        product = session.get(Product, pid) if pid is not None else None
        if product is None:
            raise OrderValidationError(f"Product id {pid} not found")
        if qty <= 0 or qty > 50:
            raise OrderValidationError(f"Invalid quantity {qty} for {product.name}")

        unit_price = float(product.price)
        line_total = round(qty * unit_price, 2)
        total = round(total + line_total, 2)
        display_name = f"{product.brand} {product.name}" if product.brand else product.name

        verified_items.append(
            {
                "product_id": product.id,
                "name": display_name,
                "qty": qty,
                "unit": unit or product.unit,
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

    order_data = serialize_order(order)
    broadcast_order_event("order_created", order_data)
    return order_data

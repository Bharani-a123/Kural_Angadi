"""
Unit tests for VoiceFirst billing agent tool validation & API key handling.
Runs completely offline without any LLM API key.
"""
import os
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from pydantic_ai import ModelRetry
from sqlmodel import Session, SQLModel, create_engine

from backend.agent import (
    Bill,
    BillingDeps,
    add_item,
    ask_customer,
    remove_item,
    search_products,
    update_quantity,
)
from backend.database import Product
from backend.main import app


@pytest.fixture
def db_session():
    engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False})
    SQLModel.metadata.create_all(engine)
    with Session(engine) as session:
        session.add(
            Product(
                id=1,
                name="Ponni Rice",
                brand=None,
                category="rice",
                sold_as="loose",
                unit="kg",
                pack_size=None,
                price=52.0,
                aliases_json='["ponni", "ponni arisi", "arisi"]',
            )
        )
        session.add(
            Product(
                id=2,
                name="Sunflower Oil",
                brand="Gold Winner",
                category="oil",
                sold_as="pack",
                unit="litre",
                pack_size=1.0,
                price=155.0,
                aliases_json='["gold winner", "gold winner oil"]',
            )
        )
        session.commit()
        yield session


def _make_ctx(session: Session, bill: Bill | None = None):
    return SimpleNamespace(deps=BillingDeps(session=session, bill=bill or Bill()))


def test_search_products_rapidfuzz(db_session):
    ctx = _make_ctx(db_session)
    results = search_products(ctx, "ponni arisi")
    assert len(results) >= 1
    assert results[0]["product_id"] == 1
    assert results[0]["score"] >= 90
    assert results[0]["tier"] == "auto"


def test_add_item_bad_product_id(db_session):
    ctx = _make_ctx(db_session)
    with pytest.raises(ModelRetry, match="does not exist"):
        add_item(ctx, product_id=999, qty=1, unit="kg")


def test_add_item_qty_zero(db_session):
    ctx = _make_ctx(db_session)
    with pytest.raises(ModelRetry, match="invalid"):
        add_item(ctx, product_id=1, qty=0, unit="kg")


def test_add_item_qty_over_50(db_session):
    ctx = _make_ctx(db_session)
    with pytest.raises(ModelRetry, match="invalid"):
        add_item(ctx, product_id=1, qty=100, unit="kg")


def test_add_item_wrong_unit_loose(db_session):
    ctx = _make_ctx(db_session)
    with pytest.raises(ModelRetry, match="Invalid unit"):
        add_item(ctx, product_id=1, qty=2, unit="piece")


def test_add_item_wrong_unit_pack(db_session):
    ctx = _make_ctx(db_session)
    with pytest.raises(ModelRetry, match="Invalid unit"):
        add_item(ctx, product_id=2, qty=1, unit="kg")


def test_add_update_remove_computes_python_total(db_session):
    ctx = _make_ctx(db_session)
    add_item(ctx, product_id=1, qty=2, unit="kg")
    assert ctx.deps.bill.total == 104.0
    assert ctx.deps.bill.items[0].unit_price == 52.0

    update_quantity(ctx, product_id=1, qty=3)
    assert ctx.deps.bill.total == 156.0

    with pytest.raises(ModelRetry, match="invalid"):
        update_quantity(ctx, product_id=1, qty=0)

    with pytest.raises(ModelRetry, match="invalid"):
        update_quantity(ctx, product_id=1, qty=100)

    remove_item(ctx, product_id=1)
    assert ctx.deps.bill.items == []
    assert ctx.deps.bill.total == 0.0

    with pytest.raises(ModelRetry, match="not in the current bill"):
        remove_item(ctx, product_id=1)


def test_ask_customer(db_session):
    ctx = _make_ctx(db_session)
    ask_customer(ctx, "Which rice?", ["Ponni Rice", "Sona Masoori Rice"])
    assert len(ctx.deps.bill.questions) == 1
    assert ctx.deps.bill.questions[0].options == ["Ponni Rice", "Sona Masoori Rice"]


def test_post_agent_returns_503_when_no_key(monkeypatch, tmp_path):
    import backend.database as db
    import backend.main as main_mod

    main_mod._agent_rate_buckets.clear()
    monkeypatch.setattr(db, "DATA_DIR", tmp_path)
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "test.db")
    monkeypatch.setattr(db, "ENGINE", None)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    monkeypatch.setenv("LLM_PROVIDER", "gemini")

    with TestClient(app) as client:
        resp = client.post("/api/agent", json={"transcript": "2 kg ponni rice", "bill": {}})
    assert resp.status_code == 503
    assert resp.json() == {"error": "AI key not set"}


def test_post_agent_rate_limit_10_per_minute(monkeypatch, tmp_path):
    import backend.database as db
    import backend.main as main_mod

    main_mod._agent_rate_buckets.clear()
    monkeypatch.setattr(db, "DATA_DIR", tmp_path)
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "test.db")
    monkeypatch.setattr(db, "ENGINE", None)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GROQ_API_KEY", raising=False)

    with TestClient(app) as client:
        for _ in range(10):
            r = client.post("/api/agent", json={"transcript": "hi", "bill": {}})
            assert r.status_code == 503  # allowed through rate limiter, hits no-key check
        r11 = client.post("/api/agent", json={"transcript": "hi", "bill": {}})
    assert r11.status_code == 429
    assert "Rate limit exceeded" in r11.json()["error"]
    main_mod._agent_rate_buckets.clear()

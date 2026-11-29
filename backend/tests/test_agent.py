"""
Unit tests for VoiceFirst billing agent tool validation, concurrency & API key handling.
Runs completely offline without any LLM API key.
"""
import asyncio
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from pydantic_ai import ModelRetry
from sqlmodel import Session, SQLModel, create_engine, select

from backend.agent import (
    AddItemInput,
    AgentOutput,
    Bill,
    BillItem,
    BillingDeps,
    add_items,
    add_pending_item,
    answer_question,
    remove_item,
    search_products,
    update_quantity,
)
from backend.database import Product, product_to_dict
from backend.main import app


@pytest.fixture
def catalogue():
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
        rows = session.exec(select(Product)).all()
        return {p.id: product_to_dict(p) for p in rows}


def _make_ctx(catalogue: dict, bill: Bill | None = None):
    return SimpleNamespace(deps=BillingDeps(catalogue=catalogue, bill=bill or Bill()))


def _reset_test_db(monkeypatch, tmp_path):
    import backend.database as db
    import backend.main as main_mod

    main_mod._agent_rate_buckets.clear()
    monkeypatch.setattr(db, "DATA_DIR", tmp_path)
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "test.db")
    monkeypatch.setattr(db, "ENGINE", None)
    monkeypatch.setattr(db, "CATALOGUE_BY_ID", {})


def test_search_products_rapidfuzz(catalogue):
    ctx = _make_ctx(catalogue)
    results = search_products(ctx, "ponni arisi")
    assert len(results) >= 1
    assert results[0]["product_id"] == 1
    assert results[0]["score"] >= 90
    assert results[0]["tier"] == "auto"


def test_add_items_bad_product_id(catalogue):
    ctx = _make_ctx(catalogue)
    with pytest.raises(ModelRetry, match="does not exist"):
        add_items(ctx, [AddItemInput(product_id=999, qty=1, unit="kg")])


def test_add_items_qty_zero(catalogue):
    ctx = _make_ctx(catalogue)
    with pytest.raises(ModelRetry, match="invalid"):
        add_items(ctx, [AddItemInput(product_id=1, qty=0, unit="kg")])


def test_add_items_qty_over_50(catalogue):
    ctx = _make_ctx(catalogue)
    with pytest.raises(ModelRetry, match="invalid"):
        add_items(ctx, [AddItemInput(product_id=1, qty=100, unit="kg")])


def test_add_items_wrong_unit_loose(catalogue):
    ctx = _make_ctx(catalogue)
    with pytest.raises(ModelRetry, match="Invalid unit"):
        add_items(ctx, [AddItemInput(product_id=1, qty=2, unit="piece")])


def test_add_items_wrong_unit_pack(catalogue):
    ctx = _make_ctx(catalogue)
    with pytest.raises(ModelRetry, match="Invalid unit"):
        add_items(ctx, [AddItemInput(product_id=2, qty=1, unit="kg")])


def test_add_update_remove_computes_python_total(catalogue):
    ctx = _make_ctx(catalogue)
    add_items(
        ctx,
        [
            AddItemInput(product_id=1, qty=2, unit="kg"),
            AddItemInput(product_id=2, qty=1, unit="litre"),
        ],
    )
    assert ctx.deps.bill.total == 259.0
    assert ctx.deps.bill.items[0].unit_price == 52.0

    update_quantity(ctx, product_id=1, qty=3)
    assert ctx.deps.bill.total == 311.0

    with pytest.raises(ModelRetry, match="invalid"):
        update_quantity(ctx, product_id=1, qty=0)

    with pytest.raises(ModelRetry, match="invalid"):
        update_quantity(ctx, product_id=1, qty=100)

    rem_ok = remove_item(ctx, product_id=1)
    assert rem_ok["status"] == "ok"
    assert len(ctx.deps.bill.items) == 1
    assert ctx.deps.bill.total == 155.0

    rem_missing = remove_item(ctx, product_id=1)
    assert rem_missing["status"] == "not_in_bill"
    assert len(ctx.deps.bill.items) == 1
    assert ctx.deps.bill.total == 155.0


def test_post_agent_returns_503_when_no_key(monkeypatch, tmp_path):
    _reset_test_db(monkeypatch, tmp_path)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    monkeypatch.setenv("LLM_PROVIDER", "gemini")

    with TestClient(app) as client:
        resp = client.post("/api/agent", json={"transcript": "2 kg ponni rice", "bill": {}})
    assert resp.status_code == 503
    assert resp.json() == {"error": "AI key not set"}


def test_post_agent_rate_limit_10_per_minute(monkeypatch, tmp_path):
    import backend.main as main_mod

    _reset_test_db(monkeypatch, tmp_path)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GROQ_API_KEY", raising=False)

    with TestClient(app) as client:
        for _ in range(10):
            r = client.post("/api/agent", json={"transcript": "hi", "bill": {}})
            assert r.status_code == 503
        r11 = client.post("/api/agent", json={"transcript": "hi", "bill": {}})
    assert r11.status_code == 429
    assert "Rate limit exceeded" in r11.json()["error"]
    main_mod._agent_rate_buckets.clear()


def test_add_pending_item_and_answer_question_in_place(catalogue):
    ctx = _make_ctx(catalogue)
    add_items(ctx, [AddItemInput(product_id=2, qty=1, unit="litre")])
    res = add_pending_item(ctx, spoken_name="rice", qty=3, unit="kg", option_product_ids=[1])
    assert res["status"] == "pending"
    assert res["item_index"] == 1
    assert len(ctx.deps.bill.items) == 2
    assert ctx.deps.bill.items[1].status == "pending"
    assert ctx.deps.bill.items[1].qty == 3
    assert ctx.deps.bill.total == 155.0

    q_id = res["question_id"]
    ans = answer_question(ctx, question_id=q_id, product_id=1)
    assert ans["status"] == "ok"
    resolved = ctx.deps.bill.items[1]
    assert resolved.status == "ok"
    assert resolved.product_id == 1
    assert resolved.qty == 3.0
    assert resolved.line_total == 156.0
    assert ctx.deps.bill.total == 311.0
    assert ctx.deps.bill.questions == []


def test_fast_path_resolves_without_llm_key(monkeypatch, tmp_path):
    _reset_test_db(monkeypatch, tmp_path)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GROQ_API_KEY", raising=False)

    bill_payload = {
        "items": [
            {
                "product_id": None,
                "name": "rice",
                "spoken_name": "rice",
                "qty": 2.0,
                "unit": "kg",
                "unit_price": 0.0,
                "line_total": 0.0,
                "status": "pending",
                "question_id": "q_1",
            }
        ],
        "questions": [
            {
                "id": "q_1",
                "item_index": 0,
                "text": "Which rice?",
                "options": [{"product_id": 1, "name": "Ponni Rice"}],
            }
        ],
        "unknown": [],
        "total": 0.0,
    }

    with TestClient(app) as client:
        resp = client.post(
            "/api/agent",
            json={"transcript": "ponni", "bill": bill_payload, "active_question_id": "q_1"},
        )
    assert resp.status_code == 200
    data = resp.json()
    assert data["bill"]["items"][0]["status"] == "ok"
    assert data["bill"]["items"][0]["product_id"] == 1
    assert data["bill"]["items"][0]["qty"] == 2.0
    assert data["bill"]["total"] == 104.0
    assert data["bill"]["questions"] == []
    assert data["active_question_id"] is None


def test_reply_never_mentions_price_or_total():
    from backend.agent import _detect_language, _sanitize_reply

    bill = Bill(
        items=[
            BillItem(
                product_id=1,
                name="Ponni Rice",
                spoken_name="ponni",
                qty=2.0,
                unit="kg",
                unit_price=52.0,
                line_total=104.0,
                status="ok",
            )
        ],
        total=104.0,
    )
    sanitized = _sanitize_reply("Added Ponni Rice, total is ₹104.00.", bill)
    assert "104" not in sanitized
    assert "₹" not in sanitized
    assert "total" not in sanitized.lower()

    assert _detect_language("பொன்னி அரிசி") == "ta-IN"
    assert _detect_language("പഞ്ചസാര") == "ml-IN"
    assert _detect_language("दो किलो चावल") == "hi-IN"
    assert _detect_language("2 kg sugar") == "en-IN"


def test_multiple_pending_questions_spoken_order_and_reask(catalogue):
    from backend.agent import _order_questions_by_spoken_position, _sanitize_reply

    ctx = _make_ctx(catalogue)
    r1 = add_pending_item(ctx, spoken_name="rice", qty=2, unit="kg", option_product_ids=[1])
    r2 = add_pending_item(ctx, spoken_name="oil", qty=1, unit="litre", option_product_ids=[2])
    _order_questions_by_spoken_position(ctx.deps.bill)

    assert [q.id for q in ctx.deps.bill.questions] == [r1["question_id"], r2["question_id"]]

    reasked = _sanitize_reply("Added Sugar to your bill.", ctx.deps.bill)
    assert ctx.deps.bill.questions[0].text in reasked

    answer_question(ctx, question_id=r1["question_id"], product_id=1)
    assert len(ctx.deps.bill.questions) == 1
    assert ctx.deps.bill.questions[0].id == r2["question_id"]


def test_post_agent_accepts_recent_turns_on_fast_path(monkeypatch, tmp_path):
    _reset_test_db(monkeypatch, tmp_path)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GROQ_API_KEY", raising=False)

    bill_payload = {
        "items": [
            {
                "product_id": None,
                "name": "rice",
                "spoken_name": "rice",
                "qty": 2.0,
                "unit": "kg",
                "unit_price": 0.0,
                "line_total": 0.0,
                "status": "pending",
                "question_id": "q_1",
            }
        ],
        "questions": [
            {
                "id": "q_1",
                "item_index": 0,
                "text": "Which rice?",
                "options": [{"product_id": 1, "name": "Ponni Rice"}],
            }
        ],
        "unknown": [],
        "total": 0.0,
    }
    turns = [{"role": "customer", "text": f"turn {i}"} for i in range(8)]
    with TestClient(app) as client:
        resp = client.post(
            "/api/agent",
            json={
                "transcript": "ponni",
                "bill": bill_payload,
                "active_question_id": "q_1",
                "recent_turns": turns,
            },
        )
    assert resp.status_code == 200
    assert resp.json()["bill"]["items"][0]["status"] == "ok"


def _mock_agent_run(monkeypatch, handler):
    """Patch billing_agent.run and _build_models so tests run offline without API keys."""
    import backend.agent as agent_mod

    monkeypatch.setattr(agent_mod, "_build_models", lambda: [("mock", "mock-model")])

    async def fake_run(prompt, model=None, deps=None, usage_limits=None):
        output = handler(prompt, deps)
        return SimpleNamespace(output=output, usage=SimpleNamespace(tool_calls=0))

    monkeypatch.setattr(agent_mod.billing_agent, "run", fake_run)


def test_voice_finishing_flow_done_confirm_and_no(monkeypatch, tmp_path):
    _reset_test_db(monkeypatch, tmp_path)

    intents = iter(["done", "done", "confirm_no", "confirm_yes"])
    _mock_agent_run(
        monkeypatch,
        lambda prompt, deps: AgentOutput(intent=next(intents), language="ta-IN", reply=""),
    )

    bill_with_pending = {
        "items": [
            {
                "product_id": None,
                "name": "rice",
                "spoken_name": "rice",
                "qty": 2.0,
                "unit": "kg",
                "unit_price": 0.0,
                "line_total": 0.0,
                "status": "pending",
                "question_id": "q_1",
            }
        ],
        "questions": [
            {
                "id": "q_1",
                "item_index": 0,
                "text": "Which rice?",
                "options": [{"product_id": 1, "name": "Ponni Rice"}],
            }
        ],
        "unknown": [],
        "total": 0.0,
    }

    ok_bill = {
        "items": [
            {
                "product_id": 1,
                "name": "Ponni Rice",
                "spoken_name": "Ponni Rice",
                "qty": 2.0,
                "unit": "kg",
                "unit_price": 999.0,
                "line_total": 1998.0,
                "status": "ok",
                "question_id": None,
            }
        ],
        "questions": [],
        "unknown": [],
        "total": 1998.0,
    }

    with TestClient(app) as client:
        r_pend = client.post("/api/agent", json={"transcript": "pothum", "bill": bill_with_pending})
        assert r_pend.status_code == 200
        assert r_pend.json()["state"] == "clarifying"
        assert r_pend.json()["active_question_id"] == "q_1"

        r_conf = client.post("/api/agent", json={"transcript": "pothum", "bill": ok_bill})
        assert r_conf.status_code == 200
        d_conf = r_conf.json()
        assert d_conf["state"] == "confirming"
        assert "2 kg Ponni Rice" in d_conf["reply"]
        assert "104.00" in d_conf["reply"]

        r_no = client.post("/api/agent", json={"transcript": "no", "bill": ok_bill, "state": "confirming"})
        assert r_no.status_code == 200
        assert r_no.json()["state"] == "ordering"

        r_yes = client.post(
            "/api/agent",
            json={"transcript": "aamaa", "bill": ok_bill, "state": "confirming", "payment_method": "upi"},
        )
        assert r_yes.status_code == 200
        d_yes = r_yes.json()
        assert d_yes["state"] == "done"
        assert d_yes["order_id"] == 1
        assert "#1" in d_yes["reply"]

        orders = client.get("/api/orders").json()
        assert len(orders) == 1
        assert orders[0]["total"] == 104.0
        assert orders[0]["payment_method"] == "upi"


def test_post_tts_returns_503_when_no_key(monkeypatch, tmp_path):
    _reset_test_db(monkeypatch, tmp_path)
    monkeypatch.delenv("SARVAM_API_KEY", raising=False)

    with TestClient(app) as client:
        resp = client.post("/api/tts", json={"text": "Hello", "language": "en-IN"})
    assert resp.status_code == 503
    assert resp.json() == {"error": "key not set"}


def test_concurrent_tool_calls_against_catalogue_cache(catalogue):
    """Run 5 agent tool calls concurrently against the in-memory catalogue cache without DB errors."""
    async def run_all():
        ctx1 = _make_ctx(catalogue)
        ctx2 = _make_ctx(catalogue)
        ctx3 = _make_ctx(catalogue)
        ctx4 = _make_ctx(catalogue)
        ctx5 = _make_ctx(catalogue)

        results = await asyncio.gather(
            asyncio.to_thread(search_products, ctx1, "ponni arisi"),
            asyncio.to_thread(search_products, ctx2, "gold winner oil"),
            asyncio.to_thread(add_items, ctx3, [AddItemInput(product_id=1, qty=2, unit="kg")]),
            asyncio.to_thread(add_pending_item, ctx4, "rice", 1.5, "kg", [1]),
            asyncio.to_thread(add_items, ctx5, [AddItemInput(product_id=2, qty=1, unit="litre")]),
        )
        assert results[0][0]["product_id"] == 1
        assert results[1][0]["product_id"] == 2
        assert results[2]["total"] == 104.0
        assert results[3]["status"] == "pending"
        assert results[4]["total"] == 155.0

    asyncio.run(run_all())


def test_resolved_question_not_asked_again(monkeypatch, tmp_path):
    """Resolving a pending question removes it from bill.questions and advances active_question_id."""
    _reset_test_db(monkeypatch, tmp_path)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GROQ_API_KEY", raising=False)

    bill = {
        "items": [
            {
                "product_id": None,
                "name": "rice",
                "spoken_name": "rice",
                "qty": 2.0,
                "unit": "kg",
                "unit_price": 0.0,
                "line_total": 0.0,
                "status": "pending",
                "question_id": "q_1",
            },
            {
                "product_id": None,
                "name": "dal",
                "spoken_name": "dal",
                "qty": 1.0,
                "unit": "kg",
                "unit_price": 0.0,
                "line_total": 0.0,
                "status": "pending",
                "question_id": "q_2",
            },
        ],
        "questions": [
            {
                "id": "q_1",
                "item_index": 0,
                "text": "Which rice would you like?",
                "options": [
                    {"product_id": 1, "name": "Ponni Rice"},
                    {"product_id": 6, "name": "Idli Rice"},
                ],
            },
            {
                "id": "q_2",
                "item_index": 1,
                "text": "Which dal would you like?",
                "options": [
                    {"product_id": 3, "name": "Toor Dal"},
                ],
            },
        ],
        "total": 0.0,
        "done_requested": False,
    }

    with TestClient(app) as client:
        resp = client.post(
            "/api/agent",
            json={
                "transcript": "ponni",
                "bill": bill,
                "active_question_id": "q_1",
                "language": "ta-IN",
            },
        )
    assert resp.status_code == 200
    data = resp.json()
    question_ids = [q["id"] for q in data["bill"]["questions"]]
    assert "q_1" not in question_ids
    assert question_ids == ["q_2"]
    assert data["active_question_id"] == "q_2"
    assert "Which rice" not in data["reply"]
    assert "Got it" not in data["reply"]


def test_done_intent_leads_to_readback_after_last_answer(monkeypatch, tmp_path):
    """Saying 'that's all' while pending questions exist remembers done_requested and confirms after last answer."""
    _reset_test_db(monkeypatch, tmp_path)
    _mock_agent_run(
        monkeypatch,
        lambda prompt, deps: AgentOutput(intent="done", language="ta-IN", reply=""),
    )

    bill = {
        "items": [
            {
                "product_id": None,
                "name": "rice",
                "spoken_name": "rice",
                "qty": 2.0,
                "unit": "kg",
                "unit_price": 0.0,
                "line_total": 0.0,
                "status": "pending",
                "question_id": "q_1",
            },
        ],
        "questions": [
            {
                "id": "q_1",
                "item_index": 0,
                "text": "எந்த அரிசி வேண்டும்?",
                "options": [
                    {"product_id": 1, "name": "Ponni Rice"},
                ],
            },
        ],
        "total": 0.0,
        "done_requested": False,
    }

    with TestClient(app) as client:
        r1 = client.post(
            "/api/agent",
            json={
                "transcript": "அவ்வளவுதான்",
                "bill": bill,
                "active_question_id": "q_1",
                "language": "ta-IN",
            },
        )
        assert r1.status_code == 200
        d1 = r1.json()
        assert d1["state"] == "clarifying"
        assert d1["bill"]["done_requested"] is True
        assert d1["active_question_id"] == "q_1"

        r2 = client.post(
            "/api/agent",
            json={
                "transcript": "ponni",
                "bill": d1["bill"],
                "active_question_id": "q_1",
                "language": "ta-IN",
                "state": d1["state"],
            },
        )
    assert r2.status_code == 200
    d2 = r2.json()
    assert d2["state"] == "confirming"
    assert d2["active_question_id"] is None
    assert d2["bill"]["questions"] == []
    assert d2["bill"]["total"] == 104.0
    assert "104.00" in d2["reply"]


def test_removing_nonexistent_item_does_not_claim_success(catalogue):
    """Removing an item not in the bill returns not_in_bill and never claims removal succeeded."""
    from backend.agent import _compute_bill_diff, _verify_reply_against_diff

    old_bill = Bill(
        items=[
            BillItem(
                product_id=1,
                name="Ponni Rice",
                qty=2.0,
                unit="kg",
                unit_price=52.0,
                line_total=104.0,
                status="ok",
            )
        ],
        total=104.0,
    )
    ctx = _make_ctx(catalogue, bill=old_bill.model_copy(deep=True))
    res = remove_item(ctx, product_id=2)
    assert res["status"] == "not_in_bill"
    assert ctx.deps.not_found_in_bill == ["Gold Winner Sunflower Oil"]
    assert len(ctx.deps.bill.items) == 1
    assert ctx.deps.bill.items[0].product_id == 1

    diff = _compute_bill_diff(old_bill, ctx.deps.bill)
    reply_ta = _verify_reply_against_diff(
        "நான் சர்க்கரையை நீக்கிவிட்டேன்.",
        diff,
        ctx.deps.bill,
        "ta-IN",
        ctx.deps.not_found_in_bill,
        "oil venam",
        intent="remove",
    )
    assert "Gold Winner Sunflower Oil" in reply_ta
    assert "இல்லை" in reply_ta
    assert "நீக்கிவிட்டேன்" not in reply_ta


def test_other_script_transcript_is_accepted_and_switches_language(monkeypatch, tmp_path):
    """A transcript in another script (e.g. Hindi during Tamil) is accepted, not rejected, and switches language."""
    _reset_test_db(monkeypatch, tmp_path)

    def handler(prompt, deps):
        _add_one_item_ctx = SimpleNamespace(deps=deps)
        add_items(_add_one_item_ctx, [AddItemInput(product_id=1, qty=2, unit="kg")])
        return AgentOutput(intent="add_or_order", language="hi-IN", reply="ठीक है")

    _mock_agent_run(monkeypatch, handler)

    bill = {
        "items": [],
        "questions": [],
        "total": 0.0,
        "done_requested": False,
    }

    with TestClient(app) as client:
        resp = client.post(
            "/api/agent",
            json={
                "transcript": "दो किलो पोन्नी चावल",
                "bill": bill,
                "language": "ta-IN",
            },
        )
    assert resp.status_code == 200
    data = resp.json()
    assert data["language"] == "hi-IN"
    assert len(data["bill"]["items"]) == 1
    assert data["bill"]["items"][0]["product_id"] == 1
    assert data["bill"]["total"] == 104.0
    assert "जोड़ दिया" in data["reply"]


def test_stale_question_from_history_stripped_from_llm_reply():
    """LLM replies that echo a resolved question from recent_turns must have the stale question stripped."""
    from backend.agent import Question, _sanitize_reply

    # Case 1: All pending questions resolved (bill.questions == [])
    bill_no_q = Bill(
        items=[
            BillItem(
                product_id=11,
                name="Jaggery",
                spoken_name="sarkkarai",
                qty=1.0,
                unit="kg",
                unit_price=60.0,
                line_total=60.0,
                status="ok",
            ),
            BillItem(
                product_id=20,
                name="Lifebuoy Soap",
                spoken_name="soap",
                qty=1.0,
                unit="piece",
                unit_price=35.0,
                line_total=35.0,
                status="ok",
            ),
        ],
        questions=[],
        total=95.0,
    )
    cleaned = _sanitize_reply(
        "I've added Lifebuoy Soap to your bill. Which sarkkarai would you like?",
        bill_no_q,
        language="en-IN",
    )
    assert "sarkkarai" not in cleaned.lower()
    assert "Lifebuoy Soap" in cleaned

    # Case 2: Another question q_2 is still pending -> replace stale question with q_2
    bill_with_q2 = Bill(
        items=bill_no_q.items,
        questions=[Question(id="q_2", item_index=1, text="Which soap would you like?")],
        total=95.0,
    )
    replaced = _sanitize_reply(
        "Got it, Jaggery added! Which sarkkarai would you like?",
        bill_with_q2,
        language="en-IN",
    )
    assert "sarkkarai" not in replaced.lower()
    assert "Which soap would you like?" in replaced


def test_no_false_confirmation_when_nothing_changed(monkeypatch, tmp_path):
    """Problem 1: When nothing changes in the bill, reply never claims an item was added."""
    _reset_test_db(monkeypatch, tmp_path)
    _mock_agent_run(
        monkeypatch,
        lambda prompt, deps: AgentOutput(
            intent="unclear",
            language="en-IN",
            reply="Got it, Ponni Rice added!",
        ),
    )

    bill = {
        "items": [
            {
                "product_id": 1,
                "name": "Ponni Rice",
                "spoken_name": "ponni",
                "qty": 2.0,
                "unit": "kg",
                "unit_price": 52.0,
                "line_total": 104.0,
                "status": "ok",
                "question_id": None,
            }
        ],
        "questions": [],
        "total": 104.0,
        "done_requested": False,
    }

    with TestClient(app) as client:
        resp = client.post(
            "/api/agent",
            json={"transcript": "hmm", "bill": bill, "language": "en-IN"},
        )
    assert resp.status_code == 200
    data = resp.json()
    assert "Ponni Rice" not in data["reply"]
    assert "added" not in data["reply"].lower()
    assert data["bill"]["total"] == 104.0


def test_intent_routing_remove_vs_add_and_confirm_yes_blocked_by_pending(monkeypatch, tmp_path):
    """Problem 2: LLM intent field drives routing; confirm_yes does not save if pending items exist."""
    _reset_test_db(monkeypatch, tmp_path)

    def handler(prompt, deps):
        if "don't want" in prompt:
            remove_item(SimpleNamespace(deps=deps), product_id=1)
            return AgentOutput(intent="remove", language="en-IN", reply="Removed")
        return AgentOutput(intent="confirm_yes", language="en-IN", reply="Confirmed")

    _mock_agent_run(monkeypatch, handler)

    bill_ok = {
        "items": [
            {
                "product_id": 1,
                "name": "Ponni Rice",
                "spoken_name": "ponni",
                "qty": 2.0,
                "unit": "kg",
                "unit_price": 52.0,
                "line_total": 104.0,
                "status": "ok",
                "question_id": None,
            }
        ],
        "questions": [],
        "total": 104.0,
        "done_requested": False,
    }

    with TestClient(app) as client:
        r_rem = client.post(
            "/api/agent",
            json={"transcript": "I don't want ponni rice", "bill": bill_ok, "language": "en-IN"},
        )
        assert r_rem.status_code == 200
        assert r_rem.json()["bill"]["items"] == []
        assert "Removed Ponni Rice" in r_rem.json()["reply"]

        bill_pending = {
            "items": [
                {
                    "product_id": None,
                    "name": "rice",
                    "spoken_name": "rice",
                    "qty": 2.0,
                    "unit": "kg",
                    "unit_price": 0.0,
                    "line_total": 0.0,
                    "status": "pending",
                    "question_id": "q_1",
                }
            ],
            "questions": [
                {
                    "id": "q_1",
                    "item_index": 0,
                    "text": "Which rice: Ponni Rice or Raw Rice?",
                    "options": [{"product_id": 1, "name": "Ponni Rice"}],
                }
            ],
            "total": 0.0,
            "done_requested": True,
        }
        r_yes = client.post(
            "/api/agent",
            json={
                "transcript": "yes",
                "bill": bill_pending,
                "state": "confirming",
                "language": "en-IN",
            },
        )
        assert r_yes.status_code == 200
        assert r_yes.json()["order_id"] is None
        assert r_yes.json()["state"] == "clarifying"


def test_repeating_context_does_not_duplicate_items(monkeypatch, tmp_path):
    """Problem 3: recent_turns are context-only; existing items are not duplicated."""
    _reset_test_db(monkeypatch, tmp_path)
    captured_prompts = []

    def handler(prompt, deps):
        captured_prompts.append(prompt)
        add_items(SimpleNamespace(deps=deps), [AddItemInput(product_id=6, qty=1, unit="kg")])
        return AgentOutput(intent="add_or_order", language="en-IN", reply="Added sugar")

    _mock_agent_run(monkeypatch, handler)

    bill = {
        "items": [
            {
                "product_id": 1,
                "name": "Ponni Rice",
                "spoken_name": "ponni",
                "qty": 2.0,
                "unit": "kg",
                "unit_price": 52.0,
                "line_total": 104.0,
                "status": "ok",
                "question_id": None,
            }
        ],
        "questions": [],
        "total": 104.0,
        "done_requested": False,
    }
    recent_turns = [
        {"role": "customer", "text": "2 kg ponni rice"},
        {"role": "assistant", "text": "Got it, Ponni Rice added!"},
    ]

    with TestClient(app) as client:
        resp = client.post(
            "/api/agent",
            json={
                "transcript": "1 kg sugar",
                "bill": bill,
                "recent_turns": recent_turns,
                "language": "en-IN",
            },
        )
    assert resp.status_code == 200
    items = resp.json()["bill"]["items"]
    assert len(items) == 2
    assert items[0]["qty"] == 2.0
    assert items[1]["product_id"] == 6
    assert "CONTEXT ONLY" in captured_prompts[0]
    assert "DO NOT re-add" in captured_prompts[0]


def test_remove_missing_item_does_not_remove_anything_else(monkeypatch, tmp_path):
    """Problem 4: Removing an item not in the bill leaves other items untouched and says not in bill."""
    _reset_test_db(monkeypatch, tmp_path)

    def handler(prompt, deps):
        res = remove_item(SimpleNamespace(deps=deps), product_id=2)
        assert res["status"] == "not_in_bill"
        return AgentOutput(intent="remove", language="en-IN", reply="Removed")

    _mock_agent_run(monkeypatch, handler)

    bill = {
        "items": [
            {
                "product_id": 1,
                "name": "Ponni Rice",
                "spoken_name": "ponni",
                "qty": 2.0,
                "unit": "kg",
                "unit_price": 52.0,
                "line_total": 104.0,
                "status": "ok",
                "question_id": None,
            }
        ],
        "questions": [],
        "total": 104.0,
        "done_requested": False,
    }

    with TestClient(app) as client:
        resp = client.post(
            "/api/agent",
            json={"transcript": "remove sunflower oil", "bill": bill, "language": "en-IN"},
        )
    assert resp.status_code == 200
    data = resp.json()
    assert len(data["bill"]["items"]) == 1
    assert data["bill"]["items"][0]["product_id"] == 1
    assert "couldn't find" in data["reply"].lower()


def test_generic_word_with_several_matches_becomes_pending_item():
    """Problem 6 & 8: Strips qty/unit, uses token_set_ratio, forces pending when multiple close matches."""
    from backend.agent import _strip_qty_and_units

    assert _strip_qty_and_units("2 kg rice") == "rice"
    assert _strip_qty_and_units("500g toor dal") == "toor dal"

    multi_rice_cat = {
        1: {
            "id": 1,
            "name": "Ponni Rice",
            "display_name": "Ponni Rice",
            "brand": None,
            "sold_as": "loose",
            "unit": "kg",
            "pack_size": None,
            "price": 52.0,
            "aliases": ["ponni", "ponni arisi"],
        },
        2: {
            "id": 2,
            "name": "Sona Masoori Rice",
            "display_name": "Sona Masoori Rice",
            "brand": None,
            "sold_as": "loose",
            "unit": "kg",
            "pack_size": None,
            "price": 60.0,
            "aliases": ["sona", "masoori"],
        },
        3: {
            "id": 3,
            "name": "Raw Rice",
            "display_name": "Raw Rice",
            "brand": None,
            "sold_as": "loose",
            "unit": "kg",
            "pack_size": None,
            "price": 45.0,
            "aliases": ["rice", "raw rice"],
        },
    }
    ctx = _make_ctx(multi_rice_cat)
    results = search_products(ctx, "2 kg rice")
    assert len(results) == 3
    assert all(r["tier"] == "ask" for r in results)

    # Problem 8: Question text uses spoken word without quantity, localized joiner, and display names
    ctx_ta = SimpleNamespace(deps=BillingDeps(catalogue=multi_rice_cat, bill=Bill(), language="ta-IN"))
    res = add_pending_item(ctx_ta, spoken_name="2 kg அரிசி", qty=2.0, unit="kg", option_product_ids=[1, 2])
    assert res["status"] == "pending"
    q_text = ctx_ta.deps.bill.questions[0].text
    assert "2" not in q_text
    assert "kg" not in q_text
    assert "அரிசி" in q_text
    assert "அல்லது" in q_text
    assert " or " not in q_text
    assert "Ponni Rice" in q_text
    assert "Sona Masoori Rice" in q_text


def test_model_defaults_and_retry_config(monkeypatch):
    """Problem 9: Default Gemini Flash model, 8s timeout, 15s total budget, temperature 0.1, minimal thinking."""
    import backend.agent as agent_mod

    assert agent_mod.PROVIDER_TIMEOUT_SECONDS == 8.0
    assert agent_mod.TOTAL_BUDGET_SECONDS == 15.0
    assert "lite" not in agent_mod.DEFAULT_GEMINI_MODEL.lower()

    monkeypatch.setenv("GEMINI_API_KEY", "test-gem-key")
    monkeypatch.setenv("GROQ_API_KEY", "test-groq-key")
    monkeypatch.delenv("LLM_MODEL", raising=False)
    monkeypatch.setenv("LLM_PROVIDER", "gemini")

    models = agent_mod._build_models()
    assert [name for name, _ in models] == ["gemini", "groq"]
    gem_model = models[0][1]
    assert gem_model.model_name == agent_mod.DEFAULT_GEMINI_MODEL
    assert gem_model.settings["temperature"] == 0.1
    assert gem_model.settings["max_tokens"] == 400
    assert gem_model.settings["thinking"] == "minimal"
    assert "timeout" not in gem_model.settings

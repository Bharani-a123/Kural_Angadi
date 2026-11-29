"""
Database models, engine setup, and seeding.
Tables are created and seed data is loaded automatically on startup if empty.
SQLite file: /app/data/voicefirst.db  (created by create_db_and_tables())
"""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import List, Optional

from sqlmodel import Field, Session, SQLModel, create_engine, select

# ── DB path ───────────────────────────────────────────────────────────────────
DATA_DIR = Path(os.environ.get("DATA_DIR", "/app/data"))
DB_PATH = DATA_DIR / "voicefirst.db"
ENGINE = None  # initialised in create_db_and_tables()
CATALOGUE_BY_ID: dict[int, dict] = {}


def get_engine():
    global ENGINE
    if ENGINE is None:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        ENGINE = create_engine(f"sqlite:///{DB_PATH}", connect_args={"check_same_thread": False})
    return ENGINE


def product_to_dict(p: Product) -> dict:
    """Convert a SQLModel Product row into a plain, thread-safe dict."""
    display_name = f"{p.brand} {p.name}" if p.brand else p.name
    return {
        "id": p.id,
        "name": p.name,
        "brand": p.brand,
        "category": p.category,
        "sold_as": p.sold_as,
        "unit": p.unit,
        "pack_size": p.pack_size,
        "price": float(p.price),
        "aliases": p.aliases,
        "display_name": display_name,
    }


def refresh_product_cache() -> dict[int, dict]:
    """Load all products from SQLite into the in-memory catalogue cache."""
    global CATALOGUE_BY_ID
    with Session(get_engine()) as session:
        rows = session.exec(select(Product)).all()
        CATALOGUE_BY_ID = {p.id: product_to_dict(p) for p in rows if p.id is not None}
    return CATALOGUE_BY_ID


def get_catalogue() -> dict[int, dict]:
    """Return the in-memory product catalogue, loading once if empty."""
    if not CATALOGUE_BY_ID:
        return refresh_product_cache()
    return CATALOGUE_BY_ID


# ── Models ────────────────────────────────────────────────────────────────────

class Product(SQLModel, table=True):
    """One SKU in the shop's catalogue."""
    id: Optional[int] = Field(default=None, primary_key=True)
    name: str                        # canonical English name, e.g. "Ponni Rice"
    brand: Optional[str] = None      # e.g. "India Gate", None for loose items
    category: str                    # e.g. "rice", "oil", "dal", "spice"
    sold_as: str                     # "loose" | "pack"
    unit: str                        # "kg" | "g" | "litre" | "ml" | "piece"
    pack_size: Optional[float] = None  # None for loose; 1.0 for 1-litre pack, etc.
    price: float                     # INR per unit (kg/litre) or per pack
    aliases_json: str = Field(default="[]")  # JSON-encoded list[str]

    @property
    def aliases(self) -> List[str]:
        return json.loads(self.aliases_json)


class Order(SQLModel, table=True):
    """A confirmed customer order."""
    id: Optional[int] = Field(default=None, primary_key=True)
    items_json: str = Field(default="[]")   # JSON: list of bill item dicts
    total: float = 0.0
    status: str = "New"                      # "New" | "Packing" | "Ready"
    payment_method: Optional[str] = None     # "cash" | "upi" | None
    created_at: str = ""                     # ISO-8601 timestamp string

    @property
    def items(self) -> list:
        return json.loads(self.items_json)


# ── Helpers ───────────────────────────────────────────────────────────────────

def get_session():
    """FastAPI dependency — yields a DB session."""
    with Session(get_engine()) as session:
        yield session


def create_db_and_tables():
    """Create all tables. Called once at app startup."""
    SQLModel.metadata.create_all(get_engine())


def seed_products():
    """
    Load seed_products.json and insert every product if the table is empty,
    or sync aliases for existing seed products without creating duplicates.
    """
    seed_file = Path(__file__).parent / "seed_products.json"
    if not seed_file.exists():
        return

    with Session(get_engine()) as session:
        existing_rows = session.exec(select(Product)).all()
        products = json.loads(seed_file.read_text(encoding="utf-8"))

        if not existing_rows:
            for p in products:
                aliases = p.pop("aliases", [])
                product = Product(**p, aliases_json=json.dumps(aliases, ensure_ascii=False))
                session.add(product)
            session.commit()
            print(f"[DB] Seeded {len(products)} products.")
            refresh_product_cache()
            return

        # Sync aliases on existing DB without creating duplicates
        by_key = {
            (r.name, r.brand, r.sold_as, r.pack_size): r
            for r in existing_rows
        }
        updated = 0
        for p in products:
            aliases = p.pop("aliases", [])
            key = (p["name"], p.get("brand"), p["sold_as"], p.get("pack_size"))
            row = by_key.get(key)
            new_aliases_json = json.dumps(aliases, ensure_ascii=False)
            if row is None:
                session.add(Product(**p, aliases_json=new_aliases_json))
                updated += 1
            elif row.aliases_json != new_aliases_json:
                row.aliases_json = new_aliases_json
                session.add(row)
                updated += 1

        if updated:
            session.commit()
            print(f"[DB] Synced aliases for {updated} products.")
    refresh_product_cache()

"""Brief storage: MySQL (TiDB Cloud / Aiven / MariaDB) via PyMySQL, or a local JSON fallback.

``MYSQL_URL`` selects MySQL, e.g.::

    mysql://user:pass@gateway01.us-east-1.prod.aws.tidbcloud.com:4000/laurence?ssl=true
    mysql://avnadmin:pass@mysql-xyz.aivencloud.com:12345/defaultdb?ssl-mode=REQUIRED

Without it, records live in ``backend/data/briefs/<slug>.json`` so local runs work immediately.

TLS: enabled by ``ssl=true`` / ``ssl-mode=...`` / ``sslaccept=strict`` or automatically for known
cloud hosts. Certificates are verified against system CAs (or ``MYSQL_SSL_CA``), except
``ssl-mode=REQUIRED`` without a CA, which encrypts without verification (MySQL client semantics).
"""

from __future__ import annotations

import json
import os
import re
import ssl
import threading
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import parse_qs, unquote, urlparse

HERE = Path(__file__).resolve().parent
LOCAL_DIR = Path(os.getenv("BRIEFS_DIR") or HERE / "data" / "briefs")

DDL = """
CREATE TABLE IF NOT EXISTS briefs (
  id               INT AUTO_INCREMENT PRIMARY KEY,
  slug             VARCHAR(120) NOT NULL UNIQUE,
  brand_name       VARCHAR(255) NOT NULL,
  domain           VARCHAR(255) NOT NULL,
  raw_signals      JSON NOT NULL,
  brief_data       JSON NOT NULL,
  collection_mode  VARCHAR(50)  NOT NULL DEFAULT 'local_full',
  created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
)
"""

CLOUD_TLS_HOSTS = ("tidbcloud.com", "aivencloud.com", "psdb.cloud", "rds.amazonaws.com", "azure.com")

Record = dict[str, Any]


class BriefStore(Protocol):
    kind: str

    def list_briefs(self, limit: int = 100) -> list[Record]: ...
    def get_brief(self, slug: str) -> Record | None: ...
    def upsert_brief(self, record: Record) -> Record: ...
    def update_brief_data(self, slug: str, brief_data: dict) -> Record | None: ...
    def delete_brief(self, slug: str) -> bool: ...


# --------------------------------------------------------------------------- #
# Shared helpers
# --------------------------------------------------------------------------- #
def slugify(text: str, max_len: int = 80) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", (text or "").lower()).strip("-")
    return s[:max_len].strip("-")


def _now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).strftime("%Y-%m-%dT%H:%M:%SZ")


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.replace(microsecond=0).strftime("%Y-%m-%dT%H:%M:%SZ")
    return str(value)


def _json_or_none(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, (bytes, bytearray)):
        value = value.decode()
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return value
    return value


def _nullish(v: Any) -> Any:
    return None if v in (None, "null") else v


def summarize(record: Record) -> Record:
    """Card-level fields for the home grid (mirrors the SQL summary query)."""
    raw = record.get("raw_signals") or {}
    brief = record.get("brief_data") or {}
    catalog = raw.get("catalog") or {}
    storefront = raw.get("storefront") or {}
    derived = raw.get("derived") or {}
    fit = brief.get("laurence_fit_score")
    ads = raw.get("ad_activity") or {}
    meta = ads.get("meta") or {}
    google = ads.get("google") or {}
    return {
        "slug": record["slug"],
        "brand_name": record["brand_name"],
        "domain": record["domain"],
        "collection_mode": record.get("collection_mode"),
        "created_at": record.get("created_at"),
        "updated_at": record.get("updated_at"),
        "fit_score": fit,
        "maturity_stage": brief.get("martech_maturity_stage"),
        "platform": storefront.get("platform"),
        "sku_count": catalog.get("sku_count"),
        "sku_count_estimate": catalog.get("sku_count_estimate"),
        "catalog_method": catalog.get("catalog_method"),
        "vendor_count": len(storefront["vendors"]) if isinstance(storefront.get("vendors"), list) else None,
        "attribution_stack": derived.get("attribution_stack") or [],
        "ad_channels": [c.get("channel") for c in raw.get("ad_channels") or [] if isinstance(c, dict)],
        "amazon_signal_count": (raw.get("amazon") or {}).get("signal_count"),
        "collector": raw.get("collector"),
        **ad_summary(meta.get("outcome"), meta.get("active_ads_reported"), meta.get("cards_parsed"),
                     google.get("status"), google.get("ad_count_text"), google.get("ad_count_max")),
        "has_brief": fit is not None,
    }


def ad_summary(outcome, reported, parsed, g_status, g_text, g_max) -> Record:
    """Meta count is a real 0 only when the matched page had no active ads; not found stays None."""
    if outcome == "page_no_active_ads":
        meta = 0
    elif outcome in ("page_found", "advertiser_cards_only"):
        meta = reported if reported is not None else parsed
    else:
        meta = None
    google = (g_text or f"{g_max or 0} ads") if g_status == "ok" else None
    return {"meta_active_ads": meta, "meta_outcome": outcome, "google_ads": google}


# --------------------------------------------------------------------------- #
# MySQL
# --------------------------------------------------------------------------- #
def parse_mysql_url(url: str) -> dict[str, Any]:
    u = urlparse(url)
    if not u.scheme.startswith("mysql"):
        raise ValueError("MYSQL_URL must start with mysql:// (or mysql+pymysql://)")
    params = {k.lower(): v[-1] for k, v in parse_qs(u.query).items()}
    host = u.hostname or "localhost"

    ssl_mode = (params.get("ssl-mode") or params.get("ssl_mode") or params.get("sslmode") or "").upper()
    ssl_flag = (params.get("ssl") or params.get("tls") or "").lower()
    want_tls = (
        ssl_flag in ("1", "true", "yes", "on", "required")
        or ssl_mode in ("REQUIRED", "VERIFY_CA", "VERIFY_IDENTITY", "PREFERRED")
        or params.get("sslaccept", "").lower() == "strict"
        or host.endswith(CLOUD_TLS_HOSTS)
    )
    if ssl_flag in ("0", "false", "no", "off") or ssl_mode == "DISABLED":
        want_tls = False

    ssl_ctx = None
    if want_tls:
        ca = os.getenv("MYSQL_SSL_CA") or params.get("ssl-ca") or params.get("ssl_ca") or None
        ssl_ctx = ssl.create_default_context(cafile=ca) if ca else ssl.create_default_context()
        if ssl_mode in ("REQUIRED", "PREFERRED") and not ca:
            ssl_ctx.check_hostname = False
            ssl_ctx.verify_mode = ssl.CERT_NONE
        ssl_ctx.minimum_version = ssl.TLSVersion.TLSv1_2

    return {
        "host": host,
        "port": u.port or 3306,
        "user": unquote(u.username or ""),
        "password": unquote(u.password or ""),
        "database": (u.path or "/").lstrip("/") or None,
        "ssl": ssl_ctx,
    }


class MySQLStore:
    kind = "mysql"

    SUMMARY_SQL = """
        SELECT slug, brand_name, domain, collection_mode, created_at, updated_at,
          JSON_EXTRACT(brief_data, '$.laurence_fit_score') AS fit_score,
          JSON_UNQUOTE(JSON_EXTRACT(brief_data, '$.martech_maturity_stage')) AS maturity_stage,
          JSON_UNQUOTE(JSON_EXTRACT(raw_signals, '$.storefront.platform')) AS platform,
          JSON_EXTRACT(raw_signals, '$.catalog.sku_count') AS sku_count,
          JSON_EXTRACT(raw_signals, '$.catalog.sku_count_estimate') AS sku_count_estimate,
          JSON_UNQUOTE(JSON_EXTRACT(raw_signals, '$.catalog.catalog_method')) AS catalog_method,
          JSON_LENGTH(raw_signals, '$.storefront.vendors') AS vendor_count,
          JSON_EXTRACT(raw_signals, '$.derived.attribution_stack') AS attribution_stack,
          JSON_EXTRACT(raw_signals, '$.ad_channels[*].channel') AS ad_channels,
          JSON_EXTRACT(raw_signals, '$.amazon.signal_count') AS amazon_signal_count,
          JSON_UNQUOTE(JSON_EXTRACT(raw_signals, '$.collector')) AS collector,
          JSON_UNQUOTE(JSON_EXTRACT(raw_signals, '$.ad_activity.meta.outcome')) AS meta_outcome,
          JSON_EXTRACT(raw_signals, '$.ad_activity.meta.active_ads_reported') AS meta_reported,
          JSON_EXTRACT(raw_signals, '$.ad_activity.meta.cards_parsed') AS meta_parsed,
          JSON_UNQUOTE(JSON_EXTRACT(raw_signals, '$.ad_activity.google.status')) AS google_status,
          JSON_UNQUOTE(JSON_EXTRACT(raw_signals, '$.ad_activity.google.ad_count_text')) AS google_text,
          JSON_EXTRACT(raw_signals, '$.ad_activity.google.ad_count_max') AS google_max
        FROM briefs ORDER BY updated_at DESC, id DESC LIMIT %s
    """

    def __init__(self, url: str):
        self.params = parse_mysql_url(url)
        self._schema_ready = False
        self._lock = threading.Lock()

    def _connect(self):
        import pymysql

        p = self.params
        conn = pymysql.connect(
            host=p["host"],
            port=p["port"],
            user=p["user"],
            password=p["password"],
            database=p["database"],
            ssl=p["ssl"],
            charset="utf8mb4",
            connect_timeout=10,
            read_timeout=30,
            write_timeout=30,
            autocommit=True,
            init_command="SET time_zone = '+00:00'",
            cursorclass=pymysql.cursors.DictCursor,
        )
        if not self._schema_ready:
            with self._lock:
                if not self._schema_ready:
                    with conn.cursor() as cur:
                        cur.execute(DDL)
                    self._schema_ready = True
        return conn

    def list_briefs(self, limit: int = 100) -> list[Record]:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(self.SUMMARY_SQL, (int(limit),))
            rows = cur.fetchall()
        out = []
        for r in rows:
            fit = _json_or_none(r["fit_score"])
            out.append(
                {
                    "slug": r["slug"],
                    "brand_name": r["brand_name"],
                    "domain": r["domain"],
                    "collection_mode": r["collection_mode"],
                    "created_at": _iso(r["created_at"]),
                    "updated_at": _iso(r["updated_at"]),
                    "fit_score": fit,
                    "maturity_stage": None if r["maturity_stage"] in (None, "null") else r["maturity_stage"],
                    "platform": None if r["platform"] in (None, "null") else r["platform"],
                    "sku_count": _json_or_none(r["sku_count"]),
                    "sku_count_estimate": _json_or_none(r["sku_count_estimate"]),
                    "catalog_method": None if r["catalog_method"] in (None, "null") else r["catalog_method"],
                    "vendor_count": _json_or_none(r["vendor_count"]),
                    "attribution_stack": _json_or_none(r["attribution_stack"]) or [],
                    "ad_channels": _json_or_none(r["ad_channels"]) or [],
                    "amazon_signal_count": _json_or_none(r["amazon_signal_count"]),
                    "collector": _nullish(r["collector"]),
                    **ad_summary(_nullish(r["meta_outcome"]), _json_or_none(r["meta_reported"]), _json_or_none(r["meta_parsed"]),
                                 _nullish(r["google_status"]), _nullish(r["google_text"]), _json_or_none(r["google_max"])),
                    "has_brief": fit is not None,
                }
            )
        return out

    def get_brief(self, slug: str) -> Record | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                "SELECT slug, brand_name, domain, raw_signals, brief_data, collection_mode, created_at, updated_at "
                "FROM briefs WHERE slug = %s",
                (slug,),
            )
            row = cur.fetchone()
        if not row:
            return None
        return {
            "slug": row["slug"],
            "brand_name": row["brand_name"],
            "domain": row["domain"],
            "raw_signals": _json_or_none(row["raw_signals"]) or {},
            "brief_data": _json_or_none(row["brief_data"]) or {},
            "collection_mode": row["collection_mode"],
            "created_at": _iso(row["created_at"]),
            "updated_at": _iso(row["updated_at"]),
        }

    def upsert_brief(self, record: Record) -> Record:
        sql = (
            "INSERT INTO briefs (slug, brand_name, domain, raw_signals, brief_data, collection_mode) "
            "VALUES (%s, %s, %s, %s, %s, %s) "
            "ON DUPLICATE KEY UPDATE brand_name = VALUES(brand_name), domain = VALUES(domain), "
            "raw_signals = VALUES(raw_signals), brief_data = VALUES(brief_data), "
            "collection_mode = VALUES(collection_mode), updated_at = CURRENT_TIMESTAMP"
        )
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                sql,
                (
                    record["slug"],
                    record["brand_name"][:255],
                    record["domain"][:255],
                    json.dumps(record.get("raw_signals") or {}, default=str),
                    json.dumps(record.get("brief_data") or {}, default=str),
                    record.get("collection_mode") or "local_full",
                ),
            )
        return self.get_brief(record["slug"]) or record

    def update_brief_data(self, slug: str, brief_data: dict) -> Record | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                "UPDATE briefs SET brief_data = %s, updated_at = CURRENT_TIMESTAMP WHERE slug = %s",
                (json.dumps(brief_data, default=str), slug),
            )
        return self.get_brief(slug)

    def delete_brief(self, slug: str) -> bool:
        with self._connect() as conn, conn.cursor() as cur:
            n = cur.execute("DELETE FROM briefs WHERE slug = %s", (slug,))
        return bool(n)


# --------------------------------------------------------------------------- #
# Local JSON fallback
# --------------------------------------------------------------------------- #
class LocalJSONStore:
    kind = "local_json"

    def __init__(self, directory: Path = LOCAL_DIR):
        self.dir = directory
        self._lock = threading.Lock()

    def _path(self, slug: str) -> Path:
        safe = slugify(slug, 120)
        if not safe:
            raise ValueError("invalid slug")
        return self.dir / f"{safe}.json"

    def list_briefs(self, limit: int = 100) -> list[Record]:
        if not self.dir.exists():
            return []
        records = []
        for path in self.dir.glob("*.json"):
            try:
                records.append(json.loads(path.read_text()))
            except (OSError, ValueError):
                continue
        records.sort(key=lambda r: r.get("updated_at") or "", reverse=True)
        return [summarize(r) for r in records[:limit]]

    def get_brief(self, slug: str) -> Record | None:
        try:
            path = self._path(slug)
        except ValueError:
            return None
        if not path.exists():
            return None
        try:
            return json.loads(path.read_text())
        except (OSError, ValueError):
            return None

    def upsert_brief(self, record: Record) -> Record:
        with self._lock:
            existing = self.get_brief(record["slug"])
            now = _now_iso()
            out = {
                "slug": record["slug"],
                "brand_name": record["brand_name"],
                "domain": record["domain"],
                "raw_signals": record.get("raw_signals") or {},
                "brief_data": record.get("brief_data") or {},
                "collection_mode": record.get("collection_mode") or "local_full",
                "created_at": (existing or {}).get("created_at") or now,
                "updated_at": now,
            }
            self.dir.mkdir(parents=True, exist_ok=True)
            tmp = self._path(record["slug"]).with_suffix(".json.tmp")
            tmp.write_text(json.dumps(out, indent=2, default=str))
            tmp.replace(self._path(record["slug"]))
            return out

    def update_brief_data(self, slug: str, brief_data: dict) -> Record | None:
        existing = self.get_brief(slug)
        if not existing:
            return None
        existing["brief_data"] = brief_data
        return self.upsert_brief(existing)

    def delete_brief(self, slug: str) -> bool:
        try:
            path = self._path(slug)
        except ValueError:
            return False
        if path.exists():
            path.unlink()
            return True
        return False


@lru_cache(maxsize=1)
def get_store() -> BriefStore:
    url = (os.getenv("MYSQL_URL") or "").strip()
    return MySQLStore(url) if url else LocalJSONStore()

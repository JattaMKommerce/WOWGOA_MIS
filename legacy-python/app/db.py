import json
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator, Optional

from app.config import BASE_DIR, DB_PATH, SQLITE_MIGRATIONS_DIR
from app.utils import new_uuid, to_utc_iso, utc_now


class Database:
    """Thread-safe SQLite database manager with Postgres DDL parity & backup/restore."""

    def __init__(self, db_path: Optional[Path] = None):
        self.db_path = Path(db_path) if db_path else DB_PATH
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()

    def connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(
            str(self.db_path),
            timeout=15.0,
            check_same_thread=False,
            isolation_level=None,
        )
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON;")
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.execute("PRAGMA busy_timeout = 5000;")
        return conn

    @contextmanager
    def transaction(self, immediate: bool = True) -> Iterator[sqlite3.Connection]:
        with self._lock:
            conn = self.connect()
            try:
                conn.execute("BEGIN IMMEDIATE;" if immediate else "BEGIN;")
                yield conn
                conn.execute("COMMIT;")
            except Exception:
                try:
                    conn.execute("ROLLBACK;")
                except sqlite3.Error:
                    pass
                raise
            finally:
                conn.close()

    @contextmanager
    def read_conn(self) -> Iterator[sqlite3.Connection]:
        conn = self.connect()
        try:
            yield conn
        finally:
            conn.close()

    def run_migrations(self) -> list[str]:
        applied = []
        sql_files = sorted(SQLITE_MIGRATIONS_DIR.glob("*.sql"))
        with self.transaction(immediate=True) as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS schema_migrations (
                    version TEXT PRIMARY KEY,
                    applied_at_utc TEXT NOT NULL
                )
                """
            )
            existing = {
                row["version"]
                for row in conn.execute("SELECT version FROM schema_migrations").fetchall()
            }
            for sql_file in sql_files:
                if sql_file.name in existing:
                    continue
                sql = sql_file.read_text(encoding="utf-8")
                for stmt in _split_sql_statements(sql):
                    if stmt.strip():
                        conn.execute(stmt)
                conn.execute(
                    "INSERT INTO schema_migrations(version, applied_at_utc) VALUES (?, ?)",
                    (sql_file.name, to_utc_iso(utc_now())),
                )
                applied.append(sql_file.name)
        return applied

    def backup_to(self, destination_path: Optional[Path] = None) -> Path:
        if destination_path is None:
            stamp = to_utc_iso(utc_now()).replace(":", "-").replace(".", "-")
            destination_path = BASE_DIR / "backups" / f"wowgoa_mis_{stamp}.db"
        destination_path = Path(destination_path)
        destination_path.parent.mkdir(parents=True, exist_ok=True)
        with self._lock:
            src = self.connect()
            dst = sqlite3.connect(str(destination_path))
            try:
                src.backup(dst)
            finally:
                dst.close()
                src.close()
        return destination_path

    def restore_from(self, backup_path: Path) -> None:
        backup_path = Path(backup_path)
        if not backup_path.exists():
            raise FileNotFoundError(f"Backup file not found: {backup_path}")
        with self._lock:
            src = sqlite3.connect(str(backup_path))
            dst = self.connect()
            try:
                src.backup(dst)
                integrity = dst.execute("PRAGMA integrity_check;").fetchone()[0]
                if integrity != "ok":
                    raise RuntimeError(f"Database integrity check failed after restore: {integrity}")
            finally:
                dst.close()
                src.close()


def _split_sql_statements(sql: str) -> list[str]:
    """Split SQL script cleanly while preserving BEGIN...END blocks inside triggers."""
    statements: list[str] = []
    buf: list[str] = []
    in_trigger_block = False
    for raw_line in sql.splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("--"):
            continue
        upper = stripped.upper()
        if upper.startswith("PRAGMA "):
            continue
        buf.append(raw_line)
        if upper == "BEGIN" or upper.endswith(" BEGIN"):
            in_trigger_block = True
        if in_trigger_block:
            if upper == "END;" or upper.endswith(" END;"):
                statements.append("\n".join(buf))
                buf.clear()
                in_trigger_block = False
        else:
            if stripped.endswith(";"):
                statements.append("\n".join(buf))
                buf.clear()
    if buf:
        statements.append("\n".join(buf))
    return statements


def record_audit(
    conn: sqlite3.Connection,
    *,
    actor_user_id: Optional[str],
    actor_role: Optional[str],
    action: str,
    entity_type: str,
    entity_id: str,
    before: Any = None,
    after: Any = None,
    reason: Optional[str] = None,
    correlation_id: Optional[str] = None,
) -> str:
    audit_id = new_uuid()
    conn.execute(
        """
        INSERT INTO audit_logs (
            id, actor_user_id, actor_role, action, entity_type, entity_id,
            before_json, after_json, reason, correlation_id, created_at_utc
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            audit_id,
            actor_user_id,
            actor_role,
            action,
            entity_type,
            entity_id,
            json.dumps(before, default=str) if before is not None else None,
            json.dumps(after, default=str) if after is not None else None,
            reason,
            correlation_id,
            to_utc_iso(utc_now()),
        ),
    )
    return audit_id


def enqueue_outbox(
    conn: sqlite3.Connection,
    *,
    event_type: str,
    aggregate_type: str,
    aggregate_id: str,
    payload: dict[str, Any],
    correlation_id: Optional[str] = None,
) -> str:
    outbox_id = new_uuid()
    conn.execute(
        """
        INSERT INTO outbox (
            id, event_type, aggregate_type, aggregate_id, payload_json,
            correlation_id, status, retry_count, created_at_utc
        ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?)
        """,
        (
            outbox_id,
            event_type,
            aggregate_type,
            aggregate_id,
            json.dumps(payload, default=str),
            correlation_id,
            to_utc_iso(utc_now()),
        ),
    )
    return outbox_id


def check_idempotency(
    conn: sqlite3.Connection,
    idempotency_key: Optional[str],
    route: str,
) -> Optional[tuple[int, Any]]:
    if not idempotency_key:
        return None
    row = conn.execute(
        "SELECT route, response_status, response_json FROM api_idempotency WHERE idempotency_key = ?",
        (idempotency_key,),
    ).fetchone()
    if not row:
        return None
    if row["route"] != route:
        return None
    return int(row["response_status"]), json.loads(row["response_json"])


def save_idempotency(
    conn: sqlite3.Connection,
    idempotency_key: Optional[str],
    route: str,
    status_code: int,
    payload: Any,
) -> None:
    if not idempotency_key:
        return
    conn.execute(
        """
        INSERT OR IGNORE INTO api_idempotency (idempotency_key, route, response_status, response_json, created_at_utc)
        VALUES (?, ?, ?, ?, ?)
        """,
        (idempotency_key, route, status_code, json.dumps(payload, default=str), to_utc_iso(utc_now())),
    )


db = Database()

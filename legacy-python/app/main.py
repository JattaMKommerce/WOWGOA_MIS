from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from app.api_v1 import router as mis_router
from app.config import BASE_DIR
from app.db import db
from app.seed import seed_if_empty
from app.utils import new_uuid

FRONTEND_DIR = BASE_DIR / "frontend"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    db.run_migrations()
    seed_if_empty(db)
    yield


app = FastAPI(
    title="WOWGOA.in Sales MIS & CRM Command Centre",
    version="1.0.0",
    description=(
        "Centralized sales command centre with four revenue-owning divisions "
        "(Online, Assisted, B2B, Groups/MICE/Tribe), one customer master, "
        "one reconciled booking ledger, working-hours SLA routing, and P3 KPI incentives."
    ),
    lifespan=lifespan,
)


@app.middleware("http")
async def correlation_id_middleware(request: Request, call_next):
    corr = request.headers.get("X-Correlation-Id") or new_uuid()
    request.state.correlation_id = corr
    response = await call_next(request)
    response.headers["X-Correlation-Id"] = corr
    return response


@app.get("/health")
def health_check():
    with db.read_conn() as conn:
        cnt = conn.execute("SELECT COUNT(1) FROM departments").fetchone()[0]
    return {"status": "ok", "departments_loaded": int(cnt)}


app.include_router(mis_router)

if FRONTEND_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")


@app.get("/")
def serve_ui():
    index = FRONTEND_DIR / "index.html"
    if index.exists():
        return FileResponse(str(index))
    return JSONResponse({"message": "WOWGOA Sales MIS API v1 ready", "docs": "/docs"})

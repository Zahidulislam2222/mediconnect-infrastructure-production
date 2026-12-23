
from utils.safe_logger import setup_safe_logging
setup_safe_logging()

import hashlib
import ipaddress
import os
import logging
import time
from collections import defaultdict
from fastapi import FastAPI, Request, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware
from routers import imaging
from routers.dicomweb import router as dicomweb_router

# ─── Security hardened DICOM Service ──────────────────────────────────────
# Added: Rate limiting, request body size limit, strict CORS, logging.
# The /health endpoint remains public (no auth) for k8s probes.
# ────────────────────────────────────────────────────────────────────────────

logger = logging.getLogger("dicom-service")

app = FastAPI(title="MediConnect DICOM Service", version="1.0.0")


# ─── Redis Rate Limit Store (distributed) ────────────────────────────────
_redis_client = None
_redis_available = False

def _init_redis():
    """Try to connect to Redis for distributed rate limiting. Falls back to in-memory."""
    global _redis_client, _redis_available
    redis_url = os.getenv("REDIS_URL")
    if not redis_url:
        logger.info("REDIS_URL not set — using in-memory rate limiting (per-instance)")
        return
    try:
        import redis
        _redis_client = redis.from_url(redis_url, decode_responses=True, socket_connect_timeout=3)
        _redis_client.ping()
        _redis_available = True
        logger.info("Redis connected — using distributed rate limiting")
    except Exception as e:
        _redis_client = None
        _redis_available = False
        logger.warning(f"Redis unavailable ({e}) — falling back to in-memory rate limiting")

_init_redis()


# ─── Request Body Size Limit (DoS Prevention) ───────────────────────────
class RequestSizeLimitMiddleware(BaseHTTPMiddleware):
    """Reject request bodies larger than 50MB (DICOM files can be large)."""
    MAX_BODY_SIZE = 50 * 1_048_576  # 50MB

    async def dispatch(self, request: Request, call_next):
        content_length = request.headers.get("content-length")
        if content_length and int(content_length) > self.MAX_BODY_SIZE:
            raise HTTPException(status_code=413, detail="Request body too large. Maximum 50MB allowed.")
        return await call_next(request)


# ─── Rate Limiting Middleware (DDoS Prevention) ──────────────────────────
def caller_address(request: Request) -> str:
    """
    The address a request came from. On Cloud Run every connection comes from its proxy, which appends the caller's
    address to X-Forwarded-For; without this all callers shared one allowance (found 2026-12-23). Only the last entry
    counts, the caller can write the earlier ones: the same rule as "trust proxy: 1" in the Node services.
    """
    forwarded = ",".join(request.headers.getlist("x-forwarded-for")).split(",")[-1].strip()
    address = forwarded or (request.client.host if request.client else "unknown")
    try:
        parsed = ipaddress.ip_address(address)
    except ValueError:
        return address
    if parsed.version == 4:
        return address
    # One IPv6 customer owns a whole block and could change the address with every request (same /56 as the Node services).
    return str(parsed.ipv4_mapped or ipaddress.ip_network(f"{address.split('%')[0]}/56", strict=False))


class RateLimitMiddleware(BaseHTTPMiddleware):
    """
    Sliding window: 120 requests per 15 minutes for one sign-in, or for one address without a sign-in. The website's uploads
    all come from the patient service, and a clinic shares one address, so an address with sign-ins has ten times as much.
    Uses Redis for distributed rate limiting when available, falls back to in-memory.
    """
    WINDOW_SECONDS = 15 * 60
    MAX_REQUESTS = 120
    ADDRESS_FACTOR = 10
    REDIS_PREFIX = "rl:dicom:"

    def __init__(self, app):
        super().__init__(app)
        # In-memory fallback store
        self._requests: dict = defaultdict(list)

    def _check_redis(self, key: str, limit: int, now: float) -> bool | None:
        """Check rate limit via Redis. Returns True if limited, False if OK, None if Redis failed."""
        global _redis_available
        if not _redis_available or _redis_client is None:
            return None
        try:
            key = f"{self.REDIS_PREFIX}{key}"
            pipe = _redis_client.pipeline()
            pipe.zremrangebyscore(key, 0, now - self.WINDOW_SECONDS)
            pipe.zcard(key)
            pipe.zadd(key, {str(now): now})
            pipe.expire(key, self.WINDOW_SECONDS)
            return pipe.execute()[1] >= limit
        except Exception as e:
            logger.warning(f"Redis rate-limit error ({e}) — falling back to in-memory")
            _redis_available = False
            return None

    def _limited(self, key: str, limit: int, now: float) -> bool:
        answer = self._check_redis(key, limit, now)
        if answer is not None:
            return answer
        # Fallback: in-memory sliding window
        self._requests[key] = [t for t in self._requests[key] if t > now - self.WINDOW_SECONDS]
        if len(self._requests[key]) >= limit:
            return True
        self._requests[key].append(now)
        return False

    async def dispatch(self, request: Request, call_next):
        if request.url.path in ("/health", "/dicomweb/metadata"):
            return await call_next(request)
        address, sign_in, now = caller_address(request), request.headers.get("authorization"), time.time()
        # The sign-in is checked later; until then it is only a name, kept as a hash.
        limits = [(f"signed:{address}", self.MAX_REQUESTS * self.ADDRESS_FACTOR), (hashlib.sha256(sign_in.encode()).hexdigest(), self.MAX_REQUESTS)] if sign_in \
            else [(address, self.MAX_REQUESTS)]
        if any(self._limited(key, limit, now) for key, limit in limits):
            return JSONResponse(status_code=429, content={"error": "Too many requests. Please try again in 15 minutes."})
        return await call_next(request)


app.add_middleware(RateLimitMiddleware)
app.add_middleware(RequestSizeLimitMiddleware)

# ─── CORS (Strict: Only allowed origins) ─────────────────────────────────
allowed_origins = [o.strip() for o in os.getenv("ALLOWED_ORIGINS", "").split(",") if o.strip()]
if os.getenv("NODE_ENV") != "production":
    allowed_origins.extend(["http://localhost:5173", "http://localhost:8080"])

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization", "x-user-region"],
)

# ─── Routes ──────────────────────────────────────────────────────────────
app.include_router(imaging.router, prefix="/api/v1")
app.include_router(dicomweb_router, prefix="/dicomweb", tags=["DICOMweb"])

@app.get("/health")
def health_check():
    """Health check - intentionally unauthenticated for k8s liveness/readiness probes."""
    return {"status": "UP", "service": "dicom-worker"}
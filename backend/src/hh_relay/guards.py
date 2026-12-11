import re
import time
from collections import defaultdict, deque
from collections.abc import Callable

# Secret patterns, checked against the message text (line endings normalised)
# before anything else is validated.
SECRET_PATTERNS: dict[str, re.Pattern] = {
    "aws_key": re.compile(r"AKIA[0-9A-Z]{16}"),
    "private_key": re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    "openai_style": re.compile(r"(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}"),
    "github_token": re.compile(r"\bgh[pousr]_[A-Za-z0-9]{36}\b"),
    "slack_token": re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}"),
    # An env-style assignment of a literal secret: NAME_KEY=value, where the
    # name holds KEY/SECRET/TOKEN/PASSWORD and the value is one 12+ char literal
    # (optionally quoted, optionally followed by , or ;). Code that merely
    # names a key is ordinary handoff text and must not be refused, so values
    # that are calls or expressions (contain "(", "${", "://"), env lookups
    # (process.env..., os.environ..., $VAR) or dotted references
    # (config.openai.apiKey) do not count.
    "env_secret": re.compile(
        r"^[ \t]*(?:(?:export|const|let|var)[ \t]+)?[\"']?[A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*[\"']?"
        r"[ \t]*[=:][ \t]*"
        r"(?!process\.env|os\.environ|env\.|\$|[A-Za-z_][\w$]*(?:\.[\w$]+)+[ \t]*[,;]?[ \t]*$)"
        r"([\"']?)(?![^\n]*(?:\(|\$\{|://))[^\s\"']{12,}(?<![-_/.])\1[ \t]*[,;]?[ \t]*(?:#.*)?$",
        re.MULTILINE | re.IGNORECASE,
    ),
    "github_pat": re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}"),
    "stripe_key": re.compile(r"\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}"),
    "google_api_key": re.compile(r"\bAIza[0-9A-Za-z_-]{35}"),
    "jwt": re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"),
    "bearer_token": re.compile(r"\bBearer[ \t]+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{20,}", re.IGNORECASE),
}


def find_secrets(text: str) -> list[str]:
    """Return the names of every secret pattern that matches text, in a stable order."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return [name for name, pattern in SECRET_PATTERNS.items() if pattern.search(text)]


class RateLimiter:
    """Per-peer sliding-window rate limiter: at most per_hour hits in any rolling 3600s window.

    Pure in-memory bookkeeping, no I/O: safe to call directly from an async route
    on the event loop thread.
    """

    WINDOW_SECONDS = 3600.0
    SWEEP_INTERVAL_SECONDS = 300.0

    def __init__(self, per_hour: int, now: Callable[[], float] = time.time):
        self.per_hour = per_hour
        self.now = now
        self._hits: dict[str, deque] = defaultdict(deque)
        self._last_sweep = now()

    def hit(self, peer_id: str) -> tuple[bool, float | None]:
        """Record a hit for peer_id. Returns (allowed, retry_after_seconds)."""
        now = self.now()
        if now - self._last_sweep > self.SWEEP_INTERVAL_SECONDS:
            self.sweep()
        window_start = now - self.WINDOW_SECONDS
        hits = self._hits[peer_id]
        while hits and hits[0] <= window_start:
            hits.popleft()
        if len(hits) >= self.per_hour:
            retry_after = hits[0] + self.WINDOW_SECONDS - now
            return False, retry_after
        hits.append(now)
        return True, None

    def sweep(self) -> None:
        """Drop every key whose hits have all aged out of the window."""
        now = self.now()
        self._last_sweep = now
        cutoff = now - self.WINDOW_SECONDS
        for key in [k for k, hits in self._hits.items() if not hits or hits[-1] <= cutoff]:
            del self._hits[key]

    def refund(self, peer_id: str) -> None:
        """Undo the most recent hit() for peer_id. Used when a hit was counted
        against the budget but the request it was guarding turned out not to
        be a genuinely new, successful send (idempotent retry or a rejected/
        failed send) -- those should not consume rate-limit budget."""
        hits = self._hits.get(peer_id)
        if hits:
            hits.pop()

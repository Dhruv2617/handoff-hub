import re
import time
from collections import defaultdict, deque
from collections.abc import Callable

# The six secret patterns from the plan's Global Constraints. Checked against
# the raw message text, case-sensitive, before anything else is validated.
SECRET_PATTERNS: dict[str, re.Pattern] = {
    "aws_key": re.compile(r"AKIA[0-9A-Z]{16}"),
    "private_key": re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    "openai_style": re.compile(r"\bsk-[A-Za-z0-9_-]{20,}"),
    "github_token": re.compile(r"\bgh[pousr]_[A-Za-z0-9]{36}\b"),
    "slack_token": re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}"),
    "env_secret": re.compile(
        r"^[A-Z0-9_]*(KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*=\S{12,}$", re.MULTILINE
    ),
}


def find_secrets(text: str) -> list[str]:
    """Return the names of every secret pattern that matches text, in a stable order."""
    return [name for name, pattern in SECRET_PATTERNS.items() if pattern.search(text)]


class RateLimiter:
    """Per-peer sliding-window rate limiter: at most per_hour hits in any rolling 3600s window.

    Pure in-memory bookkeeping, no I/O: safe to call directly from an async route
    on the event loop thread.
    """

    WINDOW_SECONDS = 3600.0

    def __init__(self, per_hour: int, now: Callable[[], float] = time.time):
        self.per_hour = per_hour
        self.now = now
        self._hits: dict[str, deque] = defaultdict(deque)

    def hit(self, peer_id: str) -> tuple[bool, float | None]:
        """Record a hit for peer_id. Returns (allowed, retry_after_seconds)."""
        now = self.now()
        window_start = now - self.WINDOW_SECONDS
        hits = self._hits[peer_id]
        while hits and hits[0] <= window_start:
            hits.popleft()
        if len(hits) >= self.per_hour:
            retry_after = hits[0] + self.WINDOW_SECONDS - now
            return False, retry_after
        hits.append(now)
        return True, None

    def refund(self, peer_id: str) -> None:
        """Undo the most recent hit() for peer_id. Used when a hit was counted
        against the budget but the request it was guarding turned out not to
        be a genuinely new, successful send (idempotent retry or a rejected/
        failed send) -- those should not consume rate-limit budget."""
        hits = self._hits.get(peer_id)
        if hits:
            hits.pop()

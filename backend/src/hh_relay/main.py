import copy
import logging
import os
import re

import uvicorn
from uvicorn.config import LOGGING_CONFIG

from hh_relay.app import create_app
from hh_relay.db import open_db
from hh_relay.store import Store

# Query parameters that carry a credential. The browser room page passes its
# view token as ?as= (EventSource cannot set headers), so the access log
# would otherwise record a working token for every room page opened.
_SECRET_QUERY = re.compile(
    r"([?&](?:as|token|view_token|peer_token|access_token|admin_token|key)=)[^&\s\"]*",
    re.IGNORECASE,
)


def redact_query(text: str) -> str:
    return _SECRET_QUERY.sub(r"\1[redacted]", text)


class RedactTokens(logging.Filter):
    """Redacts token-bearing query values from uvicorn access log records."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple):
            record.args = tuple(redact_query(a) if isinstance(a, str) else a for a in record.args)
        if isinstance(record.msg, str):
            record.msg = redact_query(record.msg)
        return True


def log_config() -> dict:
    """uvicorn's default logging config with RedactTokens on the access handler."""
    config = copy.deepcopy(LOGGING_CONFIG)
    config.setdefault("filters", {})["redact_tokens"] = {"()": RedactTokens}
    config["handlers"]["access"]["filters"] = ["redact_tokens"]
    return config


def run() -> None:
    port = int(os.environ.get("PORT", "8787"))
    db_path = os.environ.get("HH_DB_PATH", "./relay.db")
    rate_per_hour = int(os.environ.get("HH_RATE_PER_HOUR", "300"))
    admin_token = os.environ.get("HH_ADMIN_TOKEN") or None
    pair_rate_per_hour = int(os.environ.get("HH_PAIR_RATE_PER_HOUR", "30"))
    retention_days = float(os.environ.get("HH_RETENTION_DAYS", "30"))

    # Opened here, at call time (not at module import time), on whatever thread
    # calls run(). uvicorn.run(...) below drives its event loop on this same
    # thread, so this is the one and only thread that ever touches the
    # connection -- required because sqlite3 connections are
    # check_same_thread=True by default (see db.open_db).
    store = Store(open_db(db_path))
    app = create_app(store, rate_per_hour, admin_token, pair_rate_per_hour, retention_days)
    uvicorn.run(app, host="0.0.0.0", port=port, log_config=log_config())


if __name__ == "__main__":
    run()

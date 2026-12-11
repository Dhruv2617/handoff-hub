import os

import uvicorn

from hh_relay.app import create_app
from hh_relay.db import open_db
from hh_relay.store import Store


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
    uvicorn.run(app, host="0.0.0.0", port=port)


if __name__ == "__main__":
    run()

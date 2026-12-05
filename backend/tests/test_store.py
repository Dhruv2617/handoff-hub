import pytest

from hh_relay.store import StoreError


def test_code_works_once(store):
    a = store.create_pairing("Dhruv", "backend")
    store.join_pairing(a["code"], "Manish", "frontend")
    with pytest.raises(StoreError, match="code_expired_or_used"):
        store.join_pairing(a["code"], "X", "other")

def test_code_expires_after_600s(store, clock):
    a = store.create_pairing("Dhruv", "backend")
    clock.advance(601)
    with pytest.raises(StoreError, match="code_expired_or_used"):
        store.join_pairing(a["code"], "M", "frontend")

def test_token_stored_hashed_only(store, db):
    a = store.create_pairing("Dhruv", "backend")
    row = db.execute("select token_hash from peers").fetchone()
    assert row["token_hash"] != a["peer_token"]
    assert store.authenticate(a["peer_token"])["id"] == a["peer_id"]

def test_same_initial_gets_two_letters(store):
    a = store.create_pairing("Dhruv", "backend")
    j = store.join_pairing(a["code"], "Deepak", "frontend")
    assert j["prefix"] == "DE"

def test_unpair_closes_pairing(store):
    a = store.create_pairing("Dhruv", "backend")
    store.unpair(a["peer_id"])
    assert store.authenticate(a["peer_token"]) is None

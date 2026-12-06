from conftest import admin_auth


def _paired(client) -> dict:
    created = client.post("/v1/pairings", json={"name": "Dhruv", "role": "backend"}).json()
    joined = client.post(
        "/v1/pairings/join",
        json={"code": created["code"], "name": "Manish", "role": "frontend"},
    ).json()
    return {
        "pairing_id": created["pairing_id"],
        "d_peer_id": created["peer_id"],
        "m_peer_id": joined["peer_id"],
        "d_token": created["peer_token"],
    }


def test_admin_routes_are_disabled_by_default(client):
    pairing = _paired(client)
    resp = client.delete(
        f"/v1/admin/pairings/{pairing['pairing_id']}", headers=admin_auth()
    )
    assert resp.status_code == 503
    assert resp.json() == {"error": "admin_disabled"}


def test_admin_routes_reject_a_wrong_token(admin_client):
    pairing = _paired(admin_client)
    resp = admin_client.delete(
        f"/v1/admin/pairings/{pairing['pairing_id']}", headers=admin_auth("wrong")
    )
    assert resp.status_code == 401


def test_admin_delete_pairing_removes_everything(admin_client):
    pairing = _paired(admin_client)
    resp = admin_client.delete(
        f"/v1/admin/pairings/{pairing['pairing_id']}", headers=admin_auth()
    )
    assert resp.status_code == 204

    # The deleted peer's token no longer authenticates anything.
    me = admin_client.get("/v1/me", headers={"Authorization": f"Bearer {pairing['d_token']}"})
    assert me.status_code == 401


def test_admin_delete_pairing_404s_for_an_unknown_id(admin_client):
    resp = admin_client.delete("/v1/admin/pairings/does-not-exist", headers=admin_auth())
    assert resp.status_code == 404
    assert resp.json() == {"error": "pairing_not_found"}


def test_admin_remove_peer_demotes_a_full_pairing_back_to_pending(admin_client):
    pairing = _paired(admin_client)
    resp = admin_client.delete(
        f"/v1/admin/peers/{pairing['m_peer_id']}", headers=admin_auth()
    )
    assert resp.status_code == 204

    # D's own token still works -- only M was excluded.
    me = admin_client.get("/v1/me", headers={"Authorization": f"Bearer {pairing['d_token']}"})
    assert me.status_code == 200
    assert me.json()["partner"] is None


def test_admin_remove_last_peer_deletes_the_whole_pairing(admin_client):
    pairing = _paired(admin_client)
    admin_client.delete(f"/v1/admin/peers/{pairing['m_peer_id']}", headers=admin_auth())
    resp = admin_client.delete(
        f"/v1/admin/peers/{pairing['d_peer_id']}", headers=admin_auth()
    )
    assert resp.status_code == 204

    me = admin_client.get("/v1/me", headers={"Authorization": f"Bearer {pairing['d_token']}"})
    assert me.status_code == 401


def test_admin_remove_peer_404s_for_an_unknown_id(admin_client):
    resp = admin_client.delete("/v1/admin/peers/does-not-exist", headers=admin_auth())
    assert resp.status_code == 404
    assert resp.json() == {"error": "peer_not_found"}

"""Clés d'accès IA : droit sur le compte, double authentification à la création, droit « Accès par l'IA » par nœud, restrictions (lecture seule, nœuds, chemins)."""
import time
import uuid

import pyotp
import pytest
from fastapi.testclient import TestClient

from app import db
from app.crypto import enc
from app.main import app

PW = "un-mot-de-passe-solide"
client = TestClient(app)


def login(username: str, password: str = PW) -> dict:
    r = client.post("/api/auth/login", json={"username": username, "password": password})
    assert r.status_code == 200 and "access_token" in r.json(), r.text
    return {"Authorization": "Bearer " + r.json()["access_token"]}


def new_node(name: str, owner_id: int, members=()) -> str:
    nid = str(uuid.uuid4())
    db.run("INSERT INTO nodes(id,name,kind,created_at) VALUES(?,?,?,?)", (nid, name, "remote", db.now()))
    db.run("INSERT INTO node_members(node_id,user_id,role,created_at) VALUES(?,?, 'owner', ?)", (nid, owner_id, db.now()))
    for uid, role in members:
        db.run("INSERT INTO node_members(node_id,user_id,role,created_at) VALUES(?,?,?,?)", (nid, uid, role, db.now()))
    return nid


@pytest.fixture(scope="module")
def world():
    root = login("root", "admin-password-1")
    ids = {}
    for name in ("kay", "lou"):
        assert client.post("/api/users", headers=root, json={"username": name, "password": PW}).status_code == 200
        ids[name] = db.one("SELECT id FROM users WHERE username=?", (name,))["id"]
    kay, lou = login("kay"), login("lou")                      # avant d'activer la 2FA : les jetons restent valables
    a, b = new_node("Alpha", ids["kay"]), new_node("Beta", ids["kay"], [])
    c = new_node("Gamma", ids["lou"], [(ids["kay"], "editor")])  # kay n'y est qu'éditeur : pas de droit « Accès par l'IA »
    secret = pyotp.random_base32()
    yield {"root": root, "kay": kay, "lou": lou, "ids": ids, "a": a, "b": b, "c": c, "secret": secret}
    db.run("DELETE FROM api_keys")
    db.run("DELETE FROM nodes WHERE kind='remote'")


def code(w) -> str:
    db.run("UPDATE users SET totp_last_step=0 WHERE username='kay'")
    return pyotp.TOTP(w["secret"]).now()


def make(w, **kw):
    body = {"name": "mon assistant", "scope": "read", "nodes": None, "days": 90, "code": code(w), **kw}
    return client.post("/api/keys", headers=w["kay"], json=body)


def test_creation_needs_the_right_then_two_factor_then_a_valid_code(world):
    w = world
    assert client.get("/api/keys", headers=w["kay"]).json()["canCreate"] is False
    assert make(w).status_code == 403                                                     # pas le droit sur le compte
    assert client.put(f"/api/users/{w['ids']['kay']}", headers=w["root"], json={"canCreateKeys": True}).status_code == 200
    r = make(w)
    assert r.status_code == 403 and "double authentification" in r.json()["detail"]       # droit accordé, mais pas de 2FA
    db.run("UPDATE users SET totp_enabled=1, totp_secret=?, totp_last_step=0 WHERE username='kay'", (enc(w["secret"]),))
    assert make(w, code="000000").status_code == 403                                      # mauvais code
    ls = client.get("/api/keys", headers=w["kay"]).json()
    assert {n["id"] for n in ls["nodes"]} == {w["a"], w["b"]}                              # Gamma : éditeur seulement, pas de droit IA
    assert make(w, nodes=[w["c"]]).status_code == 422 and make(w, nodes=[]).status_code == 422
    r = make(w)
    assert r.status_code == 200 and r.json()["key"].startswith("ark_")
    assert "key_hash" not in r.text and r.json()["item"]["prefix"] == r.json()["key"][:8]
    w["key"] = r.json()["key"]; w["kid"] = r.json()["item"]["id"]
    assert db.one("SELECT key_hash FROM api_keys WHERE id=?", (w["kid"],))["key_hash"] != w["key"]   # seule l'empreinte est gardée


def test_a_key_is_the_person_but_narrower(world):
    w = world
    h = {"Authorization": "Bearer " + w["key"]}
    ids = {n["id"] for n in client.get("/api/nodes", headers=h).json()}
    assert ids == {w["a"], w["b"]}                                                         # Gamma invisible : pas de droit « Accès par l'IA » dessus
    assert client.get(f"/api/nodes/{w['c']}", headers=h).status_code == 404
    assert client.get(f"/api/nodes/{w['a']}", headers=h).status_code == 200
    assert client.get(f"/api/nodes/{w['c']}", headers=w["kay"]).status_code == 200         # la personne, elle, y est bien
    for path in ("/api/auth/me", "/api/keys", "/api/users"):                               # compte, clés, utilisateurs : fermés
        assert client.get(path, headers=h).status_code == 403, path
    assert client.post("/api/keys", headers=h, json={"name": "x", "code": "123456"}).status_code == 403
    assert client.put(f"/api/nodes/{w['a']}", headers=h, json={"name": "Hack"}).status_code == 403   # lecture seule : pas de PUT


def test_full_scope_and_node_restriction(world):
    w = world
    r = make(w, name="écriture", scope="full", nodes=[w["a"]])
    assert r.status_code == 200
    h = {"Authorization": "Bearer " + r.json()["key"]}
    assert {n["id"] for n in client.get("/api/nodes", headers=h).json()} == {w["a"]}      # seulement le nœud choisi
    assert client.get(f"/api/nodes/{w['b']}", headers=h).status_code == 404
    up = client.put(f"/api/nodes/{w['a']}", headers=h, json={"name": "Alpha 2"})
    assert up.status_code == 200
    log = client.get(f"/api/nodes/{w['a']}/audit", headers=w["kay"]).text
    assert "clé « écriture »" in log                                                       # le journal dit que c'est la clé
    client.delete(f"/api/keys/{r.json()['item']['id']}", headers=w["kay"])


def test_losing_the_ai_right_or_the_account_right_stops_the_key(world):
    w = world
    h = {"Authorization": "Bearer " + w["key"]}
    db.run("UPDATE node_members SET role='viewer' WHERE node_id=? AND user_id=?", (w["a"], w["ids"]["kay"]))   # plus propriétaire de Alpha
    assert {n["id"] for n in client.get("/api/nodes", headers=h).json()} == {w["b"]}
    db.run("UPDATE node_members SET role='owner' WHERE node_id=? AND user_id=?", (w["a"], w["ids"]["kay"]))
    client.put(f"/api/users/{w['ids']['kay']}", headers=w["root"], json={"canCreateKeys": False})
    assert client.get("/api/nodes", headers=h).status_code == 403
    client.put(f"/api/users/{w['ids']['kay']}", headers=w["root"], json={"canCreateKeys": True})
    assert client.get("/api/nodes", headers=h).status_code == 200


def test_expired_revoked_and_unknown_keys_are_refused(world):
    w = world
    h = {"Authorization": "Bearer " + w["key"]}
    db.run("UPDATE api_keys SET expires_at=? WHERE id=?", (time.time() - 5, w["kid"]))
    assert client.get("/api/nodes", headers=h).status_code == 401
    db.run("UPDATE api_keys SET expires_at=NULL WHERE id=?", (w["kid"],))
    assert client.get("/api/nodes", headers=h).status_code == 200
    assert client.get("/api/nodes", headers={"Authorization": "Bearer ark_inconnue"}).status_code == 401
    assert client.delete(f"/api/keys/{w['kid']}", headers=w["lou"]).status_code == 404     # pas la clé de quelqu'un d'autre
    assert client.delete(f"/api/keys/{w['kid']}", headers=w["kay"]).status_code == 200
    assert client.get("/api/nodes", headers=h).status_code == 401


def test_removing_two_factor_revokes_every_key(world):
    w = world
    k = make(w).json()["key"]
    assert client.post(f"/api/users/{w['ids']['kay']}/2fa/reset", headers=w["root"]).status_code == 200
    assert client.get("/api/nodes", headers={"Authorization": "Bearer " + k}).status_code == 401
    assert client.get("/api/keys", headers=w["kay"]).status_code == 401 or client.get("/api/keys", headers=login("kay")).json()["keys"] == []


def test_custom_rights_are_an_intersection_with_the_person(world):
    w = world
    db.run("UPDATE users SET totp_enabled=0, totp_secret=NULL WHERE username='kay'")      # le test précédent a réinitialisé la 2FA et fermé les sessions
    w["kay"] = login("kay")
    db.run("UPDATE users SET totp_enabled=1, totp_secret=?, totp_last_step=0 WHERE username='kay'", (enc(w["secret"]),))
    assert make(w, scope="custom", caps=[]).status_code == 422                              # rien de coché
    assert make(w, scope="full", caps=["sites.view"]).status_code == 422                    # des droits précis seulement en « personnalisée »
    r = make(w, name="membres", scope="custom", caps=["node.members.view"], nodes=[w["a"]])
    assert r.status_code == 200 and r.json()["item"]["scope"] == "custom" and r.json()["item"]["readOnly"] is True   # tout en lecture : GET seulement
    h = {"Authorization": "Bearer " + r.json()["key"]}
    assert client.get(f"/api/nodes/{w['a']}/members", headers=h).status_code == 200        # le droit coché
    assert client.get(f"/api/nodes/{w['a']}/audit", headers=h).status_code == 403           # pas coché : refusé, alors que la personne l'a
    assert client.get(f"/api/nodes/{w['a']}/audit", headers=w["kay"]).status_code == 200
    assert client.put(f"/api/nodes/{w['a']}", headers=h, json={"name": "X"}).status_code == 403
    r = make(w, name="réglages", scope="custom", caps=["node.settings"], nodes=[w["a"]])   # un droit d'écriture : la clé peut écrire, mais seulement cela
    h = {"Authorization": "Bearer " + r.json()["key"]}
    assert r.json()["item"]["readOnly"] is False
    assert client.put(f"/api/nodes/{w['a']}", headers=h, json={"name": "Alpha 3"}).status_code == 200
    assert client.get(f"/api/nodes/{w['a']}/members", headers=h).status_code == 403
    assert client.get("/api/rights/catalog", headers=w["kay"]).json()["readOnly"]


def test_guessing_keys_locks_the_address(world):
    from app import auth
    w = world
    try:
        auth._attempts.clear()
        for _ in range(4):
            assert client.get("/api/nodes", headers={"Authorization": "Bearer ark_devine"}).status_code == 401
        r = client.get("/api/nodes", headers={"Authorization": "Bearer ark_devine"})
        assert r.status_code == 429 and "Retry-After" in r.headers                          # verrou : même une bonne clé attend
    finally:
        auth._attempts.clear()

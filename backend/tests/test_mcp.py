"""Serveur MCP : protocole, search dans l'API, call et batch rejoués avec la même clé (mêmes droits, mêmes refus)."""
import json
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
    assert r.status_code == 200, r.text
    return {"Authorization": "Bearer " + r.json()["access_token"]}


@pytest.fixture(scope="module")
def world():
    root = login("root", "admin-password-1")
    assert client.post("/api/users", headers=root, json={"username": "mia", "password": PW, "canCreateKeys": True}).status_code == 200
    uid = db.one("SELECT id FROM users WHERE username='mia'")["id"]
    mia = login("mia")
    nids = []
    for name in ("Un", "Deux"):
        nid = str(uuid.uuid4())
        db.run("INSERT INTO nodes(id,name,kind,created_at) VALUES(?,?,?,?)", (nid, name, "remote", db.now()))
        db.run("INSERT INTO node_members(node_id,user_id,role,created_at) VALUES(?,?, 'owner', ?)", (nid, uid, db.now()))
        nids.append(nid)
    secret = pyotp.random_base32()
    db.run("UPDATE users SET totp_enabled=1, totp_secret=?, totp_last_step=0 WHERE username='mia'", (enc(secret),))

    def key(scope):
        db.run("UPDATE users SET totp_last_step=0 WHERE username='mia'")
        r = client.post("/api/keys", headers=mia, json={"name": scope, "scope": scope, "days": 30, "code": pyotp.TOTP(secret).now()})
        assert r.status_code == 200, r.text
        return {"Authorization": "Bearer " + r.json()["key"]}
    yield {"read": key("read"), "full": key("full"), "nids": nids, "mia": mia}
    db.run("DELETE FROM api_keys")
    db.run("DELETE FROM nodes WHERE kind='remote'")


def rpc(h, method, params=None, rid=1):
    r = client.post("/api/mcp", headers=h, json={"jsonrpc": "2.0", "id": rid, "method": method, "params": params or {}})
    return r


def tool(h, name, **args):
    r = rpc(h, "tools/call", {"name": name, "arguments": args}).json()["result"]
    return r["isError"], r["content"][0]["text"]


def test_protocol_and_auth(world):
    h = world["read"]
    r = rpc(h, "initialize", {"protocolVersion": "2025-06-18"}).json()["result"]
    assert r["protocolVersion"] == "2025-06-18" and r["serverInfo"]["name"] == "armadok" and "tools" in r["capabilities"]
    assert {t["name"] for t in rpc(h, "tools/list").json()["result"]["tools"]} == {"search", "call", "batch"}
    assert client.post("/api/mcp", headers=h, json={"jsonrpc": "2.0", "method": "notifications/initialized"}).status_code == 202
    assert rpc(h, "nope").json()["error"]["code"] == -32601
    assert client.post("/api/mcp", json={}).status_code == 401                              # sans clé
    assert client.post("/api/mcp", headers=world["mia"], json={"jsonrpc": "2.0", "id": 1, "method": "ping"}).status_code == 401   # une session ordinaire n'est pas une clé
    assert client.get("/api/mcp", headers=h).status_code == 405


def test_search_finds_routes_and_hides_what_the_key_cannot_use(world):
    err, text = tool(world["full"], "search", query="bannir une adresse")
    assert not err and "POST /api/obs/bans" in text
    assert "/api/auth/" not in text and "/api/keys" not in text                             # chemins fermés aux clés : invisibles
    err, text = tool(world["read"], "search", query="bannir adresse")
    assert "POST /api/obs/bans" not in text and "GET /api/obs/bans" in text                 # lecture seule : seulement les GET
    assert "Familles de routes" in tool(world["full"], "search")[1]


def test_call_uses_the_same_rights_as_the_key(world):
    n1, n2 = world["nids"]
    err, text = tool(world["read"], "call", method="GET", path="/api/nodes")
    assert not err and {n["id"] for n in json.loads(text)} == {n1, n2}
    err, text = tool(world["read"], "call", method="PUT", path=f"/api/nodes/{n1}", body={"name": "X"})
    assert err and "lecture seule" in text                                                  # refusé par la clé, pas par le serveur MCP
    err, text = tool(world["full"], "call", method="PUT", path=f"/api/nodes/{n1}", body={"name": "Un bis"})
    assert not err
    err, text = tool(world["full"], "call", method="GET", path="/api/auth/me")
    assert err and "compte" in text
    err, text = tool(world["full"], "call", method="GET", path="/api/events")
    assert err and "pas appelable" in text
    assert tool(world["full"], "call", method="GET", path="/api/../etc/passwd")[0]
    assert tool(world["full"], "call", method="GET", path="http://exemple.fr/x")[0]
    err, text = tool(world["full"], "call", method="GET", path="/api/nodes/inconnu")
    assert err and text.startswith("Erreur 404")


def test_batch_chains_calls_and_loops_on_a_list(world):
    steps = [{"as": "nodes", "method": "GET", "path": "/api/nodes", "pick": ["id", "name"]},
             {"as": "details", "method": "GET", "path": "/api/nodes/${item.id}", "for_each": "nodes", "pick": ["name"]}]
    err, text = tool(world["read"], "batch", steps=steps)
    out = json.loads(text)
    assert not err and out["etapes"][1]["appels"] == 2 and {d["name"] for d in out["etapes"][1]["resultat"]} >= {"Deux"}
    err, text = tool(world["read"], "batch", steps=[{"method": "GET", "path": "/api/nodes/${nope.id}"}])
    assert err and "référence introuvable" in text
    err, text = tool(world["read"], "batch", steps=[{"method": "GET", "path": "/api/nodes"}, {"method": "DELETE", "path": f"/api/nodes/{world['nids'][0]}"}])
    assert err and "lecture seule" in text and "arret" in text                              # s'arrête à la première erreur
    assert tool(world["read"], "batch", steps=[])[0]

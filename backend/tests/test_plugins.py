"""Plugins Traefik : configuration statique guidée, placement sur tous les sites, CrowdSec pour les bannissements, Sablier pour la veille."""
import json
import struct
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import bans, caps, crowdsec_ops, db, traefik_plugins as tp
from app.config import settings
from app.main import app
from app.traefik_store import StoreError

client = TestClient(app)

COMPOSE = """services:
  traefik:
    image: traefik:v3.7
    # la configuration de démarrage
    command:
      - "--log.level=INFO"
      - "--entrypoints.web.address=:80"
      - "--entrypoints.websecure.address=:443"
      - "--experimental.plugins.bouncer.version=v1.0.0"
    volumes:
      - "./traefik-dynamic:/etc/traefik/dynamic"
"""


@pytest.fixture()
def root():
    tok = client.post("/api/auth/login", json={"username": "root", "password": "admin-password-1"}).json()["access_token"]
    nid = db.one("SELECT id FROM nodes WHERE kind='local'")["id"]
    yield {"Authorization": f"Bearer {tok}", "X-Node": nid}, nid
    db.run("DELETE FROM node_plugin_settings WHERE node_id=?", (nid,))
    db.run("DELETE FROM crowdsec_pushed WHERE node_id=?", (nid,))
    db.run("DELETE FROM ip_bans WHERE node_id=?", (nid,))


def test_flags_and_entrypoints():
    f = tp.flags_of("traefik --entrypoints.web.address=:80 --entryPoints.websecure.address=:443 --entrypoints.traefik.address=:8080 "
                    "--entrypoints.websecure.http.middlewares=crowdsec@file,geo@file --api.insecure")
    assert tp.entrypoints(f) == ["web", "websecure"]                                    # jamais l'entrypoint interne
    assert tp.global_middlewares(f) == {"crowdsec": ["websecure"], "geo": ["websecure"]}
    assert f["api.insecure"] == "true"


def test_edit_compose_sets_replaces_and_removes_flags():
    out = tp.edit_compose(COMPOSE, "traefik", tp.static_flags("crowdsec"), "./plugins-storage:/plugins-storage")
    assert "# la configuration de démarrage" in out                                    # commentaires gardés
    assert "--experimental.plugins.bouncer.modulename=github.com/maxlerebourg/crowdsec-bouncer-traefik-plugin" in out
    assert "--experimental.plugins.bouncer.version=v1.8.2" in out and "v1.0.0" not in out   # version remplacée, pas doublée
    assert out.count("./plugins-storage:/plugins-storage") == 1
    again = tp.edit_compose(out, "traefik", tp.static_flags("crowdsec"), "./plugins-storage:/plugins-storage")
    assert again == out                                                                 # idempotent
    gone = tp.edit_compose(out, "traefik", {k: None for k in tp.static_flags("crowdsec")})
    assert "experimental.plugins.bouncer" not in gone and "--log.level=INFO" in gone
    geo = tp.edit_compose(COMPOSE, "traefik", tp.static_flags("geoblock"))
    assert "--experimental.plugins.geoblock.settings.useunsafe=true" in geo
    with pytest.raises(tp.PluginError):
        tp.edit_compose("services:\n  traefik:\n    command: --log.level=INFO\n", "traefik", tp.static_flags("crowdsec"))
    with pytest.raises(tp.PluginError):
        tp.edit_compose(COMPOSE, "autre", tp.static_flags("crowdsec"))


def test_snippet_for_manual_install():
    s = tp.snippet("geoblock")
    assert "--experimental.plugins.geoblock.version=v1.2.1" in s["command"] and "useUnsafe: true" in s["yaml"]


def test_catalog_is_closed_and_pinned():
    for pid, p in tp.CATALOG.items():
        assert p["module"].startswith("github.com/") and p["version"].startswith("v"), pid
    assert "node.plugins" in caps.MFA_SENSITIVE and "node.plugins" in caps.GUEST_FORBIDDEN


# ------------------------------------------------------------------ cscli : seulement trois commandes, arguments vérifiés
class FakeDocker:
    def __init__(self, image="crowdsecurity/crowdsec:v1.8.2", running=True, out=b"", code=0):
        self.image, self.running, self.out, self.code, self.cmds = image, running, out, code, []

    def __call__(self, method, path, *a, **k):
        if path.startswith("/containers/") and path.endswith("/json"):
            return {"Id": "abc", "Config": {"Image": self.image}, "State": {"Running": self.running}}
        if path.endswith("/exec"):
            self.cmds.append(k["body"]["Cmd"])
            return {"Id": "e1"}
        if path.endswith("/start"):
            return struct.pack(">BxxxI", 1, len(self.out)) + self.out
        if path.startswith("/exec/") and path.endswith("/json"):
            return {"ExitCode": self.code}
        raise AssertionError(path)


def test_cscli_commands_are_fixed(monkeypatch):
    fake = FakeDocker()
    monkeypatch.setattr(crowdsec_ops.api, "request", fake)
    crowdsec_ops.d_crowdsec({"container": "crowdsec", "action": "add", "ip": "45.66.77.88", "duration": "3600s", "reason": "test; rm -rf /"})
    crowdsec_ops.d_crowdsec({"container": "crowdsec", "action": "delete", "ip": "45.66.0.0/16"})
    assert fake.cmds[0][:5] == ["cscli", "decisions", "add", "--ip", "45.66.77.88"] and ";" not in " ".join(fake.cmds[0])
    assert fake.cmds[1] == ["cscli", "decisions", "delete", "--range", "45.66.0.0/16"]
    for bad in ({"action": "add", "ip": "pas une ip", "duration": "1h"}, {"action": "add", "ip": "1.2.3.4", "duration": "1h; ls"}, {"action": "sh"}):
        with pytest.raises(StoreError):
            crowdsec_ops.d_crowdsec({"container": "crowdsec", **bad})
    with pytest.raises(StoreError):
        crowdsec_ops.d_crowdsec({"container": "../x", "action": "list"})
    monkeypatch.setattr(crowdsec_ops.api, "request", FakeDocker(image="alpine:3"))
    with pytest.raises(StoreError) as e:
        crowdsec_ops.d_crowdsec({"container": "crowdsec", "action": "list"})
    assert e.value.status == 409                                                          # jamais ailleurs que dans CrowdSec


def test_cscli_list_is_parsed(monkeypatch):
    out = json.dumps([{"scenario": "crowdsecurity/http-probing", "source": {"cn": "FR"}, "decisions": [{"id": 7, "value": "1.2.3.4", "scope": "Ip", "type": "ban", "origin": "crowdsec", "duration": "3h"}]}]).encode()
    monkeypatch.setattr(crowdsec_ops.api, "request", FakeDocker(out=out))
    r = crowdsec_ops.d_crowdsec({"container": "crowdsec", "action": "list"})
    assert r["decisions"] == [{"id": 7, "value": "1.2.3.4", "scope": "Ip", "type": "ban", "origin": "crowdsec", "scenario": "crowdsecurity/http-probing", "duration": "3h", "country": "FR"}]
    assert crowdsec_ops.image_repo("crowdsecurity/crowdsec:v1.8.2@sha256:ab") == "crowdsecurity/crowdsec"
    assert crowdsec_ops.image_repo("ghcr.io:5000/crowdsecurity/crowdsec") == "ghcr.io:5000/crowdsecurity/crowdsec"


# ------------------------------------------------------------------ bannissements confiés à CrowdSec
def test_bans_go_to_crowdsec_when_enabled(root, monkeypatch):
    h, nid = root
    calls = []
    monkeypatch.setattr(tp, "node_op", lambda node, op, a=None: calls.append((op, dict(a or {}))) or {"ok": True})
    tp.set_setting(nid, "crowdsec", {"bans": True, "container": "crowdsec"})
    b = client.post("/api/obs/bans", headers=h, json={"ip": "45.66.77.88", "hours": 2, "reason": "scan"})
    assert b.status_code == 200, b.text
    add = [a for op, a in calls if op == "d_crowdsec" and a["action"] == "add"]
    assert add and add[0]["ip"] == "45.66.77.88" and add[0]["duration"].endswith("s") and add[0]["reason"] == "scan"
    assert not (Path(settings.dynamic_dir) / bans.FILE).exists() or "45.66.77.88" not in (Path(settings.dynamic_dir) / bans.FILE).read_text()
    calls.clear()
    assert client.put(f"/api/obs/bans/{b.json()['id']}", headers=h, json={"hours": None}).status_code == 200   # définitif : décision remplacée
    assert [a["action"] for op, a in calls if op == "d_crowdsec"] == ["delete", "add"] and calls[-1][1]["duration"] == bans.PERMANENT
    calls.clear()
    assert client.delete(f"/api/obs/bans/{b.json()['id']}", headers=h).status_code == 200
    assert [(a["action"], a["ip"]) for op, a in calls if op == "d_crowdsec"] == [("delete", "45.66.77.88")]
    assert not db.rows("SELECT * FROM crowdsec_pushed WHERE node_id=?", (nid,))


def test_crowdsec_failure_does_not_pretend_to_ban(root, monkeypatch):
    h, nid = root

    def boom(node, op, a=None):
        raise StoreError("Le conteneur CrowdSec « crowdsec » est arrêté", 409)
    monkeypatch.setattr(tp, "node_op", boom)
    tp.set_setting(nid, "crowdsec", {"bans": True, "container": "crowdsec"})
    r = client.post("/api/obs/bans", headers=h, json={"ip": "45.66.77.89", "hours": 2})
    assert r.status_code >= 400 and not db.one("SELECT 1 FROM ip_bans WHERE node_id=? AND ip=?", (nid, "45.66.77.89"))


def test_back_to_file_rewrites_the_rule(root, monkeypatch):
    h, nid = root
    monkeypatch.setattr(tp, "node_op", lambda node, op, a=None: {"ok": True})
    tp.set_setting(nid, "crowdsec", {"bans": True, "container": "crowdsec"})
    assert client.post("/api/obs/bans", headers=h, json={"ip": "45.66.77.90", "hours": 2}).status_code == 200
    tp.set_setting(nid, "crowdsec", {"bans": False, "container": "crowdsec"})
    from app.nodes import node_out, store_for
    row = db.one("SELECT * FROM nodes WHERE id=?", (nid,))
    bans.sync(node_out(row), store_for(node_out(row)))
    assert "45.66.77.90" in (Path(settings.dynamic_dir) / bans.FILE).read_text()


def test_lifting_an_armadok_ban_from_crowdsec_is_refused(root, monkeypatch):
    h, nid = root
    monkeypatch.setattr(tp, "node_op", lambda node, op, a=None: {"ok": True})
    tp.set_setting(nid, "crowdsec", {"bans": True, "container": "crowdsec"})
    client.post("/api/obs/bans", headers=h, json={"ip": "45.66.77.91", "hours": 2})
    assert client.post("/api/plugins/crowdsec/lift", headers=h, json={"ip": "45.66.77.91"}).status_code == 409
    assert client.post("/api/plugins/crowdsec/lift", headers=h, json={"ip": "45.66.77.92"}).status_code == 200


# ------------------------------------------------------------------ placement sur tous les sites : jamais un middleware cassé
def test_global_middleware_is_protected(root, monkeypatch):
    h, nid = root
    tp.set_setting(nid, "globals", ["crowdsec"])
    assert client.delete("/api/traefik/item?proto=http&kind=middlewares&name=crowdsec", headers=h).status_code == 409
    r = client.put("/api/traefik/item", headers=h, json={"proto": "http", "kind": "middlewares", "name": "cs2", "oldName": "crowdsec", "spec": {"plugin": {"bouncer": {"enabled": True}}}})
    assert r.status_code == 409


def test_set_global_refuses_an_unloaded_middleware(root, monkeypatch):
    h, nid = root
    client.put("/api/traefik/item", headers=h, json={"proto": "http", "kind": "middlewares", "name": "geo-test", "spec": {"plugin": {"geoblock": {"mode": "block"}}}})
    flags = "traefik --entrypoints.web.address=:80 --entrypoints.websecure.address=:443"
    monkeypatch.setattr(tp, "traefik_info", lambda node: {"found": True, "flags": tp.flags_of(flags), "project": {"dir": "/x", "file": "c.yml", "service": "traefik"}})
    import app.traefik_live as live
    monkeypatch.setattr(live, "live_status", lambda node: {"available": True, "middlewares": {"geo-test@file": {"status": "disabled", "error": ["plugin: unknown plugin type: geoblock"]}}})
    r = client.post("/api/plugins/global", headers=h, json={"middleware": "geo-test", "on": True})
    assert r.status_code == 409 and "tous les sites" in r.json()["detail"]
    monkeypatch.setattr(live, "live_status", lambda node: {"available": False})
    assert client.post("/api/plugins/global", headers=h, json={"middleware": "geo-test", "on": True}).status_code == 428   # rien pour vérifier : il faut confirmer
    seen = {}
    monkeypatch.setattr(tp, "apply_static", lambda ctx, changes, volume, what: seen.update(changes) or {"changed": True})
    monkeypatch.setattr(live, "live_status", lambda node: {"available": True, "middlewares": {"geo-test@file": {"status": "enabled"}}})
    assert client.post("/api/plugins/global", headers=h, json={"middleware": "geo-test", "on": True}).status_code == 200
    assert seen == {"entrypoints.web.http.middlewares": "to-all-sites@file", "entrypoints.websecure.http.middlewares": "to-all-sites@file"}
    tp.set_setting(nid, "globals", [])
    client.delete("/api/traefik/item?proto=http&kind=middlewares&name=to-all-sites", headers=h)
    client.delete("/api/traefik/item?proto=http&kind=middlewares&name=geo-test", headers=h)


def test_all_sites_chain_moves_existing_then_changes_without_restart(root, monkeypatch):
    """Première fois : les middlewares déjà placés passent dans la chaîne (une relance). Ensuite : ordre, ajout, retrait à chaud."""
    h, nid = root
    for n in ("ban-a", "hdr-b", "new-c"):
        client.put("/api/traefik/item", headers=h, json={"proto": "http", "kind": "middlewares", "name": n, "spec": {"headers": {"customResponseHeaders": {"X-T": n}}}})
    state = {"flags": "traefik --entrypoints.web.address=:80 --entrypoints.websecure.address=:443 --entrypoints.traefik.address=:8080"
                      " --entrypoints.web.http.middlewares=ban-a@file,hdr-b@file --entrypoints.websecure.http.middlewares=ban-a@file,hdr-b@file"}
    monkeypatch.setattr(tp, "traefik_info", lambda node: {"found": True, "flags": tp.flags_of(state["flags"]), "project": {"dir": "/x", "file": "c.yml", "service": "traefik"}})
    import app.traefik_live as live
    monkeypatch.setattr(live, "live_status", lambda node: {"available": True, "middlewares": {f"{n}@file": {"status": "enabled"} for n in ("ban-a", "hdr-b", "new-c")}})
    restarts = []

    def fake_static(ctx, changes, volume, what):
        restarts.append(changes)
        state["flags"] = "traefik --entrypoints.web.address=:80 --entrypoints.websecure.address=:443 --entrypoints.traefik.address=:8080 " + " ".join(f"--{k}={v}" for k, v in changes.items())
        return {"changed": True, "job": None}
    monkeypatch.setattr(tp, "apply_static", fake_static)
    st = client.get("/api/plugins", headers=h).json()
    assert st["allSites"]["middlewares"] == ["ban-a@file", "hdr-b@file"] and not st["allSites"]["hot"]
    r = client.put("/api/plugins/global", headers=h, json={"middlewares": ["hdr-b", "ban-a"]})
    assert r.status_code == 200 and r.json()["hot"] is False
    assert restarts == [{"entrypoints.web.http.middlewares": "to-all-sites@file", "entrypoints.websecure.http.middlewares": "to-all-sites@file"}]
    st = client.get("/api/plugins", headers=h).json()
    assert st["allSites"] == {"middlewares": ["hdr-b@file", "ban-a@file"], "chain": "to-all-sites", "hot": True, "max": tp.MAX_GLOBALS}
    # ensuite : à chaud
    r = client.put("/api/plugins/global", headers=h, json={"middlewares": ["new-c", "hdr-b"]})
    assert r.status_code == 200 and r.json()["hot"] is True and len(restarts) == 1
    assert client.get("/api/plugins", headers=h).json()["allSites"]["middlewares"] == ["new-c@file", "hdr-b@file"]
    assert client.post("/api/plugins/global", headers=h, json={"middleware": "ban-a", "on": True}).json()["hot"] is True
    assert client.get("/api/plugins", headers=h).json()["allSites"]["middlewares"] == ["new-c@file", "hdr-b@file", "ban-a@file"]
    # protégés tant qu'ils sont dans la chaîne ; la chaîne elle-même aussi
    assert client.delete("/api/traefik/item?proto=http&kind=middlewares&name=new-c", headers=h).status_code == 409
    assert client.delete("/api/traefik/item?proto=http&kind=middlewares&name=to-all-sites", headers=h).status_code == 409
    assert client.put("/api/plugins/global", headers=h, json={"middlewares": ["ghost"]}).status_code in (404, 409, 428)
    assert client.put("/api/plugins/global", headers=h, json={"middlewares": ["x@docker"]}).status_code == 422
    assert client.put("/api/plugins/global", headers=h, json={"middlewares": ["hdr-b", "hdr-b@file"]}).status_code == 422
    assert client.put("/api/plugins/global", headers=h, json={"middlewares": []}).json()["hot"] is True
    assert client.get("/api/plugins", headers=h).json()["allSites"]["middlewares"] == []
    tp.set_setting(nid, "globals", [])
    for n in ("ban-a", "hdr-b", "new-c", "to-all-sites"):
        client.delete(f"/api/traefik/item?proto=http&kind=middlewares&name={n}", headers=h)


def test_plugin_rights(root):
    h, nid = root
    assert client.get("/api/plugins", headers=h).status_code == 200


def test_sablier_names_are_sleeping():
    items = [{"proto": "http", "kind": "middlewares", "name": "nap", "spec": {"plugin": {"sablier": {"names": "blog-web, blog-db", "sablierUrl": "http://sablier:10000"}}}},
             {"proto": "http", "kind": "middlewares", "name": "other", "spec": {"headers": {}}}]
    assert tp.sleeping_names(items) == {"blog-web", "blog-db"}


def test_install_writes_compose_then_restarts_traefik(root, monkeypatch):
    h, nid = root
    calls = []
    files = {"docker-compose.yml": COMPOSE}

    def fake(node, op, a=None):
        a = dict(a or {})
        calls.append((op, a))
        if op == "d_container":
            return {"name": "traefik", "image": "traefik:v3.7", "state": "running", "command": "traefik --entrypoints.web.address=:80", "mounts": [], "networks": {"proxy": {}},
                    "labels": {"com.docker.compose.project.working_dir": "/srv/traefik", "com.docker.compose.project.config_files": "/srv/traefik/docker-compose.yml", "com.docker.compose.service": "traefik"}}
        if op == "p_project":
            return {"path": "/srv/traefik", "name": "traefik", "composeProject": "traefik", "services": [], "error": "", "file": "docker-compose.yml"}
        if op == "p_read":
            return {"content": files[a["rel"]], "hash": "h1"}
        if op == "p_write":
            files[a["rel"]] = a["content"]
            return {"ok": True}
        if op == "p_compose":
            return {"job": "j1", "label": "compose up"}
        return {"ok": True}
    monkeypatch.setattr(tp, "node_op", fake)
    import app.routes_projects as rp
    monkeypatch.setattr(rp, "run", lambda ctx, op, a=None: fake(None, op, a))
    r = client.post("/api/plugins/fail2ban/install", headers=h)
    assert r.status_code == 200, r.text
    assert r.json()["job"] == "j1" and r.json()["projectId"]
    assert "--experimental.plugins.fail2ban.modulename=github.com/tomMoulard/fail2ban" in files["docker-compose.yml"] and "/plugins-storage" in files["docker-compose.yml"]
    ops = [op for op, _ in calls]
    assert ops.index("p_write") < ops.index("p_compose")                                # écrit, puis relance
    compose = next(a for op, a in calls if op == "p_compose")
    assert compose["action"] == "up" and compose["services"] == ["traefik"]
    assert ("p_mkdir", {"dir": "/srv/traefik", "rel": "plugins-storage"}) in calls
    db.run("DELETE FROM projects WHERE node_id=? AND path=?", (nid, "/srv/traefik"))


def test_absent_middleware_means_plugin_not_loaded(root, monkeypatch):
    h, nid = root
    client.put("/api/traefik/item", headers=h, json={"proto": "http", "kind": "middlewares", "name": "f2b-test", "spec": {"plugin": {"fail2ban": {"rules": {"enabled": True}}}}})
    flags = "traefik --entrypoints.web.address=:80 --experimental.plugins.fail2ban.modulename=github.com/tomMoulard/fail2ban --experimental.plugins.fail2ban.version=v0.9.0"
    monkeypatch.setattr(tp, "traefik_info", lambda node: {"found": True, "flags": tp.flags_of(flags), "project": None, "imageVersion": "v3.7"})
    from app.nodes import node_out, store_for
    row = node_out(db.one("SELECT * FROM nodes WHERE id=?", (nid,)))
    st = tp.state(row, store_for(row), live={"available": True, "version": "3.7.1", "middlewares": {}})   # Traefik l'écarte en silence
    f2b = next(p for p in st["plugins"] if p["id"] == "fail2ban")
    assert f2b["declared"] and f2b["loaded"] == "error" and "ne connaît pas" in f2b["problem"]
    st = tp.state(row, store_for(row), live={"available": True, "version": "3.7.1", "middlewares": {"f2b-test@file": {"status": "enabled", "plugins": ["fail2ban"]}}})
    assert next(p for p in st["plugins"] if p["id"] == "fail2ban")["loaded"] == "yes"
    geo = next(p for p in tp.state(row, store_for(row), live={"available": True, "version": "3.4.0", "middlewares": {}})["plugins"] if p["id"] == "geoblock")
    assert geo["tooOld"]                                                                  # le blocage par pays demande Traefik 3.5
    client.delete("/api/traefik/item?proto=http&kind=middlewares&name=f2b-test", headers=h)


def test_global_middleware_shows_as_used_and_cannot_be_paused(root):
    h, nid = root
    client.put("/api/traefik/item", headers=h, json={"proto": "http", "kind": "middlewares", "name": "banip-test", "spec": {"plugin": {"bouncer": {"enabled": True}}}})
    tp.set_setting(nid, "globals", ["banip-test"])
    ov = client.get("/api/traefik/overview", headers=h).json()
    it = next(i for i in ov["items"] if i["id"] == "http/middlewares/banip-test")
    assert it.get("global") is True
    assert not any(i.get("item") == "http/middlewares/banip-test" and "jamais utilisé" in i["message"] for i in ov["issues"])
    r = client.post("/api/traefik/toggle", headers=h, json={"ids": ["http/middlewares/banip-test"], "enable": False})
    assert r.status_code == 409 and "tous les sites" in r.json()["detail"]
    tp.set_setting(nid, "globals", [])
    client.delete("/api/traefik/item?proto=http&kind=middlewares&name=banip-test", headers=h)


def test_several_crowdsec_decisions_are_lifted_at_once(root, monkeypatch):
    h, nid = root
    calls = []
    monkeypatch.setattr(tp, "node_op", lambda node, op, a=None: calls.append((a or {}).get("ip")) or {"ok": True})
    tp.set_setting(nid, "crowdsec", {"bans": True, "container": "crowdsec"})
    client.post("/api/obs/bans", headers=h, json={"ip": "45.66.77.93", "hours": 2})
    calls.clear()
    r = client.post("/api/plugins/crowdsec/lift", headers=h, json={"ips": ["45.66.77.94", "45.66.77.95", "45.66.77.93", "45.66.77.94"]})
    assert r.status_code == 200 and r.json()["lifted"] == 2 and r.json()["failed"] == 1     # celui d'Armadok est laissé à sa propre liste ; doublon ignoré
    assert calls == ["45.66.77.94", "45.66.77.95"]
    assert client.post("/api/plugins/crowdsec/lift", headers=h, json={}).status_code == 422

"""Installer Prometheus en un clic : projet créé sur les bons réseaux, métriques de Traefik activées (une relance), adresse branchée, étapes déjà faites sautées."""
import pytest
from fastapi.testclient import TestClient

import app.nodes as nodes_mod
import app.project_ops as po
from app import db, prom_setup, traefik_plugins as tp
from app.main import app

client = TestClient(app)

COMPOSE = """services:
  traefik:
    image: traefik:v3.7
    command:
      - "--entrypoints.web.address=:80"
      - "--entrypoints.websecure.address=:443"
      - "--metrics.prometheus.addServicesLabels=false"
"""


@pytest.fixture()
def env(monkeypatch):
    tok = client.post("/api/auth/login", json={"username": "root", "password": "admin-password-1"}).json()["access_token"]
    nid = db.one("SELECT id FROM nodes WHERE kind='local'")["id"]
    old_url = db.one("SELECT prometheus_url FROM nodes WHERE id=?", (nid,))["prometheus_url"]
    db.run("UPDATE nodes SET prometheus_url='' WHERE id=?", (nid,))
    monkeypatch.setattr(nodes_mod, "local_modules", lambda: ("traefik", "docker"))
    monkeypatch.setattr(po, "_self_container", lambda: {"NetworkSettings": {"Networks": {"armadok_default": {}, "proxy": {}}}})
    st = {"files": {"docker-compose.yml": COMPOSE}, "calls": [], "prom": None, "flags": "traefik --entrypoints.web.address=:80 --entrypoints.websecure.address=:443", "taken": set()}

    def fake(node, op, a=None):
        a = dict(a or {})
        st["calls"].append((op, a))
        if op == "d_container":
            if a["id"] == "prometheus":
                if not st["prom"]:
                    raise RuntimeError("absent")
                return st["prom"]
            return {"name": "traefik", "image": "traefik:v3.7", "state": "running", "command": st["flags"], "mounts": [], "networks": {"proxy": {}, "bridge": {}},
                    "labels": {"com.docker.compose.project.working_dir": "/srv/traefik", "com.docker.compose.project.config_files": "/srv/traefik/docker-compose.yml", "com.docker.compose.service": "traefik"}}
        if op == "p_project":
            return {"path": a["dir"], "name": "x", "composeProject": "x", "services": [], "error": "", "file": "docker-compose.yml"}
        if op == "p_info":
            return {"roots": ["/srv"]}
        if op == "p_create":
            if a["name"] in st["taken"]:
                from app.traefik_store import StoreError
                raise StoreError("existe déjà", 409)
            st["created"] = a
            return {"path": f"/srv/{a['name']}"}
        if op == "p_read":
            return {"content": st["files"][a["rel"]], "hash": "h"}
        if op == "p_write":
            st["files"][a["rel"]] = a["content"]
            return {"ok": True}
        if op == "p_compose":
            return {"job": f"job-{a['dir'].rsplit('/', 1)[-1]}"}
        return {"ok": True}
    monkeypatch.setattr(tp, "node_op", fake)
    import app.routes_projects as rp
    monkeypatch.setattr(rp, "run", lambda ctx, op, a=None: fake(None, op, a))
    yield {"Authorization": f"Bearer {tok}", "X-Node": nid}, nid, st
    db.run("UPDATE nodes SET prometheus_url=? WHERE id=?", (old_url, nid))
    db.run("DELETE FROM node_plugin_settings WHERE node_id=?", (nid,))


def test_full_setup_creates_project_enables_metrics_and_links(env):
    h, nid, st = env
    s = client.get("/api/obs/prometheus/setup", headers=h).json()
    assert s["available"] and s["canRun"] and not s["connected"] and not s["dismissed"]
    assert s["steps"] == {"project": {"done": False, "running": False, "existing": False}, "traefik": {"done": False, "restart": True}, "link": {"done": False}}
    assert s["network"] == ["proxy", "armadok_default"]
    st["taken"].add("prometheus")   # un dossier « prometheus » existe déjà : on prend le nom suivant
    r = client.post("/api/obs/prometheus/setup", headers=h, json={})
    assert r.status_code == 200, r.text
    jobs = r.json()["jobs"]
    assert [j["what"] for j in jobs] == ["prometheus", "traefik"] and jobs[0]["job"] == "job-prometheus-armadok" and jobs[0]["projectId"]
    compose = st["created"]["files"]["docker-compose.yml"]
    assert "container_name: prometheus" in compose and "networks: [proxy, armadok_default]" in compose and "ports" not in compose
    assert 'targets: ["traefik:8080"]' in st["created"]["files"]["prometheus.yml"]
    tc = st["files"]["docker-compose.yml"]
    assert "--metrics.prometheus=true" in tc and "--metrics.prometheus.addServicesLabels=true" in tc and "addServicesLabels=false" not in tc   # remplacée, pas doublée
    assert db.one("SELECT prometheus_url FROM nodes WHERE id=?", (nid,))["prometheus_url"] == "http://prometheus:9090"


def test_existing_prometheus_and_metrics_are_reused_without_restart(env):
    h, nid, st = env
    st["prom"] = {"name": "prometheus", "state": "running"}
    st["flags"] += " --metrics.prometheus=true --metrics.prometheus.addEntryPointsLabels=true --metrics.prometheus.addServicesLabels=true"
    s = client.get("/api/obs/prometheus/setup", headers=h).json()
    assert s["steps"]["project"]["existing"] and s["steps"]["traefik"]["done"] and not s["steps"]["link"]["done"]
    r = client.post("/api/obs/prometheus/setup", headers=h, json={})
    assert r.json()["jobs"] == []
    assert not any(op in ("p_create", "p_write", "p_compose") for op, _ in st["calls"])
    assert db.one("SELECT prometheus_url FROM nodes WHERE id=?", (nid,))["prometheus_url"] == "http://prometheus:9090"


def test_offer_can_be_dismissed_for_good(env):
    h, nid, st = env
    assert client.put("/api/obs/prometheus/offer", headers=h, json={"dismissed": True}).json() == {"dismissed": True}
    assert client.get("/api/obs/prometheus/setup", headers=h).json()["dismissed"] is True
    assert client.post("/api/obs/prometheus/setup", headers=h, json={}).status_code == 200   # refusé comme proposition, toujours possible depuis l'aide


def test_not_available_without_docker(env, monkeypatch):
    h, nid, st = env
    monkeypatch.setattr(nodes_mod, "local_modules", lambda: ("traefik",))
    s = client.get("/api/obs/prometheus/setup", headers=h).json()
    assert not s["available"] and "Docker" in s["reason"]
    assert client.post("/api/obs/prometheus/setup", headers=h, json={}).status_code == 409


def test_target_follows_the_metrics_entrypoint():
    t = {"container": "edge", "flags": tp.flags_of("traefik --metrics.prometheus.entrypoint=metrics --entrypoints.metrics.address=:8082")}
    assert prom_setup._target(t) == "edge:8082"
    assert prom_setup._target({"container": "traefik", "flags": {}}) == "traefik:8080"

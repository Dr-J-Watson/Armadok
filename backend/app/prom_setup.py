"""Installer Prometheus pour la surveillance, en un clic : un projet « prometheus » qui lit Traefik, les métriques activées dans la commande de Traefik,
et l'adresse de Prometheus enregistrée dans « Ce nœud ». Chaque étape déjà faite est sautée (un Prometheus existant est réutilisé, Traefik n'est relancé
que s'il n'expose pas encore ses métriques).

Seulement sur le nœud principal (la surveillance Prometheus n'existe que là), avec Docker, et pour un administrateur de la plateforme (le serveur
appellera lui-même l'adresse enregistrée). La proposition peut être refusée pour de bon : elle n'est alors plus montrée, l'aide garde le bouton."""
from . import db
from . import traefik_plugins as tp
from .traefik_plugins import PluginError

IMAGE = "prom/prometheus:v2.55.1"   # la même que le constructeur de piles
CONTAINER = "prometheus"
URL = f"http://{CONTAINER}:9090"
FLAGS = {"metrics.prometheus": "true", "metrics.prometheus.addEntryPointsLabels": "true", "metrics.prometheus.addServicesLabels": "true"}
OFFER = "prometheus_offer"
SKIP_NETS = ("bridge", "host", "none")


def _url(node_id: str) -> str:
    r = db.one("SELECT prometheus_url FROM nodes WHERE id=?", (node_id,))
    return (r["prometheus_url"] if r else "") or ""


def _container(node: dict, name: str) -> dict | None:
    try:
        return tp.node_op(node, "d_container", {"id": name})
    except Exception:  # noqa: BLE001 - absent
        return None


def _metrics_on(flags: dict) -> bool:
    return all((flags.get(k.lower()) or "").lower() == v for k, v in FLAGS.items())


def _target(t: dict) -> str:
    """Où Prometheus lit Traefik : son conteneur, sur le point d'entrée des métriques (« traefik », :8080 par défaut, jamais publié sur l'hôte)."""
    flags = t.get("flags") or {}
    ep = flags.get("metrics.prometheus.entrypoint") or "traefik"
    port = (flags.get(f"entrypoints.{ep}.address") or ":8080").rsplit(":", 1)[-1].split("/")[0] or "8080"
    return f"{t.get('container') or 'traefik'}:{port}"


def _networks(t: dict) -> list[str]:
    """Les réseaux à rejoindre : celui de Traefik (pour le lire) et ceux d'Armadok (pour qu'Armadok puisse l'interroger)."""
    from .project_ops import _self_container
    tn = [n for n in t.get("networks") or [] if n not in SKIP_NETS]
    if not tn:
        raise PluginError("Traefik n'est sur aucun réseau Docker partageable : Prometheus ne pourrait pas le lire", 409)
    me = _self_container() or {}
    mine = [n for n in ((me.get("NetworkSettings") or {}).get("Networks") or {}) if n not in SKIP_NETS]
    first = "proxy" if "proxy" in tn else tn[0]
    return [first, *sorted(n for n in set(mine) if n != first)]


def files(t: dict) -> dict[str, str]:
    nets = _networks(t)
    compose = f"""# Prometheus : garde en mémoire les mesures de Traefik (requêtes, erreurs, lenteur, certificats) pour les graphiques de la Surveillance.
# Créé par Armadok. Rien n'est publié sur la machine : Armadok le lit par le réseau Docker.
services:
  prometheus:
    image: {IMAGE}
    container_name: {CONTAINER}
    restart: unless-stopped
    command:
      - "--config.file=/etc/prometheus/prometheus.yml"
      - "--storage.tsdb.retention.time=15d"
    volumes:
      - ./prometheus.yml:/etc/prometheus/prometheus.yml:ro
      - prometheus-data:/prometheus
    networks: [{', '.join(nets)}]

volumes:
  prometheus-data:

networks:
""" + "".join(f"  {n}:\n    external: true\n" for n in nets)
    conf = f"""# Ce que Prometheus lit, et à quel rythme.
global:
  scrape_interval: 15s

scrape_configs:
  - job_name: traefik
    static_configs:
      - targets: ["{_target(t)}"]
"""
    return {"docker-compose.yml": compose, "prometheus.yml": conf}


def status(ctx) -> dict:
    node = ctx.node
    offer = tp.setting(ctx.id, OFFER, {}) or {}
    url = _url(ctx.id)
    out = {"dismissed": bool(offer.get("dismissed")), "connected": bool(url), "url": url, "available": False, "reason": "", "canRun": bool(ctx.p.is_admin)}
    if node["kind"] != "local":
        return {**out, "reason": "La surveillance par Prometheus n'existe que sur le nœud principal pour l'instant."}
    if "docker" not in (node.get("modules") or []):
        return {**out, "reason": "Ce nœud ne gère pas Docker : Armadok ne peut pas créer le projet Prometheus. L'aide donne les fichiers à poser à la main."}
    t = tp.traefik_info(node)
    if not t.get("found"):
        return {**out, "reason": "Traefik est introuvable sur ce nœud."}
    flags = t.get("flags") or {}
    metrics = _metrics_on(flags)
    prom = _container(node, CONTAINER)
    roots = tp.node_op(node, "p_info", {}).get("roots") or []
    reason = ""
    if not metrics and not t.get("project"):
        reason = "Le Traefik de ce nœud n'est pas un projet Compose dans les dossiers de projets : Armadok ne peut pas activer ses métriques. L'aide donne les lignes à ajouter."
    elif not prom and not roots:
        reason = "Aucun dossier de projets sur ce nœud (PROJECT_ROOTS) : Armadok n'a nulle part où créer le projet Prometheus."
    return {**out, "available": not reason, "reason": reason, "roots": roots, "network": (_networks(t) if not reason else []),
            "steps": {"project": {"done": bool(prom), "running": (prom or {}).get("state") == "running", "existing": bool(prom)},
                      "traefik": {"done": metrics, "restart": not metrics},
                      "link": {"done": url == URL or (bool(url) and bool(prom))}}}


def run(ctx, root: str | None = None) -> dict:
    """Fait ce qui manque, dans l'ordre : le projet Prometheus (créé et lancé), les métriques de Traefik (une relance), l'adresse dans « Ce nœud »."""
    if not ctx.p.is_admin:
        raise PluginError("Seul un administrateur de la plateforme peut brancher Prometheus (le serveur appelle lui-même son adresse)", 403)
    st = status(ctx)
    if not st["available"]:
        raise PluginError(st["reason"] or "Installation impossible sur ce nœud", 409)
    t = tp.traefik_info(ctx.node)
    jobs = []
    if not st["steps"]["project"]["done"]:
        roots = st["roots"]
        base = root if root in roots else (roots[0] if len(roots) == 1 else None)
        if not base:
            raise PluginError("Choisissez le dossier où créer le projet Prometheus", 422)
        made, last = None, None
        for name in ("prometheus", "prometheus-armadok", "prometheus-2"):
            try:
                made = tp.node_op(ctx.node, "p_create", {"name": name, "files": files(t), "root": base})
                break
            except Exception as e:  # noqa: BLE001 - un dossier de ce nom existe déjà : on essaie le suivant
                last = e
                if getattr(e, "status", 409) != 409:
                    raise
        if not made:
            raise last or PluginError("Impossible de créer le projet Prometheus", 409)
        pid = tp._ensure_project(ctx, made["path"])
        job = tp.node_op(ctx.node, "p_compose", {"dir": made["path"], "action": "up", "services": [], "files": []})
        jobs.append({"what": "prometheus", "projectId": pid, "job": job.get("job") if isinstance(job, dict) else None, "path": made["path"]})
    if not st["steps"]["traefik"]["done"]:
        r = tp.apply_static(ctx, FLAGS, None, "métriques Prometheus activées, Traefik relancé")
        jobs.append({"what": "traefik", "projectId": r.get("projectId"), "job": r.get("job")})
    if not st["steps"]["link"]["done"]:
        from .traefik_live import forget
        db.run("UPDATE nodes SET prometheus_url=? WHERE id=?", (URL, ctx.id))
        forget(ctx.id)
    ctx.audit("node.update", "Prometheus installé et branché par l'assistant")
    return {"jobs": jobs, "url": URL}


def set_dismissed(ctx, dismissed: bool) -> dict:
    tp.set_setting(ctx.id, OFFER, {"dismissed": bool(dismissed)})
    return {"dismissed": bool(dismissed)}

"""Plugins Traefik d'un nœud : état, installation guidée, services d'accompagnement, placement sur tous les sites, et CrowdSec pour les bannissements."""
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from . import traefik_plugins as tp
from .nodes import NodeCtx, node_ctx
from .traefik_store import StoreError

router = APIRouter(prefix="/api/plugins", tags=["plugins"])


def _cap(cap: str):
    def dep(ctx: NodeCtx = Depends(node_ctx)) -> NodeCtx:
        ctx.need(cap)
        return ctx
    return dep


def _do(fn, *a):
    try:
        return fn(*a)
    except tp.PluginError as e:
        raise HTTPException(e.status, str(e))
    except StoreError as e:
        raise HTTPException(e.status, str(e))


def _plugin(pid: str) -> str:
    if pid not in tp.CATALOG:
        raise HTTPException(404, "Plugin inconnu")
    return pid


@router.get("")
def plugins_state(ctx: NodeCtx = Depends(_cap("traefik.all"))):
    st = _do(tp.state, ctx.node, ctx.store)
    docker = "docker" in (ctx.node.get("modules") or [])
    return {**st, "canManage": ctx.can("node.plugins"), "docker": docker, "canBans": ctx.can("security.ban")}


@router.post("/{pid}/install")
def install(pid: str, ctx: NodeCtx = Depends(_cap("node.plugins"))):
    return _do(tp.install, ctx, _plugin(pid))


@router.post("/{pid}/uninstall")
def uninstall(pid: str, ctx: NodeCtx = Depends(_cap("node.plugins"))):
    return _do(tp.uninstall, ctx, _plugin(pid))


class CompanionBody(BaseModel):
    kind: str = Field(pattern="^(crowdsec|sablier)$")


@router.post("/companion")
def companion(body: CompanionBody, ctx: NodeCtx = Depends(_cap("node.plugins"))):
    ctx.need("projects.import")
    if "docker" not in (ctx.node.get("modules") or []):
        raise HTTPException(409, "Ce nœud ne gère pas Docker : créez le service à la main")
    return _do(tp.create_companion, ctx, body.kind)


@router.get("/crowdsec/key")
def crowdsec_key(ctx: NodeCtx = Depends(_cap("node.plugins"))):
    return {"key": _do(tp.crowdsec_key, ctx), "lapiHost": "crowdsec:8080"}


class GlobalBody(BaseModel):
    middleware: str = Field(min_length=1, max_length=120, pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
    on: bool
    force: bool = False


@router.post("/global")
def set_global(body: GlobalBody, ctx: NodeCtx = Depends(_cap("node.plugins"))):
    return _do(tp.set_global, ctx, body.middleware, body.on, body.force)


class GlobalOrderBody(BaseModel):
    middlewares: list[str] = Field(max_length=tp.MAX_GLOBALS)
    force: bool = False


@router.put("/global")
def set_global_order(body: GlobalOrderBody, ctx: NodeCtx = Depends(_cap("node.plugins"))):
    """La chaîne complète des middlewares appliqués à tous les sites, dans l'ordre (ajouter, retirer, déplacer en une seule relance)."""
    return _do(tp.set_global_order, ctx, body.middlewares, body.force)


class CrowdsecBansBody(BaseModel):
    on: bool
    container: str | None = Field(default=None, max_length=128, pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")


@router.put("/crowdsec/bans")
def crowdsec_bans(body: CrowdsecBansBody, ctx: NodeCtx = Depends(_cap("node.plugins"))):
    ctx.need("security.ban")
    return _do(tp.set_crowdsec_bans, ctx, body.on, body.container)


@router.get("/crowdsec/decisions")
def crowdsec_decisions(ctx: NodeCtx = Depends(_cap("security.view"))):
    """Les décisions de l'agent CrowdSec (détections locales et bannissements posés par Armadok) : adresses masquées sans le droit de les voir."""
    from .accesslog import mask_ip
    cfg = tp.crowdsec_settings(ctx.id)
    rows = _do(tp.node_op, ctx.node, "d_crowdsec", {"container": cfg["container"], "action": "list"})["decisions"]
    if not ctx.can("security.ips.reveal"):
        rows = [{**r, "value": mask_ip(r["value"].split("/")[0]) if r.get("scope", "").lower() == "ip" else r["value"]} for r in rows]
    return {"decisions": rows, "container": cfg["container"], "canBan": ctx.can("security.ban") and ctx.can("security.ips.reveal")}


class LiftBody(BaseModel):
    ip: str | None = Field(default=None, min_length=2, max_length=60)
    ips: list[str] = Field(default_factory=list, max_length=1000)   # plusieurs décisions d'un coup (sélection dans la liste)


@router.post("/crowdsec/lift")
def crowdsec_lift(body: LiftBody, ctx: NodeCtx = Depends(_cap("security.ban"))):
    """Lève une ou plusieurs décisions de l'agent (détections de CrowdSec) : demande de voir les adresses en clair."""
    ctx.need("security.ips.reveal")
    from . import db
    ips = list(dict.fromkeys([*([body.ip] if body.ip else []), *body.ips]))
    if not ips or any(not 2 <= len(i) <= 60 for i in ips):
        raise HTTPException(422, "Adresse manquante ou invalide")
    if len(ips) == 1 and db.one("SELECT 1 FROM ip_bans WHERE node_id=? AND ip=?", (ctx.id, ips[0])):
        raise HTTPException(409, "C'est un bannissement d'Armadok : levez-le dans la liste des adresses bannies")
    cfg = tp.crowdsec_settings(ctx.id)
    done, failed = [], []
    for ip in ips:
        if db.one("SELECT 1 FROM ip_bans WHERE node_id=? AND ip=?", (ctx.id, ip)):   # un bannissement d'Armadok se lève par sa propre liste
            failed.append(ip)
            continue
        try:
            _do(tp.node_op, ctx.node, "d_crowdsec", {"container": cfg["container"], "action": "delete", "ip": ip})
            done.append(ip)
        except HTTPException:
            if len(ips) == 1:
                raise
            failed.append(ip)
    if done:
        ctx.audit("ip.unban", f"{', '.join(done[:20])}{f' … (+{len(done) - 20})' if len(done) > 20 else ''} (décision{'s' if len(done) > 1 else ''} CrowdSec)")
    return {"ok": True, "lifted": len(done), "failed": len(failed)}


class CountryBody(BaseModel):
    code: str = Field(min_length=2, max_length=2)
    block: bool


@router.post("/geoblock/country")
def geoblock_country(body: CountryBody, ctx: NodeCtx = Depends(_cap("security.ban"))):
    """Bloque un pays dans Traefik (plugin « Blocage par pays » placé sur tous les sites) : demande aussi le droit de modifier les middlewares."""
    ctx.need("middlewares.edit")
    return _do(tp.geoblock_country, ctx, body.code, body.block)

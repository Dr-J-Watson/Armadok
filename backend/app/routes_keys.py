"""Clés d'accès IA de la personne connectée : lister, créer (double authentification exigée), révoquer."""
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from . import apikeys, auth
from . import caps as capmod
from .audit import audit
from .nodes import accessible_nodes
from .perms import Principal

router = APIRouter(prefix="/api/keys", tags=["keys"])


@router.get("")
def list_keys(p: Principal = Depends(auth.current_user)):
    nodes = [{"id": c.id, "name": c.node["name"], "role": c.role} for c in accessible_nodes(p) if "ai.access" in c.caps]
    return {"keys": apikeys.list_keys(p.id), "canCreate": p.can_create_keys, "twoFactor": p.two_factor, "nodes": nodes, "max": apikeys.MAX_KEYS}


class KeyBody(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    scope: str = "read"
    caps: list[str] | None = Field(default=None, max_length=200)   # scope « custom » : les droits choisis un à un
    nodes: list[str] | None = Field(default=None, max_length=200)   # None : tous les nœuds où la personne a le droit « Accès par l'IA »
    days: int | None = Field(default=90, ge=1, le=365)
    code: str = Field(min_length=6, max_length=32)


@router.post("")
def create_key(body: KeyBody, p: Principal = Depends(auth.current_user)):
    if not p.can_create_keys:
        raise HTTPException(403, "Vous n'avez pas le droit de créer des clés d'accès IA : demandez-le à un administrateur")
    if not p.two_factor:
        raise HTTPException(403, "Activez d'abord la double authentification (Mon compte) : elle est exigée pour créer une clé")
    lock = f"key-new:{p.id}"
    auth._check_lock(lock, p.username)
    if not auth._check_second_factor(p.id, body.code):
        auth._fail(lock, p.username)
        raise HTTPException(403, "Code incorrect")
    auth._ok(lock, p.username)
    caps, scope = None, body.scope
    if scope == "custom":
        caps = sorted(capmod.closure(set(body.caps or []) - capmod.OWNER_ONLY - {"ai.access"}))
        if not caps:
            raise HTTPException(422, "Cochez au moins un droit")
        if set(caps) <= capmod.READ_ONLY:
            scope = "read"   # que de la consultation : la clé ne peut rien modifier (requêtes GET seulement), en plus de la liste des droits
    elif body.caps:
        raise HTTPException(422, "Des droits précis ne vont qu'avec la portée « personnalisée »")
    ok = {c.id for c in accessible_nodes(p) if "ai.access" in c.caps}
    if body.nodes is not None:
        if not body.nodes or any(n not in ok for n in body.nodes):
            raise HTTPException(422, "Choisissez au moins un nœud où vous avez le droit « Accès par l'IA »")
        nodes = sorted(set(body.nodes))
    else:
        if not ok:
            raise HTTPException(422, "Vous n'avez le droit « Accès par l'IA » sur aucun nœud : demandez-le à son propriétaire")
        nodes = None
    key, item = apikeys.create(p.id, body.name, scope, nodes, body.days, caps)
    audit(p.username, "key.create", f"{item['name']} · {body.scope}{f" ({len(caps)} droits)" if caps else ""} · {'tous mes nœuds' if nodes is None else len(nodes)} · {f'{body.days} j' if body.days else 'sans expiration'}")
    return {"key": key, "item": item}


@router.delete("/{kid}")
def revoke_key(kid: int, p: Principal = Depends(auth.current_user)):
    name = apikeys.revoke(p.id, kid)
    if name is None:
        raise HTTPException(404, "Clé introuvable")
    audit(p.username, "key.revoke", name)
    return {"ok": True}

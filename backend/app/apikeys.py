"""Clés d'accès IA : un jeton personnel, longue durée, pour brancher Armadok à un assistant (Claude Code, Claude Desktop…).

Principe : une clé n'est QUE la personne qui l'a créée, en plus restreint. Elle passe par la même vérification que la connexion normale (mêmes droits
par nœud, mêmes routes, même journal), puis se voit retirer des choses, jamais ajouter :
 - seulement les nœuds choisis à la création, et seulement ceux où la personne a le droit « Accès par l'IA » (contrôlé à chaque requête) ;
 - en lecture seule, uniquement des requêtes GET ;
 - jamais le compte (connexion, 2FA, clés, utilisateurs), le terminal ni les accès d'urgence ;
 - plus rien si la personne perd le droit de créer des clés, est désactivée ou retire sa double authentification.
Seule l'empreinte (SHA-256) de la clé est conservée : elle se lit une seule fois, à la création."""
import dataclasses
import hashlib
import json
import secrets
import time

from fastapi import HTTPException, Request

from . import db

PREFIX = "ark_"
MAX_KEYS = 10
SCOPES = ("read", "full", "custom")   # custom : droits choisis un à un (stocké « read » s'ils sont tous de lecture)
READ_METHODS = ("GET", "HEAD", "OPTIONS")
POST_OK = ("/api/mcp",)   # le serveur MCP reçoit des POST (JSON-RPC) même pour une clé en lecture seule : chaque appel qu'il rejoue repasse ici avec sa vraie méthode
# Chemins fermés aux clés (préfixes) : tout ce qui touche au compte, aux clés elles-mêmes, aux comptes des autres, au terminal et à l'accès d'urgence.
DENY = ("/api/auth", "/api/keys", "/api/users", "/api/docker/exec", "/api/guest")
DENY_PARTS = ("/emergency",)


def digest(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


def new_key() -> str:
    return PREFIX + secrets.token_urlsafe(32)


def looks_like_key(token: str) -> bool:
    return token.startswith(PREFIX)


def allowed_path(path: str) -> bool:
    return not (any(path == d or path.startswith(d + "/") for d in DENY) or any(x in path for x in DENY_PARTS))


def out(r) -> dict:
    nodes = json.loads(r["nodes"]) if r["nodes"] else None
    caps = json.loads(r["caps"]) if r["caps"] else None
    return {"id": r["id"], "name": r["name"], "prefix": r["prefix"], "scope": "custom" if caps else r["scope"], "readOnly": r["scope"] == "read", "caps": caps, "nodes": nodes, "expiresAt": r["expires_at"],
            "createdAt": r["created_at"], "lastUsed": r["last_used"], "expired": bool(r["expires_at"] and r["expires_at"] < time.time())}


def list_keys(uid: int) -> list[dict]:
    return [out(r) for r in db.rows("SELECT * FROM api_keys WHERE user_id=? AND revoked_at IS NULL ORDER BY created_at DESC", (uid,))]


def create(uid: int, name: str, scope: str, nodes: list[str] | None, days: int | None, caps: list[str] | None = None) -> tuple[str, dict]:
    if scope not in SCOPES:
        raise HTTPException(422, "Portée inconnue")
    if db.one("SELECT COUNT(*) n FROM api_keys WHERE user_id=? AND revoked_at IS NULL", (uid,))["n"] >= MAX_KEYS:
        raise HTTPException(409, f"{MAX_KEYS} clés au plus : révoquez-en une")
    key = new_key()
    now = time.time()
    kid = db.run("INSERT INTO api_keys(user_id, name, prefix, key_hash, scope, nodes, caps, expires_at, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
                 (uid, name.strip()[:60], key[: len(PREFIX) + 4], digest(key), scope, json.dumps(nodes) if nodes is not None else None,
                  json.dumps(sorted(caps)) if caps is not None else None, now + days * 86400 if days else None, now))
    return key, out(db.one("SELECT * FROM api_keys WHERE id=?", (kid,)))


def revoke(uid: int, kid: int) -> str | None:
    r = db.one("SELECT name FROM api_keys WHERE id=? AND user_id=? AND revoked_at IS NULL", (kid, uid))
    if not r:
        return None
    db.run("UPDATE api_keys SET revoked_at=? WHERE id=?", (time.time(), kid))
    return r["name"]


def revoke_all(uid: int) -> int:
    """Double authentification retirée ou réinitialisée : les clés (créées sous cette condition) ne valent plus."""
    n = db.one("SELECT COUNT(*) n FROM api_keys WHERE user_id=? AND revoked_at IS NULL", (uid,))["n"]
    db.run("UPDATE api_keys SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL", (time.time(), uid))
    return n


def authenticate(token: str, request: Request, load):
    """Le Principal de la clé (ou 401/403). `load(uid)` charge le compte (refuse un compte inconnu ou désactivé)."""
    from . import auth
    lock = f"key:{auth._client_ip(request)}"   # essais de clés au hasard : verrou par adresse, comme pour les mots de passe
    auth._check_lock(lock)
    r = db.one("SELECT * FROM api_keys WHERE key_hash=? AND revoked_at IS NULL", (digest(token),))
    if not r or (r["expires_at"] and r["expires_at"] < time.time()):
        auth._fail(lock)
        auth._audit_failed(auth._client_ip(request), "clé d'accès")
        raise HTTPException(401, "Clé d'accès invalide, expirée ou révoquée")
    if not allowed_path(request.url.path):
        raise HTTPException(403, "Une clé d'accès ne peut pas gérer le compte, les clés, le terminal ni les accès d'urgence")
    if r["scope"] == "read" and request.method not in READ_METHODS and request.url.path not in POST_OK:
        raise HTTPException(403, "Cette clé est en lecture seule")
    auth._ok(lock)
    p = load(r["user_id"])
    if not p.can_create_keys or not p.two_factor:   # le droit de créer des clés (et la 2FA qui l'a permis) conditionne leur usage
        raise HTTPException(403, "Le propriétaire de cette clé n'a plus le droit d'en utiliser")
    now = time.time()
    if not r["last_used"] or now - r["last_used"] > 60:
        db.run("UPDATE api_keys SET last_used=? WHERE id=?", (now, r["id"]))
    nodes = json.loads(r["nodes"]) if r["nodes"] else None
    caps = json.loads(r["caps"]) if r["caps"] else None
    return dataclasses.replace(p, key_id=r["id"], key_name=r["name"], key_scope=r["scope"], key_nodes=frozenset(nodes) if nodes is not None else None,
                               key_caps=frozenset(caps) if caps is not None else None)

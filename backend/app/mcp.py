"""Serveur MCP d'Armadok (HTTP, JSON-RPC) : brancher un assistant (Claude Code, Claude Desktop, Cursor…) avec une clé d'accès IA.

Trois outils, qui couvrent TOUTE l'API d'Armadok sans rien dupliquer :
 - search : cherche dans la description de l'API (OpenAPI) ce qu'on peut faire ;
 - call   : un appel à n'importe quelle route de l'API ;
 - batch  : plusieurs appels enchaînés (le résultat d'un appel nourrit les suivants, boucle sur une liste), sans repasser par l'assistant.
Aucun code de l'assistant n'est exécuté ici. Chaque appel est rejoué DANS l'application avec la même clé : mêmes droits par nœud, mêmes refus, même journal
(lecture seule, nœuds choisis, chemins fermés : voir apikeys.py). Une nouvelle fonctionnalité d'Armadok est donc disponible ici sans rien changer."""
import asyncio
import json
import re
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, Request, Response

from . import apikeys, auth
from .perms import Principal

router = APIRouter(tags=["mcp"])

VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")
MAX_OUT = 60_000        # caractères renvoyés à l'assistant par appel
MAX_STEPS = 20
MAX_CALLS = 100
CALL_TIMEOUT = 60
SKIP_PATHS = ("/api/mcp", "/api/events")   # le flux temps réel ne se termine pas ; le serveur MCP ne s'appelle pas lui-même
PATH_OK = re.compile(r"^/api/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$")
METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE")
INSTRUCTIONS = ("Armadok gère Traefik, les domaines DNS, les projets Docker Compose, la surveillance et les bannissements. Tout passe par son API : "
                "commencez par `search` (ex. « bannir une adresse », « sites »), puis `call` ou `batch`. Presque toutes les routes visent un nœud : "
                "passez son identifiant dans `node` (liste : GET /api/nodes). Vous avez les droits de la personne qui a créé la clé, restreints "
                "(nœuds choisis, lecture seule si la clé l'est). Les messages d'erreur sont en français et disent le droit manquant.")


def _tools() -> list[dict]:
    node = {"type": "string", "description": "Identifiant du nœud visé (en-tête X-Node). Sans lui : le premier nœud accessible."}
    return [
        {"name": "search", "description": "Cherche dans l'API d'Armadok les routes qui correspondent (en français ou en anglais). Renvoie méthode, chemin, paramètres et champs du corps. Sans requête : la liste des familles de routes.",
         "inputSchema": {"type": "object", "properties": {"query": {"type": "string"}, "limit": {"type": "integer", "minimum": 1, "maximum": 40, "default": 15}}}},
        {"name": "call", "description": "Appelle une route de l'API d'Armadok avec les droits de la clé. Le résultat JSON est renvoyé (tronqué au-delà de 60 000 caractères : filtrez avec les paramètres de la route).",
         "inputSchema": {"type": "object", "required": ["method", "path"], "properties": {
             "method": {"type": "string", "enum": list(METHODS)}, "path": {"type": "string", "description": "Chemin commençant par /api/, ex. /api/nodes"},
             "query": {"type": "object", "description": "Paramètres d'URL"}, "body": {"description": "Corps JSON"}, "node": node}}},
        {"name": "batch", "description": ("Enchaîne plusieurs appels sans repasser par vous. Chaque étape : {as, method, path, query?, body?, node?, for_each?, pick?}. "
                                           "`as` nomme le résultat ; `${nom.champ.0.autre}` dans path/query/body insère une valeur d'une étape précédente ; "
                                           "`for_each: \"nom\"` répète l'étape pour chaque élément de la liste `nom` (`${item.champ}`) ; `pick: [champs]` ne garde que ces champs. "
                                           "S'arrête à la première erreur. 20 étapes, 100 appels au plus."),
         "inputSchema": {"type": "object", "required": ["steps"], "properties": {"node": node, "steps": {"type": "array", "maxItems": MAX_STEPS, "items": {"type": "object", "required": ["method", "path"], "properties": {
             "as": {"type": "string"}, "method": {"type": "string", "enum": list(METHODS)}, "path": {"type": "string"}, "query": {"type": "object"}, "body": {},
             "node": node, "for_each": {"type": "string"}, "pick": {"type": "array", "items": {"type": "string"}}}}}}}},
    ]


# ------------------------------------------------------------------ appel interne : la même application, la même clé
async def _asgi(app, method: str, path: str, query: dict | None, body, headers: dict, client) -> tuple[int, str, bytes]:
    payload = b"" if body is None else json.dumps(body).encode()
    hdr = [(k.lower().encode(), str(v).encode()) for k, v in headers.items()]
    if body is not None:
        hdr.append((b"content-type", b"application/json"))
    hdr.append((b"content-length", str(len(payload)).encode()))
    qs = urlencode({k: (json.dumps(v) if isinstance(v, (dict, list)) else str(v).lower() if isinstance(v, bool) else v) for k, v in (query or {}).items() if v is not None}, doseq=True)
    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method, "scheme": "http", "path": path, "raw_path": path.encode(),
             "query_string": qs.encode(), "headers": hdr, "client": client, "server": ("armadok", 80), "root_path": ""}
    sent = {"done": False}
    out = {"status": 500, "ctype": "", "body": bytearray()}

    async def receive():
        if not sent["done"]:
            sent["done"] = True
            return {"type": "http.request", "body": payload, "more_body": False}
        await asyncio.sleep(3600)

    async def send(msg):
        if msg["type"] == "http.response.start":
            out["status"] = msg["status"]
            out["ctype"] = next((v.decode() for k, v in msg.get("headers", []) if k.lower() == b"content-type"), "")
        elif msg["type"] == "http.response.body" and len(out["body"]) < MAX_OUT * 4:
            out["body"] += msg.get("body", b"")

    await asyncio.wait_for(app(scope, receive, send), CALL_TIMEOUT)
    return out["status"], out["ctype"], bytes(out["body"])


def _check_target(method: str, path: str) -> str | None:
    if method not in METHODS:
        return "Méthode inconnue"
    if not isinstance(path, str) or not PATH_OK.match(path) or ".." in path or "//" in path:
        return "Chemin invalide : il doit commencer par /api/"
    if any(path == s or path.startswith(s + "/") for s in SKIP_PATHS):
        return "Cette route n'est pas appelable ici"
    if not apikeys.allowed_path(path):
        return "Une clé d'accès ne peut pas gérer le compte, les clés, le terminal ni les accès d'urgence"
    return None


async def _do(request: Request, method: str, path: str, query, body, node: str | None) -> tuple[int, object]:
    bad = _check_target(method, path)
    if bad:
        return 400, {"detail": bad}
    headers = {"authorization": request.headers.get("authorization", "")}
    if node:
        headers["x-node"] = node
    st, ctype, raw = await _asgi(request.app, method, path, query, body, headers, request.client and tuple(request.client))
    if "json" in ctype:
        try:
            return st, json.loads(raw or b"null")
        except ValueError:
            pass
    if ctype.startswith("text/"):
        return st, raw.decode(errors="replace")
    return st, {"binaire": ctype or "inconnu", "octets": len(raw), "note": "contenu non texte : non renvoyé"}


def _text(value) -> str:
    s = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if len(s) > MAX_OUT:
        return s[:MAX_OUT] + f"\n… tronqué ({len(s) - MAX_OUT} caractères de plus) : affinez avec les paramètres de la route (filtre, limite, plage)."
    return s


def _err_text(st: int, data) -> str:
    d = data.get("detail") if isinstance(data, dict) else None
    if isinstance(d, list):   # erreur de validation : champs en cause
        d = "; ".join(f"{'.'.join(str(x) for x in e.get('loc', []) if x not in ('body', 'query'))} : {e.get('msg')}" for e in d[:8])
    return f"Erreur {st} : {d or _text(data)}"


# ------------------------------------------------------------------ search : la description de l'API
_spec: dict = {}


def _ops(request: Request, read_only: bool) -> list[dict]:
    if "ops" not in _spec:
        spec = request.app.openapi()
        schemas = spec.get("components", {}).get("schemas", {})

        def fields(sch, depth=0):
            if not isinstance(sch, dict):
                return []
            if "$ref" in sch and depth < 2:
                return fields(schemas.get(sch["$ref"].rsplit("/", 1)[-1], {}), depth + 1)
            req = set(sch.get("required", []))
            return [f"{k}{'*' if k in req else ''}:{(v.get('type') or ('/'.join(x.get('type', '?') for x in v.get('anyOf', [])) if v.get('anyOf') else 'objet'))}" for k, v in (sch.get("properties") or {}).items()][:30]

        ops = []
        for path, item in spec.get("paths", {}).items():
            for m, op in item.items():
                if m.upper() not in METHODS:
                    continue
                params = [f"{p['name']}{'*' if p.get('required') else ''}({p['in']})" for p in op.get("parameters", [])]
                body = (((op.get("requestBody") or {}).get("content") or {}).get("application/json") or {}).get("schema")
                ops.append({"method": m.upper(), "path": path, "opid": op.get("operationId", ""), "summary": (op.get("summary") or "").strip(), "doc": (op.get("description") or "").strip().split("\n")[0][:240],
                            "params": params, "body": fields(body) if body else [], "tags": op.get("tags", [])})
        _spec["ops"] = ops
    return [o for o in _spec["ops"] if apikeys.allowed_path(o["path"]) and _check_target(o["method"], o["path"].split("{")[0].rstrip("/") or "/api") is None
            and (not read_only or o["method"] == "GET")]


_STOP = {"une", "un", "le", "la", "les", "des", "de", "du", "les", "et", "ou", "the", "a", "to", "of", "pour", "sur", "mes", "mon", "ma"}
_METHOD_WORDS = {"supprim": "DELETE", "delet": "DELETE", "remove": "DELETE", "retir": "DELETE", "cré": "POST", "creer": "POST", "creat": "POST", "ajout": "POST", "add": "POST",
                 "modif": "PUT", "chang": "PUT", "edit": "PUT", "updat": "PUT", "list": "GET", "voir": "GET", "lire": "GET"}
_SYN = (("bann", "ban"), ("adress", "ip"), ("projet", "project"), ("certif", "cert"), ("domaine", "domain"), ("conteneur", "container"), ("surveill", "obs"),
        ("alerte", "alert"), ("règle", "rule"), ("regle", "rule"), ("pays", "geo"), ("utilisateur", "user"), ("membre", "member"), ("sauvegard", "backup"), ("journal", "log"))


def _stem(w: str) -> str:
    """Un mot français (ou anglais) ramené à ce qu'on trouve dans les chemins de l'API : « bannir » → « ban », « projets » → « project »."""
    for k, v in _SYN:
        if w.startswith(k):
            return v
    for k in _METHOD_WORDS:
        if w.startswith(k):
            return k
    return w[:-1] if len(w) > 4 and w.endswith("s") else w


def _search(request: Request, p: Principal, query: str, limit: int) -> str:
    ops = _ops(request, p.key_scope == "read")
    words = [_stem(w) for w in re.split(r"\W+", (query or "").lower()) if len(w) > 1 and w not in _STOP]
    if not words:
        fam: dict[str, int] = {}
        for o in ops:
            seg = o["path"].split("/")[2] if o["path"].count("/") >= 2 else o["path"]
            fam[seg] = fam.get(seg, 0) + 1
        return ("Familles de routes (nombre d'opérations) : " + ", ".join(f"{k} ({v})" for k, v in sorted(fam.items()))
                + ("\nClé en lecture seule : seules les routes GET sont listées." if p.key_scope == "read" else "") + "\nRelancez `search` avec un mot-clé pour les détails.")
    scored = []
    for o in ops:
        ptoks = set(re.split(r"[^a-z0-9]+", o["path"].lower())) | set(re.split(r"[^a-z0-9]+", o["opid"].lower().split("_api_")[0]))
        dtoks = set(re.split(r"[^a-zà-ÿ0-9]+", f"{o['summary']} {o['doc']} {' '.join(o['tags'])} {o['method']}".lower()))
        s = 0
        for w in words:
            if w in _METHOD_WORDS:
                s += 2 if o["method"] == _METHOD_WORDS[w] else 0
            elif any(t.startswith(w) for t in ptoks):
                s += 3
            elif any(t.startswith(w) for t in dtoks):
                s += 1
        if s:
            scored.append((s, o))
    scored.sort(key=lambda x: (-x[0], x[1]["path"]))
    if not scored:
        return "Aucune route ne correspond : essayez d'autres mots (ex. « sites », « bannir », « projet », « certificat »)."
    lines = []
    for _, o in scored[:limit]:
        extra = (f" | paramètres : {', '.join(o['params'])}" if o["params"] else "") + (f" | corps : {{{', '.join(o['body'])}}}" if o["body"] else "")
        lines.append(f"{o['method']} {o['path']} — {o['summary'] or o['doc'] or o['path']}{extra}")
    more = f"\n({len(scored) - limit} autres : précisez la recherche)" if len(scored) > limit else ""
    return "\n".join(lines) + more + "\n(* = obligatoire)"


# ------------------------------------------------------------------ batch : des appels enchaînés
_REF = re.compile(r"\$\{([^}]+)\}")


def _get(ctx: dict, ref: str):
    cur = ctx
    for part in ref.strip().split("."):
        if isinstance(cur, list) and part.isdigit() and int(part) < len(cur):
            cur = cur[int(part)]
        elif isinstance(cur, dict) and part in cur:
            cur = cur[part]
        else:
            raise KeyError(ref)
    return cur


def _subst(v, ctx: dict):
    if isinstance(v, str):
        m = _REF.fullmatch(v)
        if m:
            return _get(ctx, m.group(1))
        return _REF.sub(lambda x: str(_get(ctx, x.group(1))), v)
    if isinstance(v, list):
        return [_subst(x, ctx) for x in v]
    if isinstance(v, dict):
        return {k: _subst(x, ctx) for k, x in v.items()}
    return v


def _pick(data, fields):
    if not fields:
        return data
    if isinstance(data, list):
        return [_pick(x, fields) for x in data]
    return {k: data[k] for k in fields if isinstance(data, dict) and k in data}


async def _batch(request: Request, steps: list, node: str | None) -> tuple[str, bool]:
    if not isinstance(steps, list) or not steps or len(steps) > MAX_STEPS:
        return f"Entre 1 et {MAX_STEPS} étapes", True
    ctx: dict = {}
    report, calls = [], 0
    for i, s in enumerate(steps):
        name = str(s.get("as") or f"etape{i + 1}")
        try:
            items = [None]
            if s.get("for_each"):
                items = _get(ctx, str(s["for_each"]))
                if not isinstance(items, list):
                    raise KeyError(f"{s['for_each']} n'est pas une liste")
            results = []
            for it in items:
                calls += 1
                if calls > MAX_CALLS:
                    return _text({"erreur": f"Plus de {MAX_CALLS} appels", "etapes": report}), True
                local = {**ctx, "item": it} if s.get("for_each") else ctx
                st, data = await _do(request, str(s.get("method", "GET")).upper(), _subst(s.get("path", ""), local), _subst(s.get("query"), local), _subst(s.get("body"), local), s.get("node") or node)
                if not 200 <= st < 300:
                    report.append({"etape": name, "erreur": _err_text(st, data), **({"element": it} if s.get("for_each") else {})})
                    return _text({"arret": f"étape « {name} » en échec", "etapes": report}), True
                results.append(_pick(data, s.get("pick")))
        except KeyError as e:
            report.append({"etape": name, "erreur": f"référence introuvable : {e.args[0]}"})
            return _text({"arret": f"étape « {name} » impossible", "etapes": report}), True
        ctx[name] = results if s.get("for_each") else results[0]
        report.append({"etape": name, "appels": len(results), "resultat": ctx[name]})
    return _text({"etapes": report}), False


# ------------------------------------------------------------------ JSON-RPC
def _rpc_err(rid, code: int, msg: str) -> dict:
    return {"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": msg}}


async def _handle(msg: dict, request: Request, p: Principal):
    rid, method, params = msg.get("id"), msg.get("method"), msg.get("params") or {}
    if method == "initialize":
        want = params.get("protocolVersion")
        return {"jsonrpc": "2.0", "id": rid, "result": {"protocolVersion": want if want in VERSIONS else VERSIONS[0], "capabilities": {"tools": {"listChanged": False}},
                                                        "serverInfo": {"name": "armadok", "version": "1"}, "instructions": INSTRUCTIONS}}
    if method == "ping":
        return {"jsonrpc": "2.0", "id": rid, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": rid, "result": {"tools": _tools()}}
    if method == "tools/call":
        name, a = params.get("name"), params.get("arguments") or {}
        try:
            if name == "search":
                text, bad = _search(request, p, str(a.get("query") or ""), max(1, min(int(a.get("limit") or 15), 40))), False
            elif name == "call":
                st, data = await _do(request, str(a.get("method", "")).upper(), a.get("path", ""), a.get("query"), a.get("body"), a.get("node"))
                bad = not 200 <= st < 300
                text = _err_text(st, data) if bad else _text(data)
            elif name == "batch":
                text, bad = await _batch(request, a.get("steps"), a.get("node"))
            else:
                return _rpc_err(rid, -32602, f"Outil inconnu : {name}")
        except asyncio.TimeoutError:
            text, bad = f"Délai dépassé ({CALL_TIMEOUT} s)", True
        except Exception as e:  # noqa: BLE001 - jamais une trace interne vers l'assistant
            text, bad = f"Erreur : {type(e).__name__}", True
        return {"jsonrpc": "2.0", "id": rid, "result": {"content": [{"type": "text", "text": text}], "isError": bad}}
    if rid is None:
        return None   # notification (notifications/initialized…) : pas de réponse
    return _rpc_err(rid, -32601, "Méthode inconnue")


@router.post("/api/mcp")
async def mcp(request: Request, p: Principal = Depends(auth.current_user)):
    if not p.key_id:
        return Response(json.dumps({"detail": "Le serveur MCP demande une clé d'accès IA (Mon compte → Clés d'accès IA)"}), 401, media_type="application/json",
                        headers={"WWW-Authenticate": 'Bearer realm="armadok"'})
    try:
        msg = await request.json()
    except ValueError:
        return Response(json.dumps(_rpc_err(None, -32700, "JSON invalide")), 400, media_type="application/json")
    batch = isinstance(msg, list)
    outs = [r for r in [await _handle(m, request, p) for m in (msg if batch else [msg]) if isinstance(m, dict)] if r is not None]
    if not outs:
        return Response(status_code=202)
    return Response(json.dumps(outs if batch else outs[0], ensure_ascii=False), media_type="application/json")


@router.get("/api/mcp")
def mcp_get():
    return Response(status_code=405, headers={"Allow": "POST"})

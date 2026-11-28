"""Plugins Traefik : un catalogue fermé, installé de façon guidée, et ce que chaque plugin change dans l'interface.

Un plugin vit en deux endroits :
- la configuration STATIQUE de Traefik (« --experimental.plugins.<clé>.modulename / .version » dans la commande de son conteneur) : Traefik le télécharge
  à son démarrage. Si le Traefik du nœud est un projet Compose dans les racines de projets, Armadok écrit ces lignes lui-même (avec historique) et
  relance Traefik ; sinon, il montre quoi copier.
- la configuration DYNAMIQUE : un middleware « plugin » (écrit comme les autres), placé sur des sites ou sur tous les sites d'un coup (points d'entrée).

Zéro surprise : versions fixées ici, jamais de plugin hors catalogue par ce chemin (le YAML brut reste possible à la main), et un middleware n'est
placé sur tous les sites que si Traefik l'a bien chargé (sinon TOUS les sites tomberaient)."""
import json
import re
import secrets

from ruamel.yaml import YAML

from . import db
from .config import settings
from .traefik_store import StoreError

# ------------------------------------------------------------------ catalogue (versions vérifiées à l'intégration)
CATALOG: dict[str, dict] = {
    "crowdsec": {
        "key": "bouncer", "module": "github.com/maxlerebourg/crowdsec-bouncer-traefik-plugin", "version": "v1.8.2",
        "label": "CrowdSec", "summary": "Bloque les adresses malveillantes : détection sur votre journal d'accès et liste de blocage partagée par la communauté.",
        "roles": ["bans", "waf"], "companion": "crowdsec", "global": True,
        "url": "https://github.com/maxlerebourg/crowdsec-bouncer-traefik-plugin",
    },
    "geoblock": {
        "key": "geoblock", "module": "github.com/david-garcia-garcia/traefik-geoblock", "version": "v1.2.1", "settings": {"useunsafe": "true"},
        "label": "Blocage par pays", "summary": "Autorise ou bloque des pays. La base de géolocalisation est locale : aucune adresse de visiteur n'est envoyée ailleurs.",
        "roles": ["geo"], "minTraefik": "3.5", "global": True,
        "url": "https://github.com/david-garcia-garcia/traefik-geoblock",
    },
    "fail2ban": {
        "key": "fail2ban", "module": "github.com/tomMoulard/fail2ban", "version": "v0.9.0",
        "label": "fail2ban", "summary": "Bannit pour un temps une adresse qui accumule les erreurs (mots de passe, pages inexistantes…), sans rien installer d'autre.",
        "roles": ["autoban"], "global": True,
        "url": "https://github.com/tomMoulard/fail2ban",
    },
    "sablier": {
        "key": "sablier", "module": "github.com/sablierapp/sablier-traefik-plugin", "version": "v1.5.1",
        "label": "Sablier (mise en veille)", "summary": "Arrête les services peu utilisés et les réveille à la première visite (page d'attente ou requête retenue).",
        "roles": ["sleep"], "companion": "sablier", "global": False,
        "url": "https://github.com/sablierapp/sablier",
    },
}
ENTRYPOINT_SKIP = {"traefik"}          # le point d'entrée interne (API, métriques) : jamais de middleware global
STORAGE = "/plugins-storage"           # où Traefik (image officielle, dossier de travail « / ») range les plugins téléchargés
CROWDSEC_IMAGE = "crowdsecurity/crowdsec:v1.8.2"
SABLIER_IMAGE = "sablierapp/sablier:1.21.1"


class PluginError(Exception):
    def __init__(self, message: str, status: int = 409):
        super().__init__(message)
        self.status = status


# ------------------------------------------------------------------ réglages par nœud
def setting(node_id: str, key: str, default=None):
    r = db.one("SELECT value FROM node_plugin_settings WHERE node_id=? AND key=?", (node_id, key))
    if not r:
        return default
    try:
        return json.loads(r["value"])
    except ValueError:
        return default


def set_setting(node_id: str, key: str, value) -> None:
    if value is None:
        db.run("DELETE FROM node_plugin_settings WHERE node_id=? AND key=?", (node_id, key))
    else:
        db.run("INSERT OR REPLACE INTO node_plugin_settings(node_id, key, value, updated_at) VALUES(?,?,?,?)", (node_id, key, json.dumps(value), db.now()))


# ------------------------------------------------------------------ machine du nœud
def node_op(node: dict, op: str, args: dict | None = None):
    """Une opération Docker / projets sur la machine du nœud (ici, ou par son worker)."""
    if node.get("kind") == "remote":
        from . import worker_link
        return worker_link.call(node["id"], op, args or {})
    from . import host_ops
    return host_ops.handle(op, args or {})


def flags_of(command: str) -> dict[str, str]:
    """« --a.b=c --d » → {"a.b": "c", "d": "true"} (clés en minuscules : Traefik ne tient pas compte de la casse)."""
    out = {}
    for part in (command or "").split():
        if part.startswith("--"):
            k, _, v = part[2:].partition("=")
            out[k.lower()] = v if _ else "true"
    return out


def entrypoints(flags: dict[str, str]) -> list[str]:
    return sorted({k.split(".")[1] for k in flags if k.startswith("entrypoints.") and k.endswith(".address")} - ENTRYPOINT_SKIP)


def global_middlewares(flags: dict[str, str]) -> dict[str, list[str]]:
    """Middlewares placés sur des points d'entrée : {nom (sans @file): [points d'entrée]}."""
    out: dict[str, list[str]] = {}
    for k, v in flags.items():
        m = re.fullmatch(r"entrypoints\.([^.]+)\.http\.middlewares", k)
        if m:
            for name in [x.strip() for x in v.split(",") if x.strip()]:
                out.setdefault(name.split("@")[0], []).append(m.group(1))
    return out


def _version_tuple(v: str) -> tuple:
    m = re.search(r"(\d+)\.(\d+)(?:\.(\d+))?", v or "")
    return tuple(int(x or 0) for x in m.groups()) if m else ()


def traefik_info(node: dict) -> dict:
    """Le conteneur Traefik du nœud : sa commande (configuration statique), son image, et le projet Compose qui le décrit s'il est modifiable."""
    name = settings.traefik_container
    try:
        c = node_op(node, "d_container", {"id": name})
    except Exception:  # noqa: BLE001 - pas de Docker sur ce nœud, ou pas de conteneur à ce nom
        return {"found": False, "container": name}
    flags = flags_of(c.get("command", ""))
    labels = c.get("labels") or {}
    wd, files, svc = labels.get("com.docker.compose.project.working_dir", ""), labels.get("com.docker.compose.project.config_files", ""), labels.get("com.docker.compose.service", "")
    project = None
    if wd and svc:
        first = next((f.strip() for f in files.split(",") if f.strip()), "")
        rel = first[len(wd.rstrip("/")) + 1:] if first.startswith(wd.rstrip("/") + "/") else ""
        try:
            node_op(node, "p_project", {"dir": wd})
            project = {"dir": wd, "file": rel, "service": svc} if rel and "/" not in rel else None
        except Exception:  # noqa: BLE001 - hors des racines de projets : on ne touche pas
            project = None
    tag = (c.get("image") or "").split(":")[-1] if ":" in (c.get("image") or "").split("/")[-1] else ""
    return {"found": True, "container": c.get("name") or name, "image": c.get("image") or "", "imageVersion": tag, "running": (c.get("state") or "") == "running",
            "flags": flags, "project": project, "commandFlags": any(k for k in flags), "mounts": c.get("mounts") or [], "networks": sorted((c.get("networks") or {}).keys()) if isinstance(c.get("networks"), dict) else list(c.get("networks") or [])}


def static_flags(pid: str) -> dict[str, str]:
    p = CATALOG[pid]
    out = {f"experimental.plugins.{p['key']}.modulename": p["module"], f"experimental.plugins.{p['key']}.version": p["version"]}
    for k, v in (p.get("settings") or {}).items():
        out[f"experimental.plugins.{p['key']}.settings.{k}"] = v
    return out


def snippet(pid: str) -> dict:
    """Ce qu'il faut ajouter à la main, en arguments de commande et en YAML de configuration statique."""
    p = CATALOG[pid]
    yaml_lines = ["experimental:", "  plugins:", f"    {p['key']}:", f"      moduleName: {p['module']}", f"      version: {p['version']}"]
    if p.get("settings"):
        yaml_lines.append("      settings:")
        yaml_lines += [f"        {'useUnsafe' if k == 'useunsafe' else k}: {v}" for k, v in p["settings"].items()]
    return {"command": [f"--{k}={v}" for k, v in static_flags(pid).items()], "yaml": "\n".join(yaml_lines), "volume": f"./plugins-storage:{STORAGE}"}


# ------------------------------------------------------------------ état
def _plugin_of(spec) -> str:
    plug = (spec or {}).get("plugin") if isinstance(spec, dict) else None
    return next(iter(plug), "") if isinstance(plug, dict) and len(plug) == 1 else ""


def middlewares_by_plugin(items: list[dict]) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    for i in items:
        if i["proto"] == "http" and i["kind"] == "middlewares":
            k = _plugin_of(i.get("spec"))
            if k:
                out.setdefault(k, []).append(i)
    return out


def state(node: dict, store, live: dict | None = None) -> dict:
    from .traefik_live import live_status
    t = traefik_info(node)
    live = live if live is not None else live_status(node)
    items, _ = store.items()
    by_key = middlewares_by_plugin(items)
    flags = t.get("flags") or {}
    glob = expand_globals(flags, items)
    set_setting(node["id"], "globals", sorted(glob))   # mémorisé : protège ces middlewares d'une suppression (voir routes_traefik)
    version = (live or {}).get("version") or t.get("imageVersion") or ""
    lmw = (live or {}).get("middlewares")
    out = []
    companions = {}
    for kind, cname in (("crowdsec", crowdsec_settings(node["id"])["container"]), ("sablier", "sablier")):
        try:
            c = node_op(node, "d_container", {"id": cname})
            companions[kind] = {"container": cname, "exists": True, "running": (c.get("state") or "") == "running"}
        except Exception:  # noqa: BLE001 - absent, ou pas de Docker sur ce nœud
            companions[kind] = {"container": cname, "exists": False, "running": False}
    for pid, p in CATALOG.items():
        mod = flags.get(f"experimental.plugins.{p['key']}.modulename", "")
        ver = flags.get(f"experimental.plugins.{p['key']}.version", "")
        declared = mod.lower() == p["module"].lower()
        mws = []
        problem = ""
        for i in by_key.get(p["key"], []):
            lv = (lmw or {}).get(f"{i['name']}@file") if isinstance(lmw, dict) else None
            err = (lv or {}).get("error") or []
            err = err if isinstance(err, list) else [str(err)]
            if lmw is not None and lv is None and not i.get("disabled"):   # Traefik écarte en silence un middleware dont le plugin n'est pas chargé
                err = ["Traefik ne connaît pas ce middleware : plugin non chargé (pas déclaré, pas téléchargé) ou réglage refusé — voir le journal de Traefik"]
            if err and not problem:
                problem = "; ".join(str(e) for e in err)[:300]
            mws.append({"name": i["name"], "file": i.get("file"), "global": i["name"] in glob, "status": (lv or {}).get("status") or ("unknown" if lmw is None else "absent"), "error": "; ".join(str(e) for e in err)[:300]})
        loaded = "unknown" if not declared or lmw is None or not mws else ("error" if any(m["status"] in ("disabled", "error") or m["error"] for m in mws) else "yes")
        too_old = bool(p.get("minTraefik")) and bool(version) and _version_tuple(version) < _version_tuple(p["minTraefik"])
        out.append({"id": pid, "key": p["key"], "label": p["label"], "summary": p["summary"], "module": p["module"], "version": p["version"], "url": p["url"], "roles": p["roles"],
                    "companion": p.get("companion"), "companionState": companions.get(p.get("companion") or "", None), "global": p.get("global", False), "minTraefik": p.get("minTraefik"), "tooOld": too_old,
                    "declared": declared, "declaredVersion": ver if declared else "", "outdated": declared and ver != p["version"], "loaded": loaded, "problem": problem,
                    "middlewares": mws, "snippet": snippet(pid)})
    return {"traefik": {"found": t.get("found", False), "container": t.get("container"), "running": t.get("running", False), "version": version, "editable": bool(t.get("project")),
                        "project": t.get("project"), "live": bool((live or {}).get("available")), "liveMiddlewares": lmw is not None, "entrypoints": entrypoints(flags),
                        "storageMounted": any((m.get("destination") or "") == STORAGE for m in t.get("mounts") or [])},
            "accessLog": bool(flags.get("accesslog.filepath")), "plugins": out, "globals": glob,
            "allSites": {"middlewares": current_globals(flags, items, entrypoints(flags)), "chain": CHAIN, "hot": _adopted(flags, entrypoints(flags)), "max": MAX_GLOBALS}, "crowdsec": crowdsec_settings(node["id"]), "geoblock": blocked_countries(items, set(glob))}


# ------------------------------------------------------------------ écrire la configuration statique (compose du projet Traefik)
def _yaml() -> YAML:
    y = YAML()
    y.preserve_quotes = True
    y.width = 4096
    y.indent(mapping=2, sequence=4, offset=2)
    return y


def edit_compose(text: str, service: str, set_flags: dict[str, str | None], volume: str | None = None) -> str:
    """Pose (ou retire, valeur None) des arguments « --clé=valeur » dans la commande d'un service, et ajoute un volume au besoin. Les commentaires restent."""
    import io
    y = _yaml()
    doc = y.load(text)
    svc = ((doc or {}).get("services") or {}).get(service)
    if svc is None:
        raise PluginError(f"Service « {service} » introuvable dans le fichier compose de Traefik")
    cmd = svc.get("command")
    if cmd is None or isinstance(cmd, str):
        raise PluginError("La commande de Traefik n'est pas une liste d'arguments dans son compose (configuration dans un fichier ?) : ajoutez les lignes à la main", 409)
    for key, value in set_flags.items():
        k = key.lower()   # Traefik ignore la casse des options : « addServicesLabels » et « addserviceslabels » sont la même ligne
        idx = next((n for n, x in enumerate(cmd) if str(x).lower().startswith(f"--{k}=") or str(x).lower() == f"--{k}"), None)
        line = f"--{key}={value}" if value is not None else None
        if idx is None and line:
            cmd.append(line)
        elif idx is not None and line:
            cmd[idx] = line
        elif idx is not None:
            del cmd[idx]
    if volume:
        vols = svc.get("volumes")
        if vols is None:
            from ruamel.yaml.comments import CommentedSeq
            vols = CommentedSeq()
            svc["volumes"] = vols
        target = volume.split(":")[1]
        if not any(str(v).split(":")[1:2] == [target] for v in vols if isinstance(v, str)):
            vols.append(volume)
    buf = io.StringIO()
    y.dump(doc, buf)
    return buf.getvalue()


def _ensure_project(ctx, d: str) -> int:
    """Le projet Traefik doit être dans la liste (pour suivre le redémarrage et garder l'historique de ses fichiers)."""
    from .routes_projects import PathsBody, _mark
    row = db.one("SELECT id, state FROM projects WHERE node_id=? AND path=?", (ctx.id, d))
    if not row or row["state"] != "managed":
        _mark(ctx, PathsBody(paths=[d]), "managed")
        row = db.one("SELECT id FROM projects WHERE node_id=? AND path=?", (ctx.id, d))
    return row["id"]


def apply_static(ctx, set_flags: dict[str, str | None], volume: str | None, what: str) -> dict:
    """Écrit la configuration statique dans le compose du projet Traefik puis le relance. Renvoie le projet et la commande à suivre."""
    t = traefik_info(ctx.node)
    pr = t.get("project")
    if not pr:
        raise PluginError("Le Traefik de ce nœud n'est pas un projet Compose dans les racines de projets : ajoutez les lignes à la main", 409)
    cur = node_op(ctx.node, "p_read", {"dir": pr["dir"], "rel": pr["file"]})
    new = edit_compose(cur["content"], pr["service"], set_flags, volume)
    if volume:
        try:
            node_op(ctx.node, "p_mkdir", {"dir": pr["dir"], "rel": volume.split(":")[0].removeprefix("./")})
        except StoreError:
            pass   # existe déjà
    pid = _ensure_project(ctx, pr["dir"])
    if new != cur["content"]:
        node_op(ctx.node, "p_write", {"dir": pr["dir"], "rel": pr["file"], "content": new, "baseHash": cur["hash"]})
    job = node_op(ctx.node, "p_compose", {"dir": pr["dir"], "action": "up", "services": [pr["service"]], "files": [pr["file"]]})
    ctx.audit("traefik.plugins", what)
    return {"projectId": pid, "job": job.get("job") if isinstance(job, dict) else None, "changed": new != cur["content"]}


def install(ctx, pid: str) -> dict:
    p = CATALOG[pid]
    return apply_static(ctx, static_flags(pid), f"./plugins-storage:{STORAGE}", f"plugin {p['label']} {p['version']} déclaré, Traefik relancé")


def uninstall(ctx, pid: str) -> dict:
    p = CATALOG[pid]
    items, _ = ctx.store.items()
    used = [i["name"] for i in middlewares_by_plugin(items).get(p["key"], [])]
    if used:
        raise PluginError(f"Des middlewares utilisent encore ce plugin ({', '.join(used)}) : supprimez-les d'abord", 409)
    return apply_static(ctx, {k: None for k in static_flags(pid)}, None, f"plugin {p['label']} retiré, Traefik relancé")


def _chain(flags: dict[str, str], ep: str) -> list[str]:
    """Les middlewares placés sur ce point d'entrée, dans l'ordre où Traefik les applique."""
    return [x.strip() for x in (flags.get(f"entrypoints.{ep}.http.middlewares") or "").split(",") if x.strip()]


def _check_loaded(ctx, name: str, force: bool) -> None:
    """Refuse de placer sur tous les sites un middleware que Traefik n'a pas chargé : il les couperait tous."""
    from .traefik_live import forget, live_status
    items, _ = ctx.store.items()
    if not any(i["proto"] == "http" and i["kind"] == "middlewares" and i["name"] == name for i in items):
        raise PluginError(f"Middleware « {name} » introuvable", 404)
    forget(ctx.id)
    lmw = (live_status(ctx.node) or {}).get("middlewares")
    lv = (lmw or {}).get(f"{name}@file")
    if lmw is not None and lv is None:
        raise PluginError(f"Traefik ne connaît pas « {name} » (désactivé, plugin non chargé ou réglage refusé) : le placer sur tous les sites les couperait tous", 409)
    if lv is None and not force:
        raise PluginError(f"Impossible de vérifier que Traefik a chargé « {name} » (API de Traefik non lue) : s'il était cassé, TOUS les sites tomberaient. Confirmez pour forcer.", 428)
    if lv is not None and (lv.get("status") != "enabled" or lv.get("error")):
        raise PluginError(f"Traefik n'a pas chargé « {name} » (plugin absent ou réglage invalide) : le placer sur tous les sites les couperait tous", 409)


CHAIN = "to-all-sites"                 # le middleware « chain » placé une fois pour toutes sur les points d'entrée
CHAIN_REF = f"{CHAIN}@file"
CHAIN_FILE = "zz-webui-all-sites.yml"  # « zz » : fichier géré par l'interface, le rangement n'y touche jamais
MAX_GLOBALS = 20


def chain_members(items: list[dict]) -> list[str] | None:
    """Les middlewares de la chaîne « tous les sites », dans l'ordre (None : la chaîne n'existe pas)."""
    it = next((i for i in items if i["proto"] == "http" and i["kind"] == "middlewares" and i["name"] == CHAIN), None)
    if not it:
        return None
    return [str(x) for x in (((it.get("spec") or {}).get("chain") or {}).get("middlewares") or [])]


def _adopted(flags: dict[str, str], eps: list[str]) -> bool:
    """Les points d'entrée ne portent plus que la chaîne : la modifier se fait à chaud, sans relancer Traefik."""
    return bool(eps) and all(_chain(flags, ep) == [CHAIN_REF] for ep in eps)


def expand_globals(flags: dict[str, str], items: list[dict]) -> dict[str, list[str]]:
    """Middlewares appliqués à tous les sites : ceux des points d'entrée, plus ceux de la chaîne (et la chaîne elle-même)."""
    glob = global_middlewares(flags)
    if CHAIN in glob:
        for ref in chain_members(items) or []:
            glob.setdefault(ref.split("@")[0], list(glob[CHAIN]))
    return glob


def current_globals(flags: dict[str, str], items: list[dict], eps: list[str]) -> list[str]:
    """La liste ordonnée des middlewares appliqués à tous les sites, telle que l'interface la montre (chaîne dépliée)."""
    out: list[str] = []
    for ep in eps:
        for ref in _chain(flags, ep):
            for x in ((chain_members(items) or []) if ref == CHAIN_REF else [ref]):
                x = x if "@" in x else f"{x}@file"
                if x not in out:
                    out.append(x)
    return out


def set_global(ctx, name: str, on: bool, force: bool = False) -> dict:
    """Place (ou retire) un middleware sur tous les sites du nœud (à la fin de la chaîne)."""
    t = traefik_info(ctx.node)
    flags = t.get("flags") or {}
    items, _ = ctx.store.items()
    cur = current_globals(flags, items, entrypoints(flags))
    ref = f"{name}@file"
    nxt = ([*cur, ref] if ref not in cur else cur) if on else [x for x in cur if x.split("@")[0] != name]
    return set_global_order(ctx, nxt, force, t)


def set_global_order(ctx, refs: list[str], force: bool = False, t: dict | None = None) -> dict:
    """Remplace la liste ordonnée des middlewares appliqués à tous les sites. Elle vit dans le middleware « chain » to-all-sites (fichier
    zz-webui-all-sites.yml), seul middleware placé sur les points d'entrée : la changer ne relance pas Traefik. La toute première fois, les middlewares
    déjà placés sur les points d'entrée passent dans la chaîne et la commande de Traefik est réécrite (une seule relance).
    Un middleware du fichier ajouté est d'abord vérifié (chargé par Traefik) ; une référence d'un autre fournisseur (« nom@docker »…) n'est acceptée
    que si elle est déjà placée (on peut la déplacer ou la retirer, pas l'inventer)."""
    t = t or traefik_info(ctx.node)
    flags = t.get("flags") or {}
    eps = entrypoints(flags)
    if not eps:
        raise PluginError("Aucun point d'entrée trouvé dans la commande de Traefik", 409)
    items, _ = ctx.store.items()
    present = set(current_globals(flags, items, eps))
    out: list[str] = []
    for raw in refs:
        ref = raw.strip()
        if "@" not in ref:
            ref += "@file"
        name, prov = ref.split("@", 1)
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", name) or not re.fullmatch(r"[a-z0-9-]+", prov):
            raise PluginError(f"Nom de middleware invalide : {raw}", 422)
        if name == CHAIN:
            raise PluginError(f"« {CHAIN} » est la chaîne elle-même", 422)
        if ref in out:
            raise PluginError(f"« {name} » apparaît deux fois", 422)
        if ref not in present:
            if prov != "file":
                raise PluginError(f"« {ref} » ne vient pas des fichiers d'Armadok : il ne peut pas être ajouté d'ici", 422)
            _check_loaded(ctx, name, force)
        out.append(ref)
    if len(out) > MAX_GLOBALS:
        raise PluginError(f"{MAX_GLOBALS} middlewares au plus sur tous les sites", 422)
    adopted = _adopted(flags, eps)
    if not adopted and not t.get("project"):
        raise PluginError("Le Traefik de ce nœud n'est pas un projet Compose dans les racines de projets : Armadok ne peut pas y placer la chaîne", 409)
    if adopted and out == (chain_members(items) or []):
        return {"changed": False}
    # la chaîne d'abord : quand Traefik relit sa commande (première fois), elle existe déjà
    ctx.store.upsert("http", "middlewares", CHAIN, {"chain": {"middlewares": [x.removesuffix("@file") for x in out]}}, file=CHAIN_FILE)
    names = sorted({CHAIN, *(x.split("@")[0] for x in out)})
    set_setting(ctx.id, "globals", names)   # tout de suite : protège ces middlewares (suppression, désactivation) sans attendre la prochaine lecture
    what = f"middlewares de tous les sites : {', '.join(x.split('@')[0] for x in out) or 'aucun'}"
    if adopted:
        ctx.audit("traefik.plugins", what)
        return {"changed": True, "hot": True}
    r = apply_static(ctx, {f"entrypoints.{ep}.http.middlewares": CHAIN_REF for ep in eps}, None, f"{what} — chaîne {CHAIN} placée sur {', '.join(eps)}, Traefik relancé")
    return {**r, "hot": False}


def protected_globals(node_id: str) -> set[str]:
    """Middlewares placés sur des points d'entrée (dernier état lu) : les supprimer couperait tous les sites."""
    return set(setting(node_id, "globals", []) or [])


# ------------------------------------------------------------------ services d'accompagnement (projets)
def _root_for(ctx, t: dict) -> str:
    roots = node_op(ctx.node, "p_info", {}).get("roots") or []
    if not roots:
        raise PluginError("Aucun dossier de projets sur ce nœud (PROJECT_ROOTS)", 409)
    pr = t.get("project")
    if pr:
        parent = pr["dir"].rsplit("/", 1)[0]
        if parent in roots:
            return parent
    return roots[0]


def _network(t: dict) -> str:
    nets = [n for n in t.get("networks") or [] if n not in ("bridge", "host", "none")]
    if not nets:
        raise PluginError("Traefik n'est sur aucun réseau Docker partageable : impossible d'y brancher le service", 409)
    return "proxy" if "proxy" in nets else nets[0]


def _access_log(t: dict) -> tuple[str, str]:
    """Le journal d'accès de Traefik sur la machine : (dossier hôte, nom du fichier)."""
    path = (t.get("flags") or {}).get("accesslog.filepath", "")
    if not path:
        raise PluginError("Le journal d'accès de Traefik n'est pas activé (--accesslog.filepath) : CrowdSec n'aurait rien à lire", 409)
    folder, _, fname = path.rpartition("/")
    for m in t.get("mounts") or []:
        dest = (m.get("destination") or "").rstrip("/")
        if dest and (folder == dest or folder.startswith(dest + "/")) and m.get("source"):
            return m["source"].rstrip("/") + folder[len(dest):], fname
    raise PluginError("Le dossier du journal d'accès de Traefik n'est pas un dossier monté : CrowdSec ne peut pas le lire", 409)


def companion_files(kind: str, t: dict) -> tuple[str, dict[str, str], dict]:
    net = _network(t)
    if kind == "crowdsec":
        folder, fname = _access_log(t)
        key = secrets.token_urlsafe(32)
        compose = f"""# CrowdSec : l'agent qui lit le journal d'accès de Traefik et décide des bannissements (le plugin « bouncer » de Traefik lui demande).
# Créé par Armadok. La clé du bouncer est dans .env (BOUNCER_KEY_TRAEFIK) : la même est écrite dans le middleware CrowdSec.
services:
  crowdsec:
    image: {CROWDSEC_IMAGE}
    container_name: crowdsec
    restart: unless-stopped
    environment:
      COLLECTIONS: "crowdsecurity/traefik crowdsecurity/appsec-virtual-patching crowdsecurity/appsec-generic-rules"
      CUSTOM_HOSTNAME: crowdsec
      BOUNCER_KEY_TRAEFIK: ${{BOUNCER_KEY_TRAEFIK}}
    volumes:
      - ./acquis.yaml:/etc/crowdsec/acquis.yaml:ro
      - "{folder}:/var/log/traefik:ro"
      - crowdsec-db:/var/lib/crowdsec/data/
      - crowdsec-config:/etc/crowdsec/
    networks: [{net}]

volumes:
  crowdsec-db:
  crowdsec-config:

networks:
  {net}:
    external: true
"""
        acquis = f"""# Ce que CrowdSec lit : le journal d'accès de Traefik.
filenames:
  - /var/log/traefik/{fname}
labels:
  type: traefik
---
# Pare-feu applicatif (AppSec) : utilisé seulement si le middleware l'active (crowdsecAppsecEnabled).
listen_addr: 0.0.0.0:7422
appsec_config: crowdsecurity/virtual-patching
name: armadokAppSec
source: appsec
labels:
  type: appsec
"""
        return "crowdsec", {"docker-compose.yml": compose, "acquis.yaml": acquis, ".env": f"BOUNCER_KEY_TRAEFIK={key}\n"}, {"lapiKey": key, "lapiHost": "crowdsec:8080", "container": "crowdsec"}
    if kind == "sablier":
        compose = f"""# Sablier : arrête les services en veille et les réveille à la demande du middleware « sablier » de Traefik.
# Créé par Armadok. Il pilote Docker : il a besoin du socket Docker.
services:
  sablier:
    image: {SABLIER_IMAGE}
    container_name: sablier
    restart: unless-stopped
    command:
      - start
      - --provider.name=docker
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
    networks: [{net}]

networks:
  {net}:
    external: true
"""
        return "sablier", {"docker-compose.yml": compose}, {"sablierUrl": "http://sablier:10000", "container": "sablier"}
    raise PluginError("Service inconnu", 404)


def create_companion(ctx, kind: str) -> dict:
    t = traefik_info(ctx.node)
    if not t.get("found"):
        raise PluginError("Traefik introuvable sur ce nœud", 409)
    name, files, info = companion_files(kind, t)
    root = _root_for(ctx, t)
    made = node_op(ctx.node, "p_create", {"name": name, "files": files, "root": root})
    pid = _ensure_project(ctx, made["path"])
    job = node_op(ctx.node, "p_compose", {"dir": made["path"], "action": "up", "services": [], "files": []})
    if kind == "crowdsec":
        set_setting(ctx.id, "crowdsec", {**crowdsec_settings(ctx.id), "container": info["container"], "project": made["path"]})
    ctx.audit("traefik.plugins", f"service {name} créé ({made['path']}) et lancé")
    return {"projectId": pid, "job": job.get("job") if isinstance(job, dict) else None, "path": made["path"], **info}


def crowdsec_key(ctx) -> str:
    """La clé du bouncer, relue dans le .env du projet CrowdSec créé par Armadok (pour remplir le middleware)."""
    cfg = crowdsec_settings(ctx.id)
    if not cfg.get("project"):
        raise PluginError("Aucun projet CrowdSec créé par Armadok sur ce nœud", 404)
    env = node_op(ctx.node, "p_read", {"dir": cfg["project"], "rel": ".env"})["content"]
    m = re.search(r"^BOUNCER_KEY_TRAEFIK=(.+)$", env, re.M)
    if not m:
        raise PluginError("Clé du bouncer introuvable dans le .env du projet CrowdSec", 404)
    return m.group(1).strip()


# ------------------------------------------------------------------ CrowdSec : les bannissements d'Armadok passent par l'agent
def crowdsec_settings(node_id: str) -> dict:
    d = setting(node_id, "crowdsec", {}) or {}
    return {"bans": bool(d.get("bans")), "container": str(d.get("container") or "crowdsec"), "project": d.get("project") or ""}


def crowdsec_bans(node_id: str) -> dict | None:
    """Le mode « bannissements par CrowdSec » de ce nœud (None : les bannissements restent un fichier de Traefik)."""
    d = crowdsec_settings(node_id)
    return d if d["bans"] else None


def set_crowdsec_bans(ctx, on: bool, container: str | None = None) -> dict:
    from . import bans
    cfg = crowdsec_settings(ctx.id)
    if container:
        cfg["container"] = container
    if on:
        node_op(ctx.node, "d_crowdsec", {"container": cfg["container"], "action": "version"})   # l'agent répond
        st = state(ctx.node, ctx.store)
        cs = next(p for p in st["plugins"] if p["id"] == "crowdsec")
        if not any(m["global"] and m["status"] in ("enabled", "unknown") for m in cs["middlewares"]):
            raise PluginError("Placez d'abord un middleware CrowdSec sur tous les sites : sans lui, les décisions ne seraient appliquées nulle part", 409)
    set_setting(ctx.id, "crowdsec", {**cfg, "bans": on})
    try:
        from .nodes import node_out
        bans.sync(node_out(db.one("SELECT * FROM nodes WHERE id=?", (ctx.id,))), ctx.store)
    except Exception:
        set_setting(ctx.id, "crowdsec", {**cfg, "bans": not on})
        raise
    ctx.audit("traefik.plugins", f"bannissements {'confiés à CrowdSec' if on else 'repassés dans le fichier de Traefik'}")
    return crowdsec_settings(ctx.id)


# ------------------------------------------------------------------ Sablier : quels conteneurs sont « en veille » plutôt qu'arrêtés
def sleeping_names(items: list[dict]) -> set[str]:
    out = set()
    for i in middlewares_by_plugin(items).get("sablier", []):
        conf = ((i.get("spec") or {}).get("plugin") or {}).get("sablier") or {}
        names = conf.get("names") or ""
        for n in (names if isinstance(names, list) else str(names).split(",")):
            if str(n).strip():
                out.add(str(n).strip())
    return out


_sleep_cache: dict[str, tuple[float, set[str]]] = {}


def sleeping_for(ctx) -> set[str]:
    """Conteneurs confiés à Sablier sur ce nœud (cache court : la liste des projets se rafraîchit souvent). Vide si on ne peut pas lire Traefik."""
    import time
    hit = _sleep_cache.get(ctx.id)
    if hit and time.time() - hit[0] < 30:
        return hit[1]
    try:
        items, _ = ctx.store.items()
        names = sleeping_names(items)
    except Exception:  # noqa: BLE001 - nœud sans Traefik lisible : rien n'est « en veille »
        names = set()
    _sleep_cache[ctx.id] = (time.time(), names)
    return names


# ------------------------------------------------------------------ blocage par pays : depuis la carte des visiteurs
def geoblock_country(ctx, code: str, block: bool) -> dict:
    """Bloque (ou débloque) un pays dans le middleware de blocage placé sur tous les sites. Liste d'autorisation (defaultAllow false) : on retire / remet
    le pays des pays autorisés ; sinon on l'ajoute / retire des pays bloqués."""
    code = (code or "").upper()
    if not re.fullmatch(r"[A-Z]{2}", code):
        raise PluginError("Code pays invalide", 422)
    items, _ = ctx.store.items()
    glob = protected_globals(ctx.id)
    cands = [i for i in middlewares_by_plugin(items).get("geoblock", []) if i["name"] in glob]
    if not cands:
        raise PluginError("Aucun blocage par pays n'est placé sur tous les sites de ce nœud (Traefik → Plugins)", 409)
    it = cands[0]
    spec = json.loads(json.dumps(it["spec"]))
    conf = spec["plugin"]["geoblock"]
    if conf.get("defaultAllow") is False:
        cur = [c for c in conf.get("allowedCountries") or [] if c != code]
        conf["allowedCountries"] = cur if block else [*cur, code]
    else:
        cur = [c for c in conf.get("blockedCountries") or [] if c != code]
        conf["blockedCountries"] = [*cur, code] if block else cur
    ctx.store.upsert("http", "middlewares", it["name"], spec, it.get("file"))
    ctx.audit("traefik.item.save", f"pays {code} {'bloqué' if block else 'débloqué'} ({it['name']})")
    return {"middleware": it["name"], "blocked": block}


def blocked_countries(items: list[dict], glob: set[str]) -> dict:
    """Pays bloqués par le middleware de blocage global (pour l'afficher sur la carte)."""
    for i in middlewares_by_plugin(items).get("geoblock", []):
        if i["name"] in glob:
            conf = ((i.get("spec") or {}).get("plugin") or {}).get("geoblock") or {}
            if conf.get("defaultAllow") is False:
                return {"middleware": i["name"], "mode": "allow", "countries": conf.get("allowedCountries") or []}
            return {"middleware": i["name"], "mode": "block", "countries": conf.get("blockedCountries") or []}
    return {}

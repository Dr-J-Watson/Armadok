"""CrowdSec sur la machine du nœud : poser, lever et lister des décisions avec « cscli », dans le conteneur de l'agent.

Ce n'est PAS un terminal : trois commandes fixes seulement (decisions add / delete / list), des arguments vérifiés un à un (adresse ou réseau, durée,
raison en texte simple), et seulement dans un conteneur dont l'image est celle de CrowdSec. Un worker l'accepte donc sans WORKER_ALLOW_EXEC."""
import ipaddress
import json
import re
import struct

from . import docker_api as api
from .docker_api import DockerError, ident
from .traefik_store import StoreError

IMAGES = ("crowdsecurity/crowdsec", "docker.io/crowdsecurity/crowdsec", "ghcr.io/crowdsecurity/crowdsec")
_DURATION = re.compile(r"^[0-9]{1,9}[smh]$")
MAX_OUT = 4 * 1024 * 1024


def image_repo(image: str) -> str:
    """« crowdsecurity/crowdsec:v1.8.2@sha256:… » → « crowdsecurity/crowdsec »."""
    base = image.split("@")[0]
    last = base.rsplit("/", 1)[-1]
    return base[: len(base) - len(last)] + last.split(":")[0]


def _agent(name: str) -> str:
    """Le conteneur de l'agent : il doit tourner et être une image CrowdSec (on n'exécute rien ailleurs)."""
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", name or ""):
        raise StoreError("Nom de conteneur CrowdSec invalide", 422)
    try:
        i = api.request("GET", f"/containers/{ident(name)}/json") or {}
    except DockerError:
        raise StoreError(f"Conteneur CrowdSec « {name} » introuvable", 404)
    if image_repo((i.get("Config") or {}).get("Image") or "") not in IMAGES:
        raise StoreError(f"« {name} » n'est pas un conteneur CrowdSec", 409)
    if not (i.get("State") or {}).get("Running"):
        raise StoreError(f"Le conteneur CrowdSec « {name} » est arrêté", 409)
    return i.get("Id") or name


def _demux(raw: bytes) -> tuple[bytes, bytes]:
    """Sortie d'un exec sans TTY : trames [type, 0, 0, 0, taille sur 4 octets] puis les données (1 = stdout, 2 = stderr)."""
    out, err, i = bytearray(), bytearray(), 0
    while i + 8 <= len(raw):
        kind, size = raw[i], struct.unpack(">I", raw[i + 4:i + 8])[0]
        chunk = raw[i + 8:i + 8 + size]
        (out if kind == 1 else err).extend(chunk)
        i += 8 + size
    if i == 0 and raw:   # pas de trame reconnue : sortie brute
        out.extend(raw)
    return bytes(out), bytes(err)


def _cscli(cid: str, args: list[str]) -> tuple[int, str, str]:
    e = api.request("POST", f"/containers/{cid}/exec", body={"AttachStdout": True, "AttachStderr": True, "Tty": False, "Cmd": ["cscli", *args]}) or {}
    eid = e.get("Id") or ""
    raw = api.request("POST", f"/exec/{eid}/start", body={"Detach": False, "Tty": False}, raw=True, timeout=60, ok=(200,)) or b""
    out, err = _demux(raw[:MAX_OUT])
    code = (api.request("GET", f"/exec/{eid}/json") or {}).get("ExitCode")
    return int(code if code is not None else 1), out.decode("utf-8", "replace"), err.decode("utf-8", "replace")


def _target(raw) -> tuple[str, str]:
    try:
        net = ipaddress.ip_network(str(raw or ""), strict=False)
    except ValueError:
        raise StoreError("Adresse invalide", 422)
    if net.num_addresses == 1:
        return "--ip", str(net.network_address)
    return "--range", str(net)


def _reason(raw) -> str:
    txt = re.sub(r"[^\w .,:()'@+-]", " ", str(raw or ""), flags=re.UNICODE)
    return (" ".join(txt.split()) or "armadok")[:100]


def d_crowdsec(a: dict) -> dict:
    cid = _agent(str(a.get("container") or ""))
    action = a.get("action")
    if action == "add":
        flag, value = _target(a.get("ip"))
        duration = str(a.get("duration") or "")
        if not _DURATION.match(duration):
            raise StoreError("Durée invalide", 422)
        code, out, err = _cscli(cid, ["decisions", "add", flag, value, "--duration", duration, "--reason", "armadok: " + _reason(a.get("reason")), "--type", "ban"])
    elif action == "delete":
        flag, value = _target(a.get("ip"))
        code, out, err = _cscli(cid, ["decisions", "delete", flag, value])
    elif action == "list":
        code, out, err = _cscli(cid, ["decisions", "list", "-o", "json", "--limit", "1000"])
        if code == 0:
            try:
                alerts = json.loads(out or "null") or []
            except ValueError:
                raise StoreError("Réponse de CrowdSec illisible", 502)
            rows = []
            for al in alerts if isinstance(alerts, list) else []:
                for d in al.get("decisions") or []:
                    rows.append({"id": d.get("id"), "value": d.get("value") or "", "scope": d.get("scope") or "", "type": d.get("type") or "", "origin": d.get("origin") or "",
                                 "scenario": d.get("scenario") or al.get("scenario") or "", "duration": d.get("duration") or "", "country": ((al.get("source") or {}).get("cn") or "")})
            return {"decisions": rows[:1000]}
    elif action == "version":
        code, out, err = _cscli(cid, ["version"])
        return {"ok": code == 0, "text": (out or err)[:400]}
    else:
        raise StoreError("Action CrowdSec inconnue", 400)
    if code != 0:
        raise StoreError("CrowdSec a refusé : " + ((err or out).strip().splitlines() or ["erreur inconnue"])[-1][:200], 502)
    return {"ok": True}


OPS = {"d_crowdsec": d_crowdsec}

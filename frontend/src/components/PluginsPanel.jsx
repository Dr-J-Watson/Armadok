import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Ban, CheckCircle2, ExternalLink, Globe, Moon, Puzzle, RefreshCw, ShieldAlert, TriangleAlert } from 'lucide-react'
import { api } from '../api.js'
import { useNode } from '../node.jsx'
import { Badge, Btn, CopyBtn, Empty, Loading, Switch, useUi } from './ui.jsx'
import { PLUGIN_UI } from '../traefik/plugins.js'

const ICONS = { ShieldAlert, Globe, Ban, Moon }
export const PluginIcon = ({ id, size = 18 }) => { const I = ICONS[PLUGIN_UI[id]?.icon] || Puzzle; return <I size={size} /> }

export function usePlugins(enabled = true) {
  const { node } = useNode()
  return useQuery({ queryKey: ['plugins', node?.id], queryFn: () => api.get('/plugins'), enabled: !!node && enabled, staleTime: 15000, retry: false })
}

const LOADED = { yes: ['ok', 'chargé par Traefik'], error: ['err', 'erreur dans Traefik'], unknown: ['', 'chargement non vérifié'] }

export function PluginBadges({ p }) {
  if (!p.declared) return <Badge>pas installé</Badge>
  const [k, l] = LOADED[p.loaded] || LOADED.unknown
  return <><Badge kind="ok">installé {p.declaredVersion}</Badge>{p.outdated && <Badge kind="warn">{p.version} disponible</Badge>}{p.middlewares.length > 0 && <Badge kind={k}>{l}</Badge>}</>
}

// Suit une commande (relance de Traefik, lancement d'un projet). La relance de Traefik peut couper l'interface quelques secondes : on réessaie au lieu d'abandonner.
export function JobWatch({ projectId, job, onDone }) {
  const [lines, setLines] = useState([]); const [st, setSt] = useState({ done: false, code: null, lost: false }); const since = useRef(0); const box = useRef(null)
  useEffect(() => {
    let stop = false; let timer; let fails = 0
    const tick = async () => {
      try {
        const r = await api.get(`/projects/${projectId}/jobs/${job}?since=${since.current}`)
        if (stop) return
        fails = 0; since.current = r.next
        if (r.lines.length) setLines((l) => [...l, ...r.lines].slice(-200))
        setSt({ done: r.done, code: r.code, lost: false })
        if (r.done) { onDone?.(r.code); return }
      } catch {
        fails += 1
        if (fails > 60) { setSt({ done: true, code: -1, lost: true }); onDone?.(-1); return }
        setSt((s) => ({ ...s, lost: true }))
      }
      if (!stop) timer = setTimeout(tick, 1000)
    }
    tick()
    return () => { stop = true; clearTimeout(timer) }
  }, [job]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight }, [lines])
  return (
    <div className="col" style={{ gap: 6 }}>
      <div className="row small" style={{ gap: 6 }}>{st.done ? <Badge kind={st.code === 0 ? 'ok' : 'err'}>{st.code === 0 ? 'terminé' : st.lost ? 'interface injoignable' : `échec (${st.code})`}</Badge> : <Badge kind="info">en cours…</Badge>}
        {st.lost && !st.done && <span className="muted">Traefik redémarre : l'interface peut être injoignable quelques secondes…</span>}</div>
      <div className="dk-logs" ref={box} style={{ maxHeight: 180 }}>{lines.length === 0 ? <div className="muted">En attente de la sortie…</div> : lines.map((l, i) => <div key={i}>{l.replace(/\x1b\[[0-9;]*m/g, '')}</div>)}</div>
    </div>)
}

// Les étapes pour qu'un plugin fonctionne sur ce nœud : version de Traefik, déclaration (automatique ou à copier), service d'accompagnement, chargement.
export function PluginSetup({ p, st, onChanged, onCompanion }) {
  const { toast, confirm } = useUi(); const qc = useQueryClient(); const [run, setRun] = useState(null); const [busy, setBusy] = useState('')
  const manage = st.canManage
  const refresh = () => { qc.invalidateQueries({ queryKey: ['plugins'] }); onChanged?.() }
  const install = async () => {
    if (!(await confirm({ title: `${p.declared ? 'Mettre à jour' : 'Installer'} ${p.label} ?`, message: `Armadok ajoute le plugin (${p.module} ${p.version}) à la configuration de démarrage de Traefik, dans le compose de son projet (l'ancienne version reste dans l'historique), puis relance Traefik : tous les sites, et peut-être cette interface, sont coupés quelques secondes. Traefik télécharge le plugin depuis GitHub au démarrage.`, confirmLabel: 'Installer et relancer Traefik' }))) return
    setBusy('install')
    try { const r = await api.post(`/plugins/${p.id}/install`); if (r.job) setRun({ ...r, what: 'install' }); else refresh() } catch (e) { toast(e.message, 'err') } finally { setBusy('') }
  }
  const companion = async () => {
    setBusy('companion')
    try { const r = await api.post('/plugins/companion', { kind: p.companion }); setRun({ ...r, what: 'companion' }); onCompanion?.(r); toast(`Projet « ${p.companion} » créé : lancement…`) } catch (e) { toast(e.message, 'err') } finally { setBusy('') }
  }
  return (
    <div className="col" style={{ gap: 10 }}>
      {p.tooOld && <div className="banner err" style={{ margin: 0 }}><TriangleAlert size={16} /><span>Ce plugin demande Traefik {p.minTraefik} ou plus récent ; ce nœud a Traefik {st.traefik.version}. Mettez Traefik à jour d'abord.</span></div>}
      {!st.traefik.found && <div className="banner warn" style={{ margin: 0 }}>Conteneur Traefik introuvable sur ce nœud : les lignes ci-dessous sont à ajouter à sa configuration de démarrage, à la main.</div>}
      <div className="col" style={{ gap: 6 }}>
        <div className="row" style={{ gap: 8 }}><b className="grow">1. Déclarer le plugin dans Traefik</b>{p.declared && !p.outdated && <Badge kind="ok"><CheckCircle2 size={12} /> fait ({p.declaredVersion})</Badge>}</div>
        {(!p.declared || p.outdated) && (st.traefik.editable && manage
          ? <div className="row wrap" style={{ gap: 8 }}><Btn kind="primary" busy={busy === 'install'} disabled={!!run || p.tooOld} onClick={install}>{p.declared ? `Mettre à jour vers ${p.version}` : 'Installer et relancer Traefik'}</Btn>
            <span className="muted small">Traefik est le projet <span className="mono">{st.traefik.project?.dir}</span> : Armadok écrit les lignes lui-même.</span></div>
          : <ManualSnippet p={p} st={st} />)}
      </div>
      {p.companion && <div className="col" style={{ gap: 6 }}>
        <b>2. {p.companion === 'crowdsec' ? 'L\'agent CrowdSec' : 'Le service Sablier'}</b>
        <div className="muted small">{p.companion === 'crowdsec' ? 'Un conteneur qui lit le journal d\'accès de Traefik, détecte les attaques et tient la liste des adresses bloquées (la vôtre et celle de la communauté).' : 'Un conteneur qui arrête et redémarre les services en veille (il pilote Docker).'}</div>
        {manage && st.docker ? <div><Btn busy={busy === 'companion'} disabled={!!run} onClick={companion}>Créer et lancer le projet « {p.companion} »</Btn> <span className="muted small">Déjà fait ? Rien à refaire : le projet existe dans vos projets.</span></div>
          : <div className="muted small">Créez-le à la main {p.companion === 'crowdsec' ? '(image crowdsecurity/crowdsec, journal d\'accès de Traefik monté, sur le réseau de Traefik)' : '(image sablierapp/sablier, socket Docker, sur le réseau de Traefik)'}.</div>}
      </div>}
      {run && <JobWatch projectId={run.projectId} job={run.job} onDone={(c) => { if (c === 0) toast(run.what === 'install' ? 'Traefik relancé' : 'Service lancé'); setRun(null); refresh() }} />}
      {p.declared && <div className="col" style={{ gap: 6 }}>
        <b>{p.companion ? '3' : '2'}. Le middleware</b>
        {p.middlewares.length === 0 ? <div className="muted small">Aucun middleware n'utilise encore ce plugin sur ce nœud.</div>
          : p.loaded === 'error' ? <div className="banner err" style={{ margin: 0 }}><TriangleAlert size={16} /><span>Traefik refuse ce plugin ou son réglage : {p.problem || 'erreur inconnue'}. Vérifiez qu'il a pu le télécharger (accès à GitHub) et relancez-le.</span></div>
            : p.loaded === 'yes' ? <div className="small" style={{ color: 'var(--ok)' }}><CheckCircle2 size={13} style={{ verticalAlign: -2 }} /> Traefik a chargé le plugin.</div>
              : <div className="muted small">{st.traefik.liveMiddlewares ? 'Pas encore vérifié.' : 'Impossible de vérifier le chargement : l\'API de Traefik n\'est pas lue sur ce nœud (réglage « API Traefik »).'}</div>}
      </div>}
    </div>)
}

function ManualSnippet({ p, st }) {
  const cmd = p.snippet.command.join('\n')
  return (
    <div className="col" style={{ gap: 6 }}>
      <div className="muted small">{!st.canManage ? 'Il faut le droit « Gérer les plugins Traefik » pour l\'installer.' : st.traefik.found ? 'Le Traefik de ce nœud n\'est pas un projet dans vos racines de projets (ou sa commande n\'est pas une liste) : ajoutez ces lignes à sa configuration de démarrage, puis relancez-le.' : 'Ajoutez ces lignes à la configuration de démarrage de Traefik, puis relancez-le.'}</div>
      <div className="row" style={{ gap: 6, alignItems: 'flex-start' }}><pre className="rule-preview mono small grow" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{cmd}</pre><CopyBtn text={cmd} /></div>
      <details className="small"><summary className="muted" style={{ cursor: 'pointer' }}>En fichier de configuration (traefik.yml) plutôt qu'en arguments</summary>
        <div className="row" style={{ gap: 6, alignItems: 'flex-start', marginTop: 6 }}><pre className="rule-preview mono small grow" style={{ margin: 0 }}>{p.snippet.yaml}</pre><CopyBtn text={p.snippet.yaml} /></div></details>
      {!st.traefik.storageMounted && <div className="muted small">Si Traefik ne tourne pas en root, donnez-lui un dossier où ranger les plugins téléchargés : volume <span className="mono">{p.snippet.volume}</span>.</div>}
    </div>)
}

// Onglet « Plugins » de la page Traefik : tout le catalogue, l'état sur ce nœud, ce qui est placé sur tous les sites.
export default function PluginsTab({ onNewMiddleware }) {
  const q = usePlugins(); const { toast, confirm } = useUi(); const qc = useQueryClient(); const [open, setOpen] = useState(null); const [busy, setBusy] = useState(''); const [run, setRun] = useState(null)
  if (q.isLoading) return <Loading />
  if (q.error) return <div className="banner err">{q.error.message}</div>
  const st = q.data
  const refresh = () => qc.invalidateQueries({ queryKey: ['plugins'] })
  const setGlobal = async (m, on) => {
    const ask = on ? { title: `Placer « ${m.name} » sur tous les sites ?`, message: 'Le middleware est ajouté aux points d\'entrée de Traefik : il s\'applique à TOUS les sites de ce nœud, y compris cette interface. Armadok vérifie d\'abord que Traefik l\'a bien chargé, puis relance Traefik.', confirmLabel: 'Placer et relancer Traefik' }
      : { title: `Retirer « ${m.name} » de tous les sites ?`, message: 'Il ne s\'appliquera plus qu\'aux sites qui le citent eux-mêmes. Traefik est relancé.', confirmLabel: 'Retirer et relancer Traefik' }
    if (!(await confirm(ask))) return
    setBusy(m.name)
    const go = (force) => api.post('/plugins/global', { middleware: m.name, on, force })
    try {
      let r
      try { r = await go(false) } catch (e) {
        if (e.status !== 428 || !(await confirm({ title: 'Placer sans vérification ?', message: e.message, confirmLabel: 'Placer quand même', danger: true }))) throw e
        r = await go(true)
      }
      if (r.job) setRun(r); else refresh()
    } catch (e) { toast(e.message, 'err') } finally { setBusy('') }
  }
  const uninstall = async (p) => {
    if (!(await confirm({ title: `Désinstaller ${p.label} ?`, message: 'Les lignes du plugin sont retirées de la configuration de démarrage de Traefik, puis Traefik est relancé.', confirmLabel: 'Désinstaller' }))) return
    try { const r = await api.post(`/plugins/${p.id}/uninstall`); if (r.job) setRun(r); else refresh() } catch (e) { toast(e.message, 'err') }
  }
  return (
    <div className="col">
      <div className="muted">Des fonctions en plus pour Traefik, choisies et testées : versions fixées, installation guidée. Un plugin s'exécute dans Traefik et voit tout le trafic : seuls ceux de cette liste passent par l'installation guidée.</div>
      {!st.traefik.live && <div className="banner info" style={{ margin: 0 }}>L'API de Traefik n'est pas lue sur ce nœud : Armadok ne peut pas vérifier qu'un plugin est bien chargé (réglage « API Traefik » du nœud).</div>}
      {run && <div className="card"><JobWatch projectId={run.projectId} job={run.job} onDone={(c) => { if (c === 0) toast('Traefik relancé'); setRun(null); refresh() }} /></div>}
      {st.plugins.map((p) => (
        <div key={p.id} className="card col" style={{ gap: 10 }}>
          <div className="row wrap" style={{ gap: 10 }}>
            <span className="muted"><PluginIcon id={p.id} /></span>
            <div className="grow"><div className="row wrap" style={{ gap: 6 }}><b>{p.label}</b><PluginBadges p={p} /></div><div className="muted small">{p.summary}</div></div>
            <a className="btn small ghost" href={p.url} target="_blank" rel="noreferrer" title="Documentation du plugin"><ExternalLink size={13} /></a>
            {p.declared && onNewMiddleware && <Btn small onClick={() => onNewMiddleware(p)}>Nouveau middleware</Btn>}
            <Btn small kind={open === p.id ? 'primary' : ''} onClick={() => setOpen(open === p.id ? null : p.id)}>{p.declared ? 'Réglages' : 'Installer…'}</Btn>
          </div>
          {p.middlewares.length > 0 && <table className="t small"><tbody>{p.middlewares.map((m) => (
            <tr key={m.name}><td><b className="mono">{m.name}</b>{m.error && <div className="small" style={{ color: 'var(--err)' }}>{m.error}</div>}</td><td className="muted">{m.file}</td>
              <td>{m.status === 'enabled' ? <Badge kind="ok">actif</Badge> : m.status === 'unknown' ? <Badge>non vérifié</Badge> : <Badge kind="err">{m.status}</Badge>}</td>
              <td className="actions">{p.global && <label className="row" style={{ gap: 6 }} title="Appliquer à tous les sites du nœud (points d'entrée de Traefik)"><span className="small muted">tous les sites</span><Switch value={m.global} busy={busy === m.name} disabled={!st.canManage || !st.traefik.editable} onChange={(v) => setGlobal(m, v)} /></label>}</td></tr>))}</tbody></table>}
          {p.id === 'crowdsec' && p.declared && <CrowdsecBansSwitch st={st} p={p} />}
          {open === p.id && <div className="col" style={{ gap: 10, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
            <PluginSetup p={p} st={st} />
            {p.declared && st.canManage && st.traefik.editable && <div><Btn small kind="ghost" disabled={p.middlewares.length > 0} title={p.middlewares.length ? 'Supprimez d\'abord ses middlewares' : ''} onClick={() => uninstall(p)}>Désinstaller</Btn></div>}
          </div>}
        </div>))}
      {!st.traefik.editable && st.traefik.found && <div className="muted small">Placer un middleware sur tous les sites modifie la configuration de démarrage de Traefik : possible seulement quand Traefik est un projet dans vos racines de projets.</div>}
      <div className="muted small"><RefreshCw size={11} style={{ verticalAlign: -1 }} /> Traefik {st.traefik.version || 'version inconnue'} · conteneur « {st.traefik.container} » {st.traefik.found ? '' : '(introuvable)'}</div>
    </div>)
}

export function CrowdsecBansSwitch({ st, p }) {
  const { toast, confirm } = useUi(); const qc = useQueryClient(); const [busy, setBusy] = useState(false)
  const on = st.crowdsec?.bans
  const hasGlobal = p.middlewares.some((m) => m.global)
  const flip = async (v) => {
    if (!(await confirm(v ? { title: 'Confier les bannissements à CrowdSec ?', message: 'Les adresses bannies dans Armadok (à la main ou par automod) deviennent des décisions de l\'agent CrowdSec, appliquées par le middleware placé sur tous les sites. Le fichier zz-webui-bans.yml est retiré. Vous gardez la même liste, la même limite et les mêmes durées.', confirmLabel: 'Confier à CrowdSec' }
      : { title: 'Revenir au fichier de Traefik ?', message: 'Les bannissements d\'Armadok sont réécrits dans zz-webui-bans.yml. Les décisions déjà envoyées à CrowdSec y restent jusqu\'à leur échéance.', confirmLabel: 'Revenir au fichier' }))) return
    setBusy(true)
    try { await api.put('/plugins/crowdsec/bans', { on: v }); qc.invalidateQueries({ queryKey: ['plugins'] }); qc.invalidateQueries({ queryKey: ['obs-bans'] }); toast(v ? 'Bannissements confiés à CrowdSec' : 'Bannissements dans le fichier de Traefik') } catch (e) { toast(e.message, 'err') } finally { setBusy(false) }
  }
  return (
    <div className="row wrap" style={{ gap: 8 }}>
      <Switch value={!!on} busy={busy} disabled={!st.canManage || !st.canBans || (!on && !hasGlobal)} onChange={flip} />
      <span className="grow small"><b>Bannissements d'Armadok par CrowdSec</b> <span className="muted">{on ? '— la liste des adresses bannies passe par l\'agent CrowdSec.' : hasGlobal ? '— aujourd\'hui dans le fichier zz-webui-bans.yml.' : '— placez d\'abord un middleware CrowdSec sur tous les sites.'}</span></span>
    </div>)
}

export function NoPlugins() { return <Empty>Aucun plugin.</Empty> }

import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRight, Ban, CheckCircle2, ExternalLink, Globe, Moon, Puzzle, RefreshCw, ShieldAlert, TriangleAlert } from 'lucide-react'
import { api } from '../api.js'
import { useNode } from '../node.jsx'
import { Badge, Btn, CopyBtn, Empty, Loading, Switch, useUi } from './ui.jsx'
import { GUIDES, PLUGIN_UI } from '../traefik/plugins.js'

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

// État d'une étape du guide sur ce nœud : done | todo | blocked | optional | info.
export function stepStatus(x, p, st) {
  const cs = p.companionState
  const anyGlobal = p.middlewares.some((m) => m.global)
  switch (x.id) {
    case 'version': return p.tooOld ? 'blocked' : st.traefik.version ? 'done' : 'todo'
    case 'install': return p.tooOld ? 'blocked' : p.declared && !p.outdated ? 'done' : 'todo'
    case 'companion': return cs?.running ? 'done' : x.needAccessLog && !st.accessLog ? 'blocked' : 'todo'
    case 'middleware': return p.loaded === 'error' ? 'blocked' : p.middlewares.length ? 'done' : 'todo'
    case 'global': return anyGlobal ? 'done' : 'todo'
    case 'where': return anyGlobal ? 'done' : 'info'
    case 'sites': return 'info'
    case 'bans': return st.crowdsec?.bans ? 'done' : 'optional'
    default: return 'info'
  }
}

const STEP_TITLE = { install: 'Installer le plugin dans Traefik', version: 'Vérifier la version de Traefik' }
export const stepTitle = (x) => x.title || STEP_TITLE[x.id] || x.id

// La prochaine étape à faire (ou bloquée), en suivant l'ordre du guide ; « skip » écarte des étapes (ex. le middleware, quand on est en train de le créer).
export function nextStep(p, st, skip = []) {
  for (const x of (GUIDES[p.id]?.steps || []).filter((y) => y.id !== 'version' || p.minTraefik)) {
    if (skip.includes(x.id)) continue
    const k = stepStatus(x, p, st)
    if (k === 'todo' || k === 'blocked') return { ...x, status: k }
  }
  return null
}

// Placer un middleware sur tous les sites (ou l'en retirer) : confirmation, vérification par le serveur, relance de Traefik.
async function doGlobal(m, on, { confirm, toast, setBusy, onJob, refresh }) {
  const ask = on ? { title: `Protéger tous les sites avec « ${m.name} » ?`, message: 'Il s\'appliquera à TOUS les sites de ce nœud, cette interface comprise. Armadok vérifie d\'abord que Traefik l\'a bien chargé, puis relance Traefik (quelques secondes de coupure).', confirmLabel: 'Protéger tous les sites' }
    : { title: `Ne plus appliquer « ${m.name} » à tous les sites ?`, message: 'Il ne protégera plus que les sites auxquels vous l\'avez ajouté vous-même. Traefik est relancé.', confirmLabel: 'Retirer' }
  if (!(await confirm(ask))) return
  setBusy(m.name)
  const go = (force) => api.post('/plugins/global', { middleware: m.name, on, force })
  try {
    let r
    try { r = await go(false) } catch (e) {
      if (e.status !== 428 || !(await confirm({ title: 'Continuer sans vérification ?', message: e.message, confirmLabel: 'Continuer quand même', danger: true }))) throw e
      r = await go(true)
    }
    if (r.job) onJob(r); else refresh()
  } catch (e) { toast(e.message, 'err') } finally { setBusy('') }
}

// Le guide d'installation d'un plugin : ses étapes dans l'ordre (voir GUIDES), l'état de chacune sur ce nœud, et le bouton qui la fait quand Armadok peut la faire.
export function PluginGuide({ p, st, onNewMiddleware, inEditor, onCompanion, onChanged }) {
  const { toast, confirm } = useUi(); const qc = useQueryClient(); const [run, setRun] = useState(null); const [busy, setBusy] = useState(''); const nav = useNavigate()
  const g = GUIDES[p.id] || { steps: [{ id: 'install' }] }
  const manage = st.canManage
  const refresh = () => { qc.invalidateQueries({ queryKey: ['plugins'] }); onChanged?.() }
  const install = async () => {
    if (!(await confirm({ title: `${p.declared ? 'Mettre à jour' : 'Installer'} ${p.label} ?`, message: `Armadok ajoute ${p.module} ${p.version} à la configuration de démarrage de Traefik (l'ancienne version du fichier reste dans l'historique), puis relance Traefik. Tous les sites sont coupés quelques secondes, et peut-être cette interface.`, confirmLabel: 'Installer et relancer Traefik' }))) return
    setBusy('install')
    try { const r = await api.post(`/plugins/${p.id}/install`); if (r.job) setRun({ ...r, what: 'install' }); else refresh() } catch (e) { toast(e.message, 'err') } finally { setBusy('') }
  }
  const companion = async () => {
    setBusy('companion')
    try { const r = await api.post('/plugins/companion', { kind: p.companion }); setRun({ ...r, what: 'companion' }); onCompanion?.(r); toast(`Projet « ${p.companion} » créé : lancement…`) } catch (e) { toast(e.message, 'err') } finally { setBusy('') }
  }
  const cs = p.companionState
  const steps = g.steps.filter((x) => x.id !== 'version' || p.minTraefik)
  const statusOf = (x) => stepStatus(x, p, st)
  const body = (x) => {
    switch (x.id) {
      case 'version': return <div>Ce plugin demande <b>Traefik {p.minTraefik}</b> ou plus récent. Ce nœud : <b>{st.traefik.version || 'version inconnue'}</b>.{p.tooOld && <> Changez l'image de Traefik dans son compose (par exemple <span className="mono">traefik:v3.7</span>), puis relancez-le.</>}</div>
      case 'install':
        if (p.declared && !p.outdated) return <div className="muted">Fait : {p.module} {p.declaredVersion} est déclaré dans Traefik.</div>
        if (!manage) return <div className="muted">Il faut le droit « Gérer les plugins Traefik » : demandez à un administrateur du nœud.</div>
        if (st.traefik.editable) return <div className="col" style={{ gap: 6 }}>
          <div>Un plugin s'ajoute à la configuration de <b>démarrage</b> de Traefik. Votre Traefik est le projet <span className="mono">{st.traefik.project?.dir}</span> : Armadok écrit lui-même les lignes dans <span className="mono">{st.traefik.project?.file}</span>, crée le dossier <span className="mono">plugins-storage</span> (où Traefik range ce qu'il télécharge) et relance Traefik. Au démarrage, Traefik télécharge le plugin depuis GitHub : il lui faut un accès à Internet.</div>
          <div><Btn kind="primary" busy={busy === 'install'} disabled={!!run || p.tooOld} onClick={install}>{p.declared ? `Mettre à jour vers ${p.version}` : 'Installer et relancer Traefik'}</Btn></div></div>
        return <ManualInstall p={p} st={st} />
      case 'companion':
        if (cs?.running) return <div className="muted">Fait : le conteneur « {cs.container} » tourne.</div>
        if (x.needAccessLog && !st.accessLog) return <div>L'agent lit le journal d'accès de Traefik, qui n'est pas activé sur ce nœud. Activez-le d'abord (Aide : « Adresses IP : le journal d'accès de Traefik »), puis revenez ici.</div>
        if (cs?.exists) return <div>Le conteneur « {cs.container} » existe mais il est arrêté : démarrez-le (Projets → {p.companion} → Up).</div>
        return <div className="col" style={{ gap: 6 }}><div>{x.text}</div>
          {manage && st.docker ? <div><Btn busy={busy === 'companion'} disabled={!!run} onClick={companion}>Créer et lancer le projet « {p.companion} »</Btn></div>
            : <div className="muted small">{!st.docker ? 'Ce nœud ne gère pas Docker depuis Armadok : créez ce conteneur à la main, sur le même réseau que Traefik.' : 'Il faut les droits « Gérer les plugins Traefik » et « Importer des projets ».'}</div>}</div>
      case 'middleware':
        if (p.loaded === 'error') return <div className="col" style={{ gap: 4 }}><div>Traefik n'utilise pas ce middleware : {p.problem || 'erreur inconnue'}</div><div className="muted small">Le plus souvent : Traefik n'a pas pu télécharger le plugin (pas d'accès à GitHub) ou il n'a pas été relancé après l'installation. Regardez son journal (Docker → traefik → Logs).</div></div>
        return <div className="col" style={{ gap: 6 }}><div>{x.text}</div>
          {p.middlewares.length > 0 && <div className="muted small">Déjà créé : {p.middlewares.map((m) => m.name).join(', ')}{p.loaded === 'yes' ? ' · chargé par Traefik' : ''}.</div>}
          {inEditor ? <div className="muted small">C'est ce que vous faites ici, juste en dessous.</div>
            : p.declared && onNewMiddleware ? <div><Btn small onClick={() => onNewMiddleware(p)}>{p.middlewares.length ? 'Créer un autre middleware' : 'Créer le middleware'}</Btn></div>
              : !p.declared ? <div className="muted small">Possible une fois le plugin installé (étape 1).</div> : null}</div>
      case 'global': case 'where': {
        if (!p.middlewares.length) return <div className="col" style={{ gap: 4 }}><div>{x.text}</div><div className="muted small">Créez d'abord le middleware (étape précédente).</div></div>
        return <div className="col" style={{ gap: 8 }}><div>{p.middlewares.some((m) => m.global) ? (x.doneText || 'C\'est fait : le middleware s\'applique à tous les sites du nœud.') : x.text}</div>
          {p.middlewares.map((m) => <div key={m.name} className="row wrap" style={{ gap: 8 }}>
            {m.global ? <><Badge kind="ok"><CheckCircle2 size={12} /> « {m.name} » protège tous les sites</Badge>{manage && st.traefik.editable && <Btn small kind="ghost" busy={busy === m.name} disabled={!!run} onClick={() => doGlobal(m, false, { confirm, toast, setBusy, onJob: (r) => setRun({ ...r, what: 'global' }), refresh })}>Retirer</Btn>}</>
              : manage && st.traefik.editable ? <Btn small kind="primary" busy={busy === m.name} disabled={!!run} onClick={() => doGlobal(m, true, { confirm, toast, setBusy, onJob: (r) => setRun({ ...r, what: 'global' }), refresh })}>Protéger tous les sites avec « {m.name} »</Btn>
                : <span className="muted small">« {m.name} » : pas encore sur tous les sites.</span>}</div>)}
          {!st.traefik.editable && <div className="col" style={{ gap: 4 }}><div className="muted small">Armadok ne peut pas modifier votre Traefik : ajoutez cette ligne sous <span className="mono">command:</span> dans son compose (une par point d'entrée), puis relancez-le.</div>
            <Code text={`      - "--entrypoints.websecure.http.middlewares=${p.middlewares[0].name}@file"`} /></div>}
          {x.id === 'where' && <div className="muted small">Ou seulement sur certains sites : Sites → ouvrez le site → Protections → ajoutez « {p.middlewares[0].name} ».</div>}
        </div>
      }
      case 'bans':
        return <div className="col" style={{ gap: 6 }}><div>{x.text}</div>{!inEditor && <CrowdsecBansSwitch st={st} p={p} />}</div>
      default: return <div>{x.text}</div>
    }
  }
  const ICON = { done: <CheckCircle2 size={16} style={{ color: 'var(--ok)' }} />, blocked: <TriangleAlert size={16} style={{ color: 'var(--err)' }} /> }
  return (
    <div className="col" style={{ gap: 12 }}>
      {g.intro && <div className="muted">{g.intro}</div>}
      {!st.traefik.found && <div className="banner warn" style={{ margin: 0 }}>Conteneur Traefik introuvable sur ce nœud (nom attendu : « {st.traefik.container} ») : Armadok ne peut rien faire à sa place, suivez les étapes à la main.</div>}
      <ol className="col" style={{ gap: 12, listStyle: 'none', padding: 0, margin: 0 }}>
        {steps.map((x, i) => { const stt = statusOf(x); return (
          <li key={x.id} className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
            <span style={{ flex: 'none', width: 22, height: 22, borderRadius: 11, display: 'grid', placeItems: 'center', fontSize: 12, fontWeight: 700, background: stt === 'done' ? 'transparent' : 'var(--bg2, rgba(127,127,127,.15))' }}>{ICON[stt] || i + 1}</span>
            <div className="col grow" style={{ gap: 4 }}>
              <div className="row wrap" style={{ gap: 6 }}><b>{stepTitle(x)}</b>{stt === 'done' && <Badge kind="ok">fait</Badge>}{stt === 'blocked' && <Badge kind="err">bloqué</Badge>}{stt === 'optional' && <Badge>facultatif</Badge>}</div>
              <div className="small">{body(x)}</div>
            </div>
          </li>) })}
      </ol>
      {run && <JobWatch projectId={run.projectId} job={run.job} onDone={(c) => { if (c === 0) toast(run.what === 'companion' ? 'Service lancé' : 'Traefik relancé'); setRun(null); refresh() }} />}
      {g.after && <div className="muted small">{g.after}</div>}
      {g.help && <div><Btn small kind="ghost" onClick={() => nav(`/help?q=${encodeURIComponent(g.help)}`)}>Ce guide dans l'aide</Btn></div>}
    </div>)
}

const Code = ({ text }) => <div className="row" style={{ gap: 6, alignItems: 'flex-start' }}><pre className="rule-preview mono small grow" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{text}</pre><CopyBtn text={text} /></div>

// Installation à la main, quand Armadok ne peut pas écrire la configuration de démarrage de Traefik.
function ManualInstall({ p, st }) {
  const cmd = p.snippet.command.map((l) => `      - "${l}"`).join('\n')
  return (
    <div className="col" style={{ gap: 8 }}>
      <div>{st.traefik.found ? 'Votre Traefik n\'est pas un projet dans les racines de projets d\'Armadok (ou sa commande n\'est pas une liste) : Armadok ne peut pas modifier sa configuration de démarrage. À faire à la main :' : 'À faire à la main :'}</div>
      <div><b>1.</b> Ouvrez le <span className="mono">docker-compose.yml</span> de Traefik. Sous <span className="mono">command:</span>, ajoutez ces lignes :</div>
      <Code text={cmd} />
      <div><b>2.</b> Si Traefik ne tourne pas en root (une ligne <span className="mono">user:</span> dans son service), donnez-lui un dossier où ranger les plugins téléchargés : sous <span className="mono">volumes:</span>, ajoutez</div>
      <Code text={`      - "${p.snippet.volume}"`} />
      <div>puis créez le dossier <span className="mono">plugins-storage</span> à côté du compose, appartenant à cet utilisateur.</div>
      <div><b>3.</b> Relancez Traefik, dans le dossier de son compose :</div>
      <Code text="docker compose up -d traefik" />
      <div><b>4.</b> Revenez ici : l'étape passe à « fait ». Traefik doit avoir accès à Internet (GitHub) pour télécharger le plugin.</div>
      <details className="small"><summary className="muted" style={{ cursor: 'pointer' }}>Traefik configuré par un fichier traefik.yml plutôt que par des arguments</summary>
        <div className="col" style={{ gap: 6, marginTop: 6 }}><div>Ajoutez ce bloc à <span className="mono">traefik.yml</span> (fusionnez avec un bloc <span className="mono">experimental:</span> existant), puis relancez Traefik :</div><Code text={p.snippet.yaml} /></div></details>
    </div>)
}

// Onglet « Plugins » de la page Traefik : tout le catalogue, l'état sur ce nœud, ce qui est placé sur tous les sites.
export default function PluginsTab({ onNewMiddleware }) {
  const q = usePlugins(); const { toast, confirm } = useUi(); const qc = useQueryClient(); const [open, setOpen] = useState(null); const [busy, setBusy] = useState(''); const [run, setRun] = useState(null)
  if (q.isLoading) return <Loading />
  if (q.error) return <div className="banner err">{q.error.message}</div>
  const st = q.data
  const refresh = () => qc.invalidateQueries({ queryKey: ['plugins'] })
  const setGlobal = (m, on) => doGlobal(m, on, { confirm, toast, setBusy, onJob: setRun, refresh })
  const uninstall = async (p) => {
    if (!(await confirm({ title: `Désinstaller ${p.label} ?`, message: 'Les lignes du plugin sont retirées de la configuration de démarrage de Traefik, puis Traefik est relancé.', confirmLabel: 'Désinstaller' }))) return
    try { const r = await api.post(`/plugins/${p.id}/uninstall`); if (r.job) setRun(r); else refresh() } catch (e) { toast(e.message, 'err') }
  }
  return (
    <div className="col">
      <div className="muted">Des fonctions en plus pour Traefik, choisies et essayées (versions fixées). Pour chacune, « Installer (guide pas à pas) » montre les étapes dans l'ordre, ce qui est déjà fait sur ce nœud, et fait à votre place ce qu'Armadok peut faire. Un plugin tourne dans Traefik et voit tout le trafic : seuls ceux de cette liste ont un guide.</div>
      {!st.traefik.live && <div className="banner info" style={{ margin: 0 }}>L'API de Traefik n'est pas lue sur ce nœud : Armadok ne peut pas vérifier qu'un plugin est bien chargé (réglage « API Traefik » du nœud).</div>}
      {run && <div className="card"><JobWatch projectId={run.projectId} job={run.job} onDone={(c) => { if (c === 0) toast('Traefik relancé'); setRun(null); refresh() }} /></div>}
      {st.plugins.map((p) => (
        <div key={p.id} className="card col" style={{ gap: 10 }}>
          <div className="row wrap" style={{ gap: 10 }}>
            <span className="muted"><PluginIcon id={p.id} /></span>
            <div className="grow"><div className="row wrap" style={{ gap: 6 }}><b>{p.label}</b><PluginBadges p={p} /></div><div className="muted small">{p.summary}</div></div>
            <a className="btn small ghost" href={p.url} target="_blank" rel="noreferrer" title="Documentation du plugin"><ExternalLink size={13} /></a>
            {p.declared && onNewMiddleware && <Btn small onClick={() => onNewMiddleware(p)}>Nouveau middleware</Btn>}
            <Btn small kind={open === p.id ? 'primary' : ''} onClick={() => setOpen(open === p.id ? null : p.id)}>{open === p.id ? 'Fermer le guide' : p.declared ? 'Guide et état' : 'Installer (guide pas à pas)'}</Btn>
          </div>
          {p.middlewares.length > 0 && <table className="t small"><tbody>{p.middlewares.map((m) => (
            <tr key={m.name}><td><b className="mono">{m.name}</b>{m.error && <div className="small" style={{ color: 'var(--err)' }}>{m.error}</div>}</td><td className="muted">{m.file}</td>
              <td>{m.status === 'enabled' ? <Badge kind="ok">actif</Badge> : m.status === 'unknown' ? <Badge>non vérifié</Badge> : <Badge kind="err">{m.status}</Badge>}</td>
              <td className="actions">{p.global && <label className="row" style={{ gap: 6 }} title="Appliquer à tous les sites du nœud (points d'entrée de Traefik)"><span className="small muted">protège tous les sites</span><Switch value={m.global} busy={busy === m.name} disabled={!st.canManage || !st.traefik.editable} onChange={(v) => setGlobal(m, v)} /></label>}</td></tr>))}</tbody></table>}
          {(() => { const n = nextStep(p, st); return n && p.declared && open !== p.id ? (
            <div className="row wrap" style={{ gap: 8, padding: '8px 10px', borderRadius: 8, background: n.status === 'blocked' ? 'color-mix(in srgb, var(--err) 10%, transparent)' : 'color-mix(in srgb, var(--info) 10%, transparent)' }}>
              {n.status === 'blocked' ? <TriangleAlert size={15} style={{ color: 'var(--err)' }} /> : <ArrowRight size={15} style={{ color: 'var(--info)' }} />}
              <span className="grow small"><b>{n.status === 'blocked' ? 'Bloqué' : 'À faire ensuite'} :</b> {stepTitle(n)}</span>
              <Btn small kind="primary" onClick={() => setOpen(p.id)}>Continuer</Btn></div>) : null })()}
          {open === p.id && <div className="col" style={{ gap: 10, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
            <PluginGuide p={p} st={st} onNewMiddleware={onNewMiddleware} />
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

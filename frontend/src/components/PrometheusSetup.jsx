import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Activity, ArrowRight, Box, Check, CheckCircle2, ChevronDown, Loader2, Plug, RotateCw, ShieldCheck, Sparkles, XCircle } from 'lucide-react'
import { api } from '../api.js'
import { useNode } from '../node.jsx'
import { useGo } from '../lib/nav.js'
import { Btn, Modal, useUi } from './ui.jsx'
import { JobWatch } from './PluginsPanel.jsx'

// Installer Prometheus en un clic : un projet « prometheus » qui lit Traefik, les métriques de Traefik activées, l'adresse branchée dans « Ce nœud ».
// Proposé une fois sur la Surveillance (refus définitif possible) ; toujours accessible depuis l'aide et « Ce nœud ».

export function usePromSetup(enabled = true) {
  const { node } = useNode()
  return useQuery({ queryKey: ['prom-setup', node?.id], queryFn: () => api.get('/obs/prometheus/setup'), enabled: !!node && enabled, retry: false, staleTime: 30000 })
}

const STEPS = [
  { id: 'project', icon: Box, title: 'Un projet Prometheus', desc: 'Créé dans vos projets et lancé. Il garde 15 jours de mesures, sans rien publier sur Internet.', done: 'Un Prometheus tourne déjà : il est réutilisé.' },
  { id: 'traefik', icon: Activity, title: 'Traefik partage ses mesures', desc: 'Requêtes, erreurs, lenteur, site par site. Traefik redémarre une fois (quelques secondes).', done: 'Traefik partage déjà ses mesures.' },
  { id: 'link', icon: Plug, title: 'Branché à Armadok', desc: 'Les graphiques, l\'Explorateur et les alertes de trafic s\'allument dans la Surveillance.', done: 'Déjà branché.' },
]

function Flow({ steps, state }) {
  return (
    <div className="prom-flow">
      {STEPS.map((s, i) => {
        const done = steps?.[s.id]?.done; const st = state?.[s.id]
        const Ic = s.icon
        return (
          <div key={s.id} className="prom-flow-item">
            {i > 0 && <span className="prom-flow-arrow"><ArrowRight size={14} /></span>}
            <span className={'prom-flow-ic ' + (st === 'err' ? 'err' : done || st === 'ok' ? 'ok' : '')}>
              {st === 'run' ? <Loader2 size={16} className="spin" /> : st === 'err' ? <XCircle size={16} /> : done || st === 'ok' ? <Check size={16} /> : <Ic size={16} />}
            </span>
            <span className="small"><b>{s.title}</b></span>
          </div>
        )
      })}
    </div>
  )
}

// La carte de proposition, en haut de la Surveillance.
export function PromOffer() {
  const q = usePromSetup(); const qc = useQueryClient(); const { confirm, toast } = useUi(); const [open, setOpen] = useState(false)
  const s = q.data
  if (!s || !s.available || !s.canRun || s.dismissed || s.connected) return null
  const refuse = async () => {
    if (!(await confirm({ title: 'Ne plus proposer ?', message: 'Cette proposition ne reviendra plus. Si vous changez d\'avis, le même bouton vous attend dans Aide → Fonctionnalités facultatives → « Métriques et alertes : Prometheus ».', confirmLabel: 'Ne plus proposer' }))) return
    try { await api.put('/obs/prometheus/offer', { dismissed: true }); qc.invalidateQueries({ queryKey: ['prom-setup'] }); toast('C\'est noté : vous le retrouverez dans l\'aide') } catch (e) { toast(e.message, 'err') }
  }
  return (
    <>
      <div className="prom-offer">
        <div className="prom-offer-ic"><Activity size={26} /></div>
        <div className="col grow" style={{ gap: 10, minWidth: 0 }}>
          <div>
            <h3 style={{ margin: 0 }}>Des graphiques de trafic, en un clic</h3>
            <p className="muted" style={{ margin: '4px 0 0' }}>Armadok peut installer Prometheus pour vous : requêtes, erreurs, lenteur et alertes, pour chaque site. Rien à copier, rien à configurer.</p>
          </div>
          <Flow steps={s.steps} />
          <div className="row wrap" style={{ gap: 8 }}>
            <Btn kind="primary" onClick={() => setOpen(true)}><Sparkles size={15} /> Installer pour moi</Btn>
            <Btn kind="ghost" onClick={refuse}>Non merci</Btn>
            <span className="muted small"><ShieldCheck size={13} style={{ verticalAlign: -2 }} /> Rien n'est publié sur Internet{s.steps.traefik.restart ? ' · Traefik redémarre une fois' : ''}</span>
          </div>
        </div>
      </div>
      {open && <PromWizard onClose={() => setOpen(false)} />}
    </>
  )
}

// Un bouton qui ouvre l'assistant (aide, « Ce nœud ») : présent même si la proposition a été refusée.
export function PromSetupButton({ label = 'Installer Prometheus pour moi', small = true }) {
  const q = usePromSetup(); const [open, setOpen] = useState(false)
  const s = q.data
  if (!s) return null
  if (s.connected) return <span className="row small" style={{ gap: 6, color: 'var(--ok)' }}><CheckCircle2 size={14} /> Prometheus est branché sur ce nœud{s.url ? <> (<code>{s.url}</code>)</> : ''}.</span>
  if (!s.available) return s.reason ? <span className="muted small">{s.reason}</span> : null
  if (!s.canRun) return <span className="muted small">Un administrateur de la plateforme peut l'installer en un clic.</span>
  return <><Btn small={small} kind="primary" onClick={() => setOpen(true)}><Sparkles size={14} /> {label}</Btn>{open && <PromWizard onClose={() => setOpen(false)} />}</>
}

// L'assistant : ce qui va être fait (et ce qui l'est déjà), puis le déroulé en direct, puis la vérification.
export function PromWizard({ onClose }) {
  const q = usePromSetup(); const qc = useQueryClient(); const { toast } = useUi(); const go = useGo()
  const [phase, setPhase] = useState('plan'); const [root, setRoot] = useState(''); const [jobs, setJobs] = useState([])
  const [state, setState] = useState({}); const [err, setErr] = useState(''); const [check, setCheck] = useState(null)
  const s = q.data
  const roots = s?.roots || []
  const needRoot = s && !s.steps?.project?.done && roots.length > 1
  const mark = (id, v) => setState((x) => ({ ...x, [id]: v }))

  const start = async () => {
    setErr(''); setPhase('run')
    const st = s.steps
    setState({ project: st.project.done ? 'ok' : 'run', traefik: st.traefik.done ? 'ok' : 'run', link: st.link.done ? 'ok' : 'run', verify: 'wait' })
    try {
      const r = await api.post('/obs/prometheus/setup', { root: root || null })
      setJobs(r.jobs)
      if (!r.jobs.some((j) => j.what === 'prometheus')) mark('project', 'ok')
      if (!r.jobs.some((j) => j.what === 'traefik')) mark('traefik', 'ok')
      mark('link', 'ok')
    } catch (e) {
      setErr(e.message); setState((x) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, v === 'run' ? 'err' : v]))); setPhase('fail')
    }
  }
  const jobDone = (what, code) => mark(what === 'prometheus' ? 'project' : 'traefik', code === 0 ? 'ok' : 'err')

  // Quand tout est lancé : on attend que Prometheus réponde et lise Traefik (jusqu'à une minute).
  const allOk = phase === 'run' && ['project', 'traefik', 'link'].every((k) => state[k] === 'ok')
  const anyErr = ['project', 'traefik'].some((k) => state[k] === 'err')
  useEffect(() => {
    if (anyErr && phase === 'run') { setPhase('fail'); setErr('Une étape a échoué : ouvrez le détail ci-dessous pour voir pourquoi.') }
  }, [anyErr, phase])
  useEffect(() => {
    if (!allOk) return undefined
    let stop = false; let n = 0
    mark('verify', 'run')
    const tick = async () => {
      n += 1
      try {
        const r = await api.post('/obs/test')
        if (stop) return
        setCheck(r)
        if (r.up > 0) { mark('verify', 'ok'); setPhase('done'); qc.invalidateQueries(); return }
      } catch { /* pas encore prêt */ }
      if (n >= 20) { mark('verify', 'slow'); setPhase('done'); qc.invalidateQueries(); return }
      if (!stop) setTimeout(tick, 3000)
    }
    tick()
    return () => { stop = true }
  }, [allOk]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!s) return <Modal title="Installer Prometheus" onClose={onClose}><div className="empty"><Loader2 className="spin" /></div></Modal>

  const rows = [...STEPS, { id: 'verify', icon: ShieldCheck, title: 'Vérification', desc: 'Armadok attend que Prometheus réponde et lise Traefik.' }]
  const footer = phase === 'plan'
    ? <><Btn kind="ghost" onClick={onClose}>Annuler</Btn><Btn kind="primary" disabled={needRoot && !root} onClick={start}><Sparkles size={15} /> Lancer l'installation</Btn></>
    : phase === 'done' ? <><Btn kind="ghost" onClick={onClose}>Fermer</Btn><Btn kind="primary" onClick={() => { onClose(); go('/monitoring') }}>Voir la surveillance <ArrowRight size={14} /></Btn></>
      : phase === 'fail' ? <><Btn kind="ghost" onClick={onClose}>Fermer</Btn><Btn onClick={() => { setPhase('plan'); setState({}); setJobs([]); qc.invalidateQueries({ queryKey: ['prom-setup'] }) }}><RotateCw size={14} /> Réessayer</Btn></>
        : <Btn kind="ghost" disabled><Loader2 size={14} className="spin" /> Installation en cours…</Btn>

  return (
    <Modal title="Installer Prometheus" onClose={phase === 'run' ? undefined : onClose} footer={footer}>
      {phase === 'done' ? (
        <div className="prom-done">
          <div className="prom-done-ic"><CheckCircle2 size={34} /></div>
          <h3>Prometheus est branché</h3>
          <p className="muted">{state.verify === 'ok' ? `Il lit déjà Traefik (${check?.up} cible en ligne). Les premières courbes apparaissent d'ici une minute.` : 'Tout est installé. Prometheus met parfois un peu plus de temps à démarrer : si la Surveillance reste vide, le bouton « Tester » de « Ce nœud » vous dira où ça coince.'}</p>
        </div>
      ) : (
        <div className="col" style={{ gap: 14 }}>
          {phase === 'plan' && <p className="muted" style={{ margin: 0 }}>Voici ce qu'Armadok va faire. Les étapes déjà en place sont simplement sautées.</p>}
          <div className="prom-steps">
            {rows.map((r, i) => {
              const done = s.steps?.[r.id]?.done && phase === 'plan'
              const st = phase === 'plan' ? (done ? 'ok' : '') : state[r.id]
              const Ic = r.icon
              return (
                <div key={r.id} className={'prom-step ' + (st || '')}>
                  <span className="prom-step-ic">{st === 'run' ? <Loader2 size={17} className="spin" /> : st === 'ok' ? <Check size={17} /> : st === 'err' ? <XCircle size={17} /> : <Ic size={17} />}</span>
                  <div className="grow" style={{ minWidth: 0 }}>
                    <b>{i + 1}. {r.title}</b>
                    <div className="muted small">{done ? r.done : st === 'slow' ? 'Prometheus ne répond pas encore : il finit sans doute de démarrer.' : r.desc}</div>
                    {r.id === 'project' && phase === 'plan' && needRoot && (
                      <select className="input" style={{ marginTop: 8, maxWidth: 360 }} value={root} onChange={(e) => setRoot(e.target.value)}>
                        <option value="">Dans quel dossier créer le projet ?</option>
                        {roots.map((x) => <option key={x} value={x}>{x}</option>)}
                      </select>
                    )}
                  </div>
                  {phase === 'plan' && <span className={'badge ' + (done ? 'ok' : '')}>{done ? 'déjà fait' : 'à faire'}</span>}
                </div>
              )
            })}
          </div>
          {phase === 'plan' && s.network?.length > 0 && <div className="muted small">Réseaux Docker rejoints : {s.network.map((n) => <code key={n} style={{ marginRight: 4 }}>{n}</code>)} (celui de Traefik pour le lire, celui d'Armadok pour l'interroger).</div>}
          {err && <div className="banner err">{err}</div>}
          {jobs.filter((j) => j.job).length > 0 && (
            <details className="prom-detail" open={phase === 'fail'}>
              <summary><ChevronDown size={14} /> Voir le détail</summary>
              {jobs.filter((j) => j.job).map((j) => (
                <div key={j.job} className="col" style={{ gap: 4, marginTop: 8 }}>
                  <b className="small">{j.what === 'prometheus' ? 'Lancement de Prometheus' : 'Redémarrage de Traefik'}</b>
                  <JobWatch projectId={j.projectId} job={j.job} onDone={(c) => { jobDone(j.what, c); if (c !== 0) toast(j.what === 'prometheus' ? 'Prometheus n\'a pas démarré' : 'Traefik n\'a pas redémarré', 'err') }} />
                </div>
              ))}
            </details>
          )}
        </div>
      )}
    </Modal>
  )
}

import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, Globe, GripVertical, Plus, X, Zap } from 'lucide-react'
import { api } from '../api.js'
import { Badge, Btn, Info, useUi } from './ui.jsx'
import { JobWatch, usePlugins } from './PluginsPanel.jsx'
import { humanOf, techName } from '../traefik/human.js'

const short = (ref) => (ref.endsWith('@file') ? ref.slice(0, -5) : ref)

// Les middlewares appliqués à TOUS les sites, dans l'ordre : une chaîne « to-all-sites » placée une fois pour toutes sur les points d'entrée de Traefik.
// On réordonne, ajoute, retire ici, puis on enregistre : la chaîne est relue à chaud (seule la toute première mise en place relance Traefik).
export default function AllSitesChain({ items }) {
  const q = usePlugins(); const qc = useQueryClient(); const { toast, confirm } = useUi()
  const st = q.data
  const saved = st?.allSites?.middlewares || []
  const [draft, setDraft] = useState(null); const [busy, setBusy] = useState(false); const [run, setRun] = useState(null)
  const [pick, setPick] = useState(''); const [dropAt, setDropAt] = useState(null); const dragFrom = useRef(null)
  const savedKey = saved.join(',')
  useEffect(() => { setDraft(null) }, [savedKey])
  if (!st?.allSites || !st.traefik?.found) return null

  const list = draft ?? saved
  const dirty = draft !== null && draft.join(',') !== savedKey
  const canEdit = st.canManage && (st.allSites.hot || st.traefik.editable) && !run
  const byName = Object.fromEntries(items.filter((i) => i.kind === 'middlewares' && i.proto === 'http').map((i) => [i.name, i]))
  const choices = items.filter((i) => i.kind === 'middlewares' && i.proto === 'http' && !i.disabled && i.name !== st.allSites.chain && !list.includes(`${i.name}@file`))
    .sort((a, b) => a.name.localeCompare(b.name))
  const move = (from, to) => { if (to < 0 || to >= list.length || from === to) return; const n = [...list]; const [x] = n.splice(from, 1); n.splice(to, 0, x); setDraft(n) }
  const refresh = () => { qc.invalidateQueries(); setDraft(null) }

  const save = async () => {
    if (!st.allSites.hot && !(await confirm({ title: 'Mettre en place la chaîne « tous les sites » ?', message: `Première fois : les middlewares déjà placés sur les points d'entrée passent dans la chaîne « ${st.allSites.chain} » (fichier zz-webui-all-sites.yml), et la commande de Traefik n'en garde plus qu'un. Traefik est relancé une seule fois (quelques secondes de coupure) ; ensuite, chaque changement est appliqué tout de suite, sans relance.`, confirmLabel: 'Mettre en place et relancer' }))) return
    setBusy(true)
    const go = (force) => api.put('/plugins/global', { middlewares: list, force })
    try {
      let r
      try { r = await go(false) } catch (e) {
        if (e.status !== 428 || !(await confirm({ title: 'Continuer sans vérification ?', message: e.message, confirmLabel: 'Continuer quand même', danger: true }))) throw e
        r = await go(true)
      }
      if (r.job) setRun(r)
      else { toast(r.hot ? 'Appliqué à tous les sites, sans relancer Traefik' : 'Enregistré'); refresh() }
    } catch (e) { toast(e.message, 'err') } finally { setBusy(false) }
  }

  const where = (e, i) => { const b = e.currentTarget.getBoundingClientRect(); return e.clientY < b.top + b.height / 2 ? i : i + 1 }
  return (
    <div className="card col" style={{ gap: 10, marginBottom: 18 }}>
      <div className="row">
        <Globe size={16} />
        <b className="grow">Appliqués à tous les sites <Info>{`Ces middlewares passent sur CHAQUE requête de ce nœud, avant ceux propres à chaque site, dans cet ordre (du haut vers le bas) : le premier qui refuse arrête la requête.\nIls sont regroupés dans une chaîne « ${st.allSites.chain} » placée sur les points d'entrée (${(st.traefik.entrypoints || []).join(', ')}) : la modifier ne relance pas Traefik.\nUn middleware ajouté est d'abord vérifié : s'il était cassé, tous les sites tomberaient.`}</Info></b>
        {st.allSites.hot ? <Badge kind="ok" title="Modifications appliquées à chaud"><Zap size={11} /> sans relance</Badge>
          : saved.length > 0 && <Badge kind="warn" title="Les middlewares sont encore écrits directement dans la commande de Traefik : le premier enregistrement les passe dans la chaîne (une relance)">dans la commande de Traefik</Badge>}
      </div>
      {list.length === 0 && <span className="muted small">Aucun : chaque site n'a que ses propres middlewares.</span>}
      <div className="col" style={{ gap: 4 }}>
        {list.map((ref, i) => {
          const m = byName[short(ref)]
          return (
            <div key={ref} className={'row rrow' + (dropAt === i ? ' drop-before' : dropAt === i + 1 && i === list.length - 1 ? ' drop-after' : '')} style={{ gap: 8, padding: '6px 8px', border: '1px solid var(--border)', borderRadius: 8 }}
              onDragOver={(e) => { if (dragFrom.current === null) return; e.preventDefault(); setDropAt(where(e, i)) }}
              onDrop={(e) => { const f = dragFrom.current; dragFrom.current = null; setDropAt(null); if (f === null) return; let t = where(e, i); if (t > f) t -= 1; move(f, t) }}>
              {canEdit && <span className="grip" draggable title="Glisser pour changer l'ordre" onDragStart={(e) => { dragFrom.current = i; e.dataTransfer.effectAllowed = 'move' }} onDragEnd={() => { dragFrom.current = null; setDropAt(null) }}><GripVertical size={15} /></span>}
              <Badge>{i + 1}</Badge>
              <span className="grow ellipsis"><b>{short(ref)}</b>{m ? <span className="muted small"> · {techName(m.type)} · {humanOf(m.type)[0]}</span> : !ref.endsWith('@file') ? <span className="muted small"> · fourni par {ref.split('@')[1]}</span> : <Badge kind="warn">introuvable</Badge>}</span>
              {canEdit && <>
                <Btn kind="ghost" small icon title="Monter" disabled={i === 0} onClick={() => move(i, i - 1)}><ArrowUp size={14} /></Btn>
                <Btn kind="ghost" small icon title="Descendre" disabled={i === list.length - 1} onClick={() => move(i, i + 1)}><ArrowDown size={14} /></Btn>
                <Btn kind="ghost" small icon title="Retirer de tous les sites" onClick={() => setDraft(list.filter((x) => x !== ref))}><X size={14} /></Btn>
              </>}
            </div>
          )
        })}
      </div>
      {canEdit && (
        <div className="row wrap" style={{ gap: 8 }}>
          <select className="input" style={{ maxWidth: 320 }} value={pick} onChange={(e) => setPick(e.target.value)} disabled={list.length >= st.allSites.max}>
            <option value="">Ajouter un middleware…</option>
            {choices.map((i) => <option key={i.name} value={i.name}>{i.name} — {techName(i.type)}</option>)}
          </select>
          <Btn small disabled={!pick} onClick={() => { setDraft([...list, `${pick}@file`]); setPick('') }}><Plus size={14} /> Ajouter</Btn>
          <span className="grow" />
          {dirty && <Btn small kind="ghost" onClick={() => setDraft(null)}>Annuler</Btn>}
          <Btn small kind="primary" busy={busy} disabled={!dirty && st.allSites.hot} onClick={save}>{st.allSites.hot ? 'Enregistrer' : 'Mettre en place la chaîne'}</Btn>
        </div>
      )}
      {st.canManage && !st.allSites.hot && !st.traefik.editable && <span className="muted small">Le Traefik de ce nœud n'est pas un projet Compose dans les racines de projets : Armadok ne peut pas placer la chaîne.</span>}
      {run && <JobWatch projectId={run.projectId} job={run.job} onDone={(c) => { if (c === 0) toast('Chaîne en place, Traefik relancé'); setRun(null); refresh() }} />}
    </div>
  )
}

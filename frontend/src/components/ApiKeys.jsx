import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Copy, Eye, KeyRound, Pencil, Plus, ShieldCheck, SlidersHorizontal, Trash2 } from 'lucide-react'
import { api } from '../api.js'
import { Badge, Btn, Field, Info, Modal, useUi } from './ui.jsx'
import { ago } from '../lib/features.js'
import { fmtDate } from '../lib/util.js'

const Seg2 = ({ value, onChange, options }) => <div className="seg">{options.map(([v, l]) => <button type="button" key={v} className={value === v ? 'active' : ''} onClick={() => onChange(v)}>{l}</button>)}</div>
const DAYS = [[30, '30 jours'], [90, '90 jours'], [365, '1 an'], [null, 'Sans expiration']]

// Mon compte → Clés d'accès IA : des jetons personnels pour brancher Armadok à un assistant. Une clé n'a jamais plus de droits que la personne.
export default function ApiKeys({ user }) {
  const { toast, confirm } = useUi(); const qc = useQueryClient(); const [add, setAdd] = useState(false)
  const q = useQuery({ queryKey: ['api-keys'], queryFn: () => api.get('/keys'), retry: false })
  const del = useMutation({ mutationFn: (id) => api.del(`/keys/${id}`), onSuccess: () => { qc.invalidateQueries({ queryKey: ['api-keys'] }); toast('Clé révoquée : elle ne marche plus') }, onError: (e) => toast(e.message, 'err') })
  const d = q.data
  if (!d || (!d.canCreate && d.keys.length === 0)) return null
  const names = Object.fromEntries(d.nodes.map((n) => [n.id, n.name]))
  const revoke = async (k) => { if (await confirm({ title: `Révoquer « ${k.name} » ?`, message: 'Tout assistant qui l\'utilise perdra aussitôt l\'accès. Cette action est définitive.', confirmLabel: 'Révoquer', danger: true })) del.mutate(k.id) }
  return (
    <div className="col">
      <div className="row"><h3 className="grow"><KeyRound size={16} style={{ verticalAlign: -2 }} /> Clés d'accès IA <Info>{'Une clé permet à un assistant (Claude Code, Claude Desktop…) d\'utiliser Armadok À VOTRE PLACE, jamais avec plus de droits que vous.\nElle n\'agit que sur les nœuds où vous avez le droit « Accès par l\'IA » et que vous cochez à la création. Elle ne peut jamais toucher à votre compte, aux clés, au terminal ni aux accès d\'urgence.\nLa créer demande la double authentification ; la retirer révoque toutes vos clés.'}</Info></h3>
        {d.canCreate && <Btn small kind="primary" disabled={d.keys.length >= d.max} onClick={() => setAdd(true)}><Plus size={14} /> Nouvelle clé</Btn>}</div>
      {d.canCreate && !d.twoFactor && <div className="banner warn" style={{ margin: 0 }}><ShieldCheck size={16} /> Activez d'abord la double authentification (ci-dessus) : elle est exigée pour créer une clé.</div>}
      {d.canCreate && d.twoFactor && d.nodes.length === 0 && <div className="muted small">Vous n'avez le droit « Accès par l'IA » sur aucun nœud : demandez-le à son propriétaire (Droits → membre).</div>}
      {d.keys.length === 0 ? <div className="muted small">Aucune clé pour l'instant.</div> : (
        <div className="col" style={{ gap: 6 }}>{d.keys.map((k) => (
          <div key={k.id} className="row wrap" style={{ gap: 8, padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 8, opacity: k.expired ? 0.55 : 1 }}>
            <div className="grow"><b>{k.name}</b> <span className="mono muted small">{k.prefix}…</span>
              <div className="muted small">{k.nodes ? k.nodes.map((id) => names[id] || 'nœud retiré').join(', ') : 'Tous mes nœuds avec accès IA'} · {k.expired ? <span style={{ color: 'var(--err)' }}>expirée</span> : k.expiresAt ? `expire le ${fmtDate(k.expiresAt * 1000)}` : 'sans expiration'} · {k.lastUsed ? `utilisée ${ago(k.lastUsed)}` : 'jamais utilisée'}</div></div>
            {k.scope === 'custom' ? <Badge kind={k.readOnly ? 'info' : 'warn'} title={k.caps.join(', ')}><SlidersHorizontal size={11} /> {k.caps.length} droit{k.caps.length > 1 ? 's' : ''}{k.readOnly ? ' · lecture' : ''}</Badge>
              : <Badge kind={k.scope === 'read' ? 'info' : 'warn'}>{k.scope === 'read' ? <><Eye size={11} /> lecture seule</> : <><Pencil size={11} /> mêmes droits que moi</>}</Badge>}
            <Btn small kind="ghost" icon title="Révoquer" onClick={() => revoke(k)}><Trash2 size={14} /></Btn>
          </div>))}</div>)}
      {add && <NewKey nodes={d.nodes} onClose={() => setAdd(false)} onDone={() => qc.invalidateQueries({ queryKey: ['api-keys'] })} />}
    </div>)
}

function Snippet({ text }) {
  const { toast } = useUi()
  return <div className="row" style={{ gap: 8, alignItems: 'flex-start' }}><pre className="rule-preview mono grow" style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-all', userSelect: 'all' }}>{text}</pre>
    <Btn small kind="ghost" icon title="Copier" onClick={() => { navigator.clipboard?.writeText(text); toast('Copié') }}><Copy size={14} /></Btn></div>
}

// Les droits un à un, rangés comme dans « Droits » : cocher un droit coche ce dont il dépend, décocher un droit décoche ce qui en dépend.
function CapsPicker({ value, onChange }) {
  const q = useQuery({ queryKey: ['rights-catalog'], queryFn: () => api.get('/rights/catalog'), staleTime: 600000 })
  const cat = q.data
  if (!cat) return <div className="muted small">Chargement des droits…</div>
  const info = Object.fromEntries(cat.groups.flatMap((g) => g.caps.map((c) => [c.key, c])))
  const read = new Set(cat.readOnly); const sens = new Set(cat.mfaSensitive); const no = new Set([...cat.ownerOnly, 'ai.access'])
  const deps = (k, seen = new Set()) => { for (const r of info[k]?.requires || []) if (!seen.has(r)) { seen.add(r); deps(r, seen) } return seen }
  const set = (keys, on) => { const n = new Set(value); for (const k of keys) { if (on) { n.add(k); deps(k).forEach((d) => n.add(d)) } else { n.delete(k); for (const o of [...n]) if (deps(o).has(k)) n.delete(o) } } onChange(n) }
  const groups = cat.groups.filter((g) => g.id !== 'ai').map((g) => ({ ...g, caps: g.caps.filter((c) => !no.has(c.key)) })).filter((g) => g.caps.length)
  const nRead = [...value].filter((k) => read.has(k)).length
  return (
    <div className="automod-pace col" style={{ gap: 8 }}>
      <div className="row wrap" style={{ gap: 8 }}>
        <b className="grow">{value.size} droit{value.size > 1 ? 's' : ''} <span className="muted small" style={{ fontWeight: 400 }}>({nRead} de lecture, {value.size - nRead} d'action)</span></b>
        <Btn small kind="ghost" onClick={() => set([...read].filter((k) => info[k] && !no.has(k)), true)}>Cocher toute la lecture</Btn>
        <Btn small kind="ghost" disabled={!value.size} onClick={() => onChange(new Set())}>Tout décocher</Btn>
      </div>
      {groups.map((g) => {
        const keys = g.caps.map((c) => c.key); const on = keys.filter((k) => value.has(k)).length
        return (
          <details key={g.id} open={on > 0} className="card" style={{ padding: '6px 10px' }}>
            <summary style={{ cursor: 'pointer' }}><b>{g.label}</b> <span className="muted small">{on}/{keys.length}</span></summary>
            <div className="col" style={{ gap: 4, marginTop: 6 }}>
              <div className="row" style={{ gap: 8 }}><Btn small kind="ghost" onClick={() => set(keys, true)}>Tout</Btn><Btn small kind="ghost" onClick={() => set(keys, false)}>Rien</Btn></div>
              {g.caps.map((c) => (
                <label key={c.key} className="row" style={{ gap: 8, alignItems: 'flex-start' }} title={c.hint}>
                  <input type="checkbox" checked={value.has(c.key)} onChange={(e) => set([c.key], e.target.checked)} style={{ marginTop: 3 }} />
                  <span className="grow">{c.label} {read.has(c.key) ? <Badge kind="info">lecture</Badge> : sens.has(c.key) ? <Badge kind="err">sensible</Badge> : null}</span>
                </label>))}
            </div>
          </details>)
      })}
    </div>)
}

function NewKey({ nodes, onClose, onDone }) {
  const { toast } = useUi()
  const [name, setName] = useState(''); const [scope, setScope] = useState('read'); const [caps, setCaps] = useState(() => new Set()); const [all, setAll] = useState(true); const [pick, setPick] = useState(() => new Set())
  const [days, setDays] = useState(90); const [code, setCode] = useState(''); const [made, setMade] = useState(null); const [copied, setCopied] = useState(false)
  const go = useMutation({ mutationFn: () => api.post('/keys', { name, scope, ...(scope === 'custom' ? { caps: [...caps] } : {}), nodes: all ? null : [...pick], days, code: code.replace(/\s/g, '') }), onSuccess: (r) => { setMade(r); onDone() }, onError: (e) => toast(e.message, 'err') })
  const url = `${window.location.origin}/api/mcp`
  const ok = name.trim() && (scope !== 'custom' || caps.size > 0) && code.replace(/\s/g, '').length >= 6 && (all || pick.size > 0)
  if (made) return (
    <Modal title="Votre clé est prête" onClose={onClose} footer={<Btn kind="primary" onClick={onClose}>J'ai copié ma clé</Btn>}>
      <div className="col gap-lg">
        <div className="banner warn" style={{ margin: 0 }}>Copiez-la maintenant : elle ne sera <b>plus jamais affichée</b>. Perdue, il faudra en créer une autre.</div>
        <div className="rule-preview mono" style={{ wordBreak: 'break-all', userSelect: 'all' }}>{made.key}</div>
        <div><Btn onClick={() => { navigator.clipboard?.writeText(made.key); setCopied(true) }}>{copied ? <><Check size={14} /> Copiée</> : <><Copy size={14} /> Copier la clé</>}</Btn></div>
        {!window.location.protocol.startsWith('https') && !/^(localhost|127\.)/.test(window.location.hostname) && <div className="banner warn" style={{ margin: 0 }}>Vous êtes ici en HTTP : n'utilisez pas cette adresse hors de votre réseau, la clé y circulerait en clair. Passez par l'adresse HTTPS d'Armadok.</div>}
        <div className="muted small">Traitez-la comme un mot de passe : quiconque la possède agit comme vous, dans les limites choisies.</div>
        <div className="col"><b>La brancher à votre assistant</b><div className="muted small">Serveur MCP d'Armadok : <code>{url}</code>. Cette adresse doit être joignable, <b>en HTTPS</b> hors de votre machine, depuis l'ordinateur de l'assistant (voir l'Aide : « Brancher un assistant IA »). Pour Claude Code, une commande à coller dans un terminal :</div>
          <Snippet text={`claude mcp add --transport http armadok ${url} --header "Authorization: Bearer ${made.key}"`} />
          <div className="muted small">Pour Claude Desktop, Cursor et les autres, dans leur fichier de configuration MCP :</div>
          <Snippet text={JSON.stringify({ mcpServers: { armadok: { type: 'http', url, headers: { Authorization: `Bearer ${made.key}` } } } }, null, 2)} />
        </div>
      </div>
    </Modal>)
  return (
    <Modal title="Nouvelle clé d'accès IA" onClose={onClose} footer={<><Btn onClick={onClose}>Annuler</Btn><Btn kind="primary" busy={go.isPending} disabled={!ok} onClick={() => go.mutate()}>Créer la clé</Btn></>}>
      <div className="col gap-lg">
        <Field label="Nom" help="Pour la reconnaître : « Claude Code, portable », « Cursor »…"><input className="input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="Mon assistant" autoFocus /></Field>
        <div className="col"><b>Ce qu'elle peut faire</b>
          <Seg2 value={scope} onChange={setScope} options={[['read', 'Lecture seule (conseillé)'], ['custom', 'Personnalisé…'], ['full', 'Mêmes droits que moi']]} />
          {scope === 'custom' && <CapsPicker value={caps} onChange={setCaps} />}
          <div className="muted small">{scope === 'custom' ? 'Elle ne peut faire QUE ce qui est coché, et seulement si vous le pouvez vous-même sur le nœud : un droit coché que vous n\'avez pas reste sans effet.' : scope === 'read' ? 'Elle peut tout consulter (sites, projets, surveillance…) mais ne modifie rien.' : 'Elle peut aussi agir : créer, modifier, supprimer, bannir… tout ce que vous pouvez faire sur les nœuds choisis. Un assistant peut se tromper : choisissez-la en connaissance de cause.'}</div></div>
        <div className="col"><b>Sur quels nœuds</b>
          <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Tous mes nœuds où j'ai le droit « Accès par l'IA »</label>
          {!all && nodes.map((n) => <label key={n.id} className="row" style={{ gap: 6, marginLeft: 22 }}><input type="checkbox" checked={pick.has(n.id)} onChange={(e) => setPick((o) => { const s = new Set(o); if (e.target.checked) s.add(n.id); else s.delete(n.id); return s })} /> {n.name}</label>)}</div>
        <div className="col"><b>Durée de validité</b><Seg2 value={days} onChange={setDays} options={DAYS} />
          {days === null && <div className="muted small" style={{ color: 'var(--err)' }}>Sans expiration, une clé perdue reste dangereuse jusqu'à sa révocation.</div>}</div>
        <Field label="Code de double authentification" help="Le code à 6 chiffres de votre application, ou un code de secours."><input className="input mono" style={{ letterSpacing: 3, textAlign: 'center', maxWidth: 160 }} value={code} onChange={(e) => setCode(e.target.value)} placeholder="000000" inputMode="numeric" autoComplete="one-time-code" /></Field>
      </div>
    </Modal>)
}

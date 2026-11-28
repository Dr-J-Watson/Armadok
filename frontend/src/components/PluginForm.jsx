import { useState } from 'react'
import { ArrowLeft, KeyRound, Wrench } from 'lucide-react'
import { api } from '../api.js'
import { Btn, useUi } from './ui.jsx'
import SchemaForm from './SchemaForm.jsx'
import { PluginBadges, PluginGuide, PluginIcon, usePlugins } from './PluginsPanel.jsx'
import { PLUGIN_UI } from '../traefik/plugins.js'

// Le type « Plugin » d'un middleware : on choisit dans le catalogue (installation guidée puis formulaire), ou « autre plugin » en YAML brut.
export default function PluginForm({ value, onChange, ctx, rawFields }) {
  const q = usePlugins(); const { toast } = useUi()
  const key = Object.keys(value || {})[0]
  const plugins = q.data?.plugins || []
  const p = plugins.find((x) => x.key === key)
  const [raw, setRaw] = useState(!!key && !!q.data && !p)
  const [setup, setSetup] = useState(null)
  const ui = p ? PLUGIN_UI[p.id] : null

  if (raw || (key && q.data && !p)) return (
    <div className="col">
      <div><Btn small kind="ghost" onClick={() => { setRaw(false); onChange({}) }}><ArrowLeft size={14} /> Plugins du catalogue</Btn></div>
      <div className="muted small">Un plugin hors catalogue : il doit déjà être déclaré dans la configuration de démarrage de Traefik. Écrivez son nom puis ses réglages.</div>
      <SchemaForm fields={rawFields} value={value} onChange={onChange} ctx={ctx} />
    </div>)

  if (!key) return (
    <div className="col">
      <h3>Quel plugin ?</h3>
      {q.isLoading && <div className="muted small">Lecture de l'état des plugins…</div>}
      {q.error && <div className="banner warn" style={{ margin: 0 }}>{q.error.message}</div>}
      <div className="mwgrid">
        {plugins.map((x) => (
          <button type="button" key={x.id} className="mwcard" onClick={() => onChange({ [x.key]: { ...(PLUGIN_UI[x.id]?.defaults || {}) } })}>
            <span className="ic"><PluginIcon id={x.id} /></span>
            <span className="grow"><b>{x.label}</b><span className="muted small">{x.summary}</span><span className="row wrap small" style={{ gap: 4, marginTop: 4 }}><PluginBadges p={x} /></span></span>
          </button>))}
        <button type="button" className="mwcard other" onClick={() => setRaw(true)}><span className="ic"><Wrench size={18} /></span><span className="grow"><b>Autre plugin…</b><span className="muted small">Un plugin hors catalogue, déjà déclaré dans Traefik : réglages en YAML.</span></span></button>
      </div>
    </div>)

  if (!p) return <div className="muted small">Lecture de l'état des plugins…</div>
  const body = value[key] || {}
  const setBody = (v) => onChange({ [key]: v || {} })
  const showSetup = setup ?? (!p.declared || p.outdated || p.loaded === 'error')
  const fillKey = async () => {
    try { const r = await api.get('/plugins/crowdsec/key'); setBody({ ...body, crowdsecLapiKey: r.key, crowdsecLapiHost: body.crowdsecLapiHost || r.lapiHost }); toast('Clé de l\'agent remplie') } catch (e) { toast(e.message, 'err') }
  }
  return (
    <div className="col gap-lg">
      <div className="mwhead"><span className="ic"><PluginIcon id={p.id} /></span>
        <div className="grow"><div className="row wrap" style={{ gap: 6 }}><b>{p.label}</b><PluginBadges p={p} /></div><div className="muted small">{p.summary}</div></div>
        <Btn small onClick={() => onChange({})}><ArrowLeft size={14} /> Changer</Btn></div>
      {showSetup ? <div className="card col" style={{ gap: 8 }}><PluginGuide inEditor p={p} st={q.data} onCompanion={(r) => r.lapiKey && setBody({ ...body, crowdsecLapiKey: r.lapiKey, crowdsecLapiHost: r.lapiHost })} />
        {p.declared && <div><Btn small kind="ghost" onClick={() => setSetup(false)}>Masquer le guide</Btn></div>}</div>
        : <div><Btn small kind="ghost" onClick={() => setSetup(true)}>Guide d'installation et état du plugin</Btn></div>}
      {p.id === 'crowdsec' && !body.crowdsecLapiKey && q.data?.canManage && q.data?.crowdsec?.project && <div><Btn small onClick={fillKey}><KeyRound size={13} /> Remplir la clé de l'agent créé par Armadok</Btn></div>}
      <SchemaForm key={key} fields={ui.fields} value={body} onChange={setBody} ctx={ctx} show={ui.show} />
      {p.global && <div className="muted small">Pour qu'il s'applique à tous les sites du nœud d'un coup : Traefik → Plugins → « tous les sites », une fois enregistré et chargé par Traefik. Sinon, ajoutez-le aux sites voulus comme toute protection.</div>}
    </div>)
}

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ShieldAlert, Trash2 } from 'lucide-react'
import { api } from '../api.js'
import { useNode } from '../node.jsx'
import { Badge, Btn, Copyable, useUi } from './ui.jsx'
import { CrowdsecBansSwitch, usePlugins } from './PluginsPanel.jsx'

const ORIGIN = { crowdsec: 'détection locale', cscli: 'posée à la main', CAPI: 'liste communautaire', lists: 'liste d\'abonnement', appsec: 'pare-feu applicatif' }

// Sur la page des adresses bannies : quand CrowdSec est installé, le mode des bannissements et ce que l'agent a décidé de lui-même.
export default function CrowdsecBans() {
  const { can } = useNode()
  const pl = usePlugins(can('traefik.all'))
  const cs = pl.data?.plugins?.find((p) => p.id === 'crowdsec')
  const on = !!pl.data?.crowdsec?.bans
  const q = useQuery({ queryKey: ['crowdsec-decisions'], queryFn: () => api.get('/plugins/crowdsec/decisions'), enabled: on, refetchInterval: 60000, retry: false })
  const { toast, confirm } = useUi(); const qc = useQueryClient()
  if (!cs?.declared) return null
  const own = (d) => d.origin === 'cscli' && /armadok/i.test(d.scenario || '')
  const rows = (q.data?.decisions || []).filter((d) => !own(d))
  const lift = async (d) => {
    if (!(await confirm({ title: `Lever la décision CrowdSec pour ${d.value} ?`, message: 'L\'agent pourra la reprendre s\'il détecte de nouveau un comportement suspect.', confirmLabel: 'Lever' }))) return
    try { await api.post('/plugins/crowdsec/lift', { ip: d.value }); qc.invalidateQueries({ queryKey: ['crowdsec-decisions'] }); toast('Décision levée') } catch (e) { toast(e.message, 'err') }
  }
  return (
    <div className="card col" style={{ gap: 10 }}>
      <div className="row" style={{ gap: 8 }}><ShieldAlert size={16} /><b className="grow">CrowdSec</b>{on ? <Badge kind="ok">bannissements par CrowdSec</Badge> : <Badge>bannissements dans le fichier de Traefik</Badge>}</div>
      <CrowdsecBansSwitch st={pl.data} p={cs} />
      {on && q.error && <div className="banner warn" style={{ margin: 0 }}>Agent CrowdSec injoignable : {q.error.message}</div>}
      {on && q.data && <>
        <div className="muted small">En plus de vos bannissements, l'agent bloque de lui-même les adresses qu'il détecte (et la liste partagée par la communauté, comptée à part par CrowdSec). {rows.length ? `${rows.length} décision${rows.length > 1 ? 's' : ''} en cours :` : 'Aucune décision de sa part en ce moment.'}</div>
        {rows.length > 0 && <div className="card flush"><table className="t small"><thead><tr><th>Adresse</th><th>Origine</th><th>Raison</th><th>Reste</th><th /></tr></thead><tbody>
          {rows.slice(0, 200).map((d) => <tr key={d.id}><td className="mono"><Copyable text={d.value}><b>{d.value}</b></Copyable>{d.country && <span className="muted"> · {d.country}</span>}</td><td>{ORIGIN[d.origin] || d.origin}</td><td className="muted">{d.scenario}</td><td>{d.duration}</td>
            <td className="actions">{q.data.canBan && <Btn small kind="ghost" onClick={() => lift(d)}><Trash2 size={13} /> Lever</Btn>}</td></tr>)}</tbody></table></div>}
      </>}
    </div>)
}

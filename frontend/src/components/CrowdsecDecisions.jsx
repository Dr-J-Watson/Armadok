import { useQuery } from '@tanstack/react-query'
import { ShieldAlert } from 'lucide-react'
import { api } from '../api.js'
import { useNode } from '../node.jsx'
import { Badge } from './ui.jsx'
import { CrowdsecBansSwitch, usePlugins } from './PluginsPanel.jsx'

export const ORIGIN = { crowdsec: 'détection locale', cscli: 'posée à la main', CAPI: 'liste communautaire', lists: 'liste d\'abonnement', appsec: 'pare-feu applicatif' }

// « 3h14m54s », « 167h59m », « 850ms » -> secondes (null si illisible ou négatif)
export function durationSec(s) {
  const m = String(s || '').match(/^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/)
  if (!m || !s) return null
  return (Number(m[1] || 0) * 3600) + (Number(m[2] || 0) * 60) + Number(m[3] || 0) + Number(m[4] || 0) / 1000
}

// Ce que l'agent CrowdSec a décidé de lui-même (hors bannissements d'Armadok, déjà dans la liste d'Armadok), prêt à fusionner dans la liste des bannies.
export function useCrowdsecDecisions() {
  const { can } = useNode()
  const pl = usePlugins(can('traefik.all'))
  const cs = pl.data?.plugins?.find((p) => p.id === 'crowdsec')
  const on = !!cs?.declared && !!pl.data?.crowdsec?.bans
  const q = useQuery({ queryKey: ['crowdsec-decisions'], queryFn: () => api.get('/plugins/crowdsec/decisions'), enabled: on, refetchInterval: 60000, retry: false })
  const own = (d) => d.origin === 'cscli' && /armadok/i.test(d.scenario || '')
  const now = Date.now() / 1000
  const rows = on ? (q.data?.decisions || []).filter((d) => !own(d)).map((d) => {
    const left = durationSec(d.duration)
    return { key: `c:${d.id}`, kind: 'crowdsec', ip: d.value, reason: d.scenario, origin: ORIGIN[d.origin] || d.origin, country: d.country, expires: left == null ? null : now + left }
  }) : []
  return { on, rows, canLift: !!q.data?.canBan, error: on ? q.error : null, loading: on && q.isLoading }
}

// Sur la page des adresses bannies : quand CrowdSec est installé, le mode des bannissements (les décisions de l'agent sont dans la liste, marquées « CrowdSec »).
export default function CrowdsecBans({ error, count }) {
  const { can } = useNode()
  const pl = usePlugins(can('traefik.all'))
  const cs = pl.data?.plugins?.find((p) => p.id === 'crowdsec')
  if (!cs?.declared) return null
  const on = !!pl.data?.crowdsec?.bans
  return (
    <div className="card col" style={{ gap: 8 }}>
      <div className="row" style={{ gap: 8 }}><ShieldAlert size={16} /><b className="grow">CrowdSec</b>{on ? <Badge kind="ok">bannissements par CrowdSec</Badge> : <Badge>bannissements dans le fichier de Traefik</Badge>}</div>
      <CrowdsecBansSwitch st={pl.data} p={cs} />
      {on && error && <div className="banner warn" style={{ margin: 0 }}>Agent CrowdSec injoignable : {error.message}</div>}
      {on && !error && <div className="muted small">L'agent bloque aussi de lui-même les adresses qu'il détecte : {count ? <>{count} décision{count > 1 ? 's' : ''} en cours, dans la liste ci-dessous (marquée{count > 1 ? 's' : ''} <b>CrowdSec</b>)</> : 'aucune en ce moment'}. La liste partagée par la communauté est comptée à part par CrowdSec.</div>}
    </div>)
}

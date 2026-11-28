import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { CheckCircle2, ChevronRight, Eye, EyeOff, KeyRound, Plus, TriangleAlert, X } from 'lucide-react'
import { api } from '../api.js'
import { useNode } from '../node.jsx'
import { Badge, Btn, Info, Seg, Switch, useUi } from './ui.jsx'
import { Chips } from './SchemaForm.jsx'
import { COUNTRY_CODES, countryName } from '../lib/countries.js'

// Formulaires des plugins du catalogue : une question par réglage, en français courant ; le détail technique est dans les bulles (i).
const LAN = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']
// Adresses de Cloudflare (cloudflare.com/ips) : derrière Cloudflare, l'adresse du visiteur n'est crue que si la requête vient d'elles.
const CLOUDFLARE = ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
  '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32']

const set = (v, k, x) => { const n = { ...(v || {}) }; if (x === undefined || x === '' || (Array.isArray(x) && !x.length)) delete n[k]; else n[k] = x; return n }

function Section({ title, tip, children, right }) {
  return (
    <div className="card col" style={{ gap: 10, padding: 14 }}>
      <div className="row" style={{ gap: 6 }}><b className="grow">{title}{tip && <Info>{tip}</Info>}</b>{right}</div>
      {children}
    </div>)
}

// Une ligne « question → interrupteur ».
function Toggle({ label, tip, value, onChange }) {
  return <label className="row" style={{ gap: 10, cursor: 'pointer' }}><Switch value={!!value} onChange={onChange} /><span className="grow">{label}{tip && <Info>{tip}</Info>}</span></label>
}

function Advanced({ children }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="col" style={{ gap: 10 }}>
      <button type="button" className="row muted small" style={{ gap: 4, background: 'none', border: 0, padding: 0, cursor: 'pointer', color: 'inherit' }} onClick={() => setOpen(!open)}>
        <ChevronRight size={14} style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }} /> Réglages avancés (rarement utiles)</button>
      {open && <div className="card col" style={{ gap: 10, padding: 14 }}>{children}</div>}
    </div>)
}

const Small = ({ label, tip, children }) => <label className="col" style={{ gap: 4 }}><span className="small"><b>{label}</b>{tip && <Info>{tip}</Info>}</span>{children}</label>

function IpList({ value, onChange, placeholder }) {
  const has = LAN.every((x) => (value || []).includes(x))
  return (
    <div className="col" style={{ gap: 6 }}>
      <Chips value={value || []} onChange={onChange} placeholder={placeholder || 'Adresse ou réseau, puis Entrée (ex. 203.0.113.7)'} />
      {!has && <div><Btn small kind="ghost" onClick={() => onChange([...new Set([...(value || []), ...LAN])])}><Plus size={13} /> Ajouter le réseau local</Btn></div>}
    </div>)
}

// ------------------------------------------------------------------ CrowdSec
export function CrowdsecForm({ value: v, onChange, st }) {
  const { toast } = useUi(); const [show, setShow] = useState(false)
  const up = (k, x) => onChange(set(v, k, x))
  const fillKey = async () => {
    try { const r = await api.get('/plugins/crowdsec/key'); onChange({ ...v, crowdsecLapiKey: r.key, crowdsecLapiHost: v.crowdsecLapiHost || r.lapiHost }); toast('Clé de l\'agent remplie') } catch (e) { toast(e.message, 'err') }
  }
  const failOpen = v.streamStartupBlock === false && Number(v.updateMaxFailure) === -1
  const setFail = (open) => onChange(open ? { ...v, streamStartupBlock: false, updateMaxFailure: -1 } : set(set(v, 'streamStartupBlock'), 'updateMaxFailure'))
  const proxies = v.forwardedHeadersTrustedIPs || []
  const behindCf = CLOUDFLARE.every((x) => proxies.includes(x))
  const otherProxies = proxies.filter((x) => !CLOUDFLARE.includes(x))
  const canFill = st?.canManage && st?.crowdsec?.project
  return (
    <div className="col" style={{ gap: 12 }}>
      <Section title="Connexion à l'agent CrowdSec" tip="Le plugin demande à l'agent CrowdSec (un conteneur à part) si un visiteur est bloqué. Il lui faut l'adresse de l'agent et sa clé."
        right={v.crowdsecLapiKey ? <Badge kind="ok"><CheckCircle2 size={12} /> clé renseignée</Badge> : <Badge kind="warn">clé manquante</Badge>}>
        {!v.crowdsecLapiKey && <div className="row wrap" style={{ gap: 8 }}>
          {canFill ? <Btn small kind="primary" onClick={fillKey}><KeyRound size={13} /> Remplir automatiquement</Btn> : null}
          <span className="muted small">{canFill ? 'Avec la clé de l\'agent créé par Armadok.' : 'La clé est la valeur BOUNCER_KEY_TRAEFIK du .env du projet crowdsec.'}</span></div>}
        <div className="fgrid">
          <Small label="Clé" tip="Clé secrète que l'agent accepte. Créée par Armadok dans le .env du projet crowdsec, ou par « cscli bouncers add traefik »."><div className="row" style={{ gap: 4 }}>
            <input className="input mono grow" type={show ? 'text' : 'password'} autoComplete="off" value={v.crowdsecLapiKey || ''} onChange={(e) => up('crowdsecLapiKey', e.target.value)} placeholder="clé du bouncer" />
            <Btn small kind="ghost" icon title={show ? 'Masquer' : 'Afficher'} onClick={() => setShow(!show)}>{show ? <EyeOff size={14} /> : <Eye size={14} />}</Btn></div></Small>
          <Small label="Adresse de l'agent" tip="Nom du conteneur de l'agent et port de son API, sur le même réseau Docker que Traefik."><input className="input mono" value={v.crowdsecLapiHost || ''} onChange={(e) => up('crowdsecLapiHost', e.target.value)} placeholder="crowdsec:8080" /></Small>
        </div>
      </Section>

      <Section title="Protection">
        <Toggle label="Bloquer les adresses signalées par CrowdSec" value={v.enabled} onChange={(x) => up('enabled', x)} />
        <Toggle label="Analyser aussi le contenu des requêtes (pare-feu applicatif)" tip="Repère les injections et les failles connues dans les requêtes elles-mêmes, pas seulement les adresses. Demande le composant AppSec de l'agent (prévu dans le projet créé par Armadok). Un peu plus lent." value={v.crowdsecAppsecEnabled} onChange={(x) => up('crowdsecAppsecEnabled', x || undefined)} />
      </Section>

      <Section title="Si l'agent ne répond plus" tip="Agent arrêté, en mise à jour ou en panne : faut-il laisser passer tout le monde, ou bloquer tout le monde par prudence ?">
        <Seg value={failOpen ? 'open' : 'closed'} onChange={(x) => setFail(x === 'open')} options={[{ id: 'open', label: 'Laisser passer (conseillé)' }, { id: 'closed', label: 'Tout bloquer' }]} />
        <div className="muted small">{failOpen ? 'Vos sites restent joignables ; la dernière liste connue continue de s\'appliquer.' : <span style={{ color: 'var(--err)' }}><TriangleAlert size={12} style={{ verticalAlign: -2 }} /> Tous les visiteurs reçoivent une erreur 403, y compris vous sur cette interface, tant que l'agent ne répond pas.</span>}</div>
      </Section>

      <Section title="Ne jamais bloquer" tip="Ces adresses passent toujours, même si CrowdSec les signale. Mettez-y vos propres adresses pour ne jamais vous bloquer.">
        <IpList value={v.clientTrustedIPs} onChange={(x) => up('clientTrustedIPs', x)} />
      </Section>

      <Section title="Vos sites passent-ils par Cloudflare ?" tip="Derrière Cloudflare, Traefik voit l'adresse de Cloudflare, pas celle du visiteur. En lui indiquant les adresses de Cloudflare, le plugin lit la vraie adresse du visiteur (en-tête X-Forwarded-For), et seulement quand la requête vient bien de Cloudflare.">
        <Toggle label="Oui, mes sites sont derrière Cloudflare" value={behindCf} onChange={(x) => up('forwardedHeadersTrustedIPs', x ? [...new Set([...otherProxies, ...CLOUDFLARE])] : otherProxies)} />
        <Small label="Autre proxy devant Traefik" tip="Adresse d'un autre relais (répartiteur de charge, autre proxy) dont on croit l'en-tête X-Forwarded-For."><Chips value={otherProxies} onChange={(x) => up('forwardedHeadersTrustedIPs', [...(behindCf ? CLOUDFLARE : []), ...x])} placeholder="Aucun (le plus courant)" /></Small>
      </Section>

      <Advanced>
        <Small label="Façon d'interroger l'agent" tip="Liste recopiée : le plugin recopie régulièrement la liste des adresses bloquées (rapide, conseillé). Question à chaque visiteur : il demande à l'agent pour chaque nouvelle adresse (plus réactif, plus de charge).">
          <Seg value={v.crowdsecMode || 'live'} onChange={(x) => up('crowdsecMode', x)} options={[{ id: 'stream', label: 'Liste recopiée' }, { id: 'live', label: 'Question à chaque visiteur' }]} /></Small>
        <div className="fgrid">
          {(v.crowdsecMode || 'live') === 'stream' && <Small label="Recopier la liste toutes les (secondes)"><input className="input" type="number" min={10} value={v.updateIntervalSeconds ?? ''} placeholder="60" onChange={(e) => up('updateIntervalSeconds', e.target.value === '' ? undefined : Number(e.target.value))} /></Small>}
          {v.crowdsecAppsecEnabled && <Small label="Adresse du pare-feu applicatif"><input className="input mono" value={v.crowdsecAppsecHost || ''} placeholder="crowdsec:7422" onChange={(e) => up('crowdsecAppsecHost', e.target.value)} /></Small>}
          <Small label="Protocole vers l'agent"><Seg value={v.crowdsecLapiScheme || 'http'} onChange={(x) => up('crowdsecLapiScheme', x)} options={[{ id: 'http', label: 'http' }, { id: 'https', label: 'https' }]} /></Small>
          <Small label="Code renvoyé à un visiteur bloqué"><input className="input" type="number" value={v.remediationStatusCode ?? ''} placeholder="403" onChange={(e) => up('remediationStatusCode', e.target.value === '' ? undefined : Number(e.target.value))} /></Small>
          <Small label="Détail du journal de Traefik"><select className="select" value={v.logLevel || ''} onChange={(e) => up('logLevel', e.target.value)}><option value="">normal</option><option value="DEBUG">tout (dépannage)</option><option value="WARN">avertissements seulement</option><option value="ERROR">erreurs seulement</option></select></Small>
        </div>
      </Advanced>
    </div>)
}

// ------------------------------------------------------------------ Blocage par pays
function CountryPicker({ value, onChange }) {
  const list = useMemo(() => COUNTRY_CODES.map((c) => [c, countryName(c)]).sort((a, b) => a[1].localeCompare(b[1], 'fr')), [])
  const flag = (c) => String.fromCodePoint(...[...c].map((x) => 0x1f1e6 + x.charCodeAt(0) - 65))
  const cur = value || []
  return (
    <div className="col" style={{ gap: 8 }}>
      {cur.length > 0 && <div className="row wrap" style={{ gap: 6 }}>{cur.map((c) => <Badge key={c}>{flag(c)} {countryName(c)} <X size={12} style={{ cursor: 'pointer', verticalAlign: -2 }} onClick={() => onChange(cur.filter((x) => x !== c))} /></Badge>)}</div>}
      <select className="select" value="" onChange={(e) => e.target.value && onChange([...cur, e.target.value])}>
        <option value="">{cur.length ? 'Ajouter un pays…' : 'Choisir un pays…'}</option>
        {list.filter(([c]) => !cur.includes(c)).map(([c, n]) => <option key={c} value={c}>{n}</option>)}
      </select>
    </div>)
}

export function GeoblockForm({ value: v, onChange }) {
  const up = (k, x) => onChange(set(v, k, x))
  const allow = v.defaultAllow === false
  return (
    <div className="col" style={{ gap: 12 }}>
      <Section title="Que faire ?">
        <Seg value={allow ? 'allow' : 'block'} onChange={(x) => onChange({ ...v, defaultAllow: x !== 'allow' })} options={[{ id: 'block', label: 'Bloquer certains pays' }, { id: 'allow', label: 'N\'autoriser que certains pays' }]} />
        <div className="muted small">{allow ? 'Seuls les visiteurs des pays choisis passent. Attention à vos déplacements et aux services extérieurs (supervision, webhooks).' : 'Les visiteurs des pays choisis reçoivent une erreur 403 ; tous les autres passent.'}</div>
      </Section>
      <Section title={allow ? 'Pays autorisés' : 'Pays bloqués'} right={<span className="muted small">{(allow ? v.allowedCountries : v.blockedCountries)?.length || 0} pays</span>}>
        <CountryPicker value={allow ? v.allowedCountries : v.blockedCountries} onChange={(x) => up(allow ? 'allowedCountries' : 'blockedCountries', x)} />
      </Section>
      <Section title="Exceptions">
        <Toggle label="Toujours laisser passer le réseau local" value={v.allowPrivate} onChange={(x) => up('allowPrivate', x)} />
        <Toggle label="Bloquer une adresse dont le pays est inconnu" tip="Rare (adresses récentes ou réservées). Désactivé : elle passe." value={v.banIfError} onChange={(x) => up('banIfError', x)} />
        <Small label="Adresses toujours autorisées" tip="Quel que soit leur pays : vos serveurs, votre supervision…"><Chips value={v.allowedIPBlocks || []} onChange={(x) => up('allowedIPBlocks', x)} placeholder="Adresse ou réseau, puis Entrée" /></Small>
      </Section>
      <Advanced>
        <Toggle label="Seulement indiquer le pays, sans bloquer" tip="Ajoute un en-tête X-IPCountry aux requêtes (pour votre application) et ne bloque personne." value={v.mode === 'enrich'} onChange={(x) => up('mode', x ? 'enrich' : 'block')} />
        <div className="fgrid">
          <Small label="Adresses toujours bloquées"><Chips value={v.blockedIPBlocks || []} onChange={(x) => up('blockedIPBlocks', x)} placeholder="Adresse ou réseau" /></Small>
          <Small label="Chemins jamais bloqués" tip="Expression régulière, par exemple ^/\.well-known/ pour laisser passer les validations de certificats."><input className="input mono" value={v.excludedPathsRegex || ''} onChange={(e) => up('excludedPathsRegex', e.target.value)} placeholder="^/\.well-known/" /></Small>
          <Small label="Code renvoyé"><input className="input" type="number" value={v.disallowedStatusCode ?? ''} placeholder="403" onChange={(e) => up('disallowedStatusCode', e.target.value === '' ? undefined : Number(e.target.value))} /></Small>
        </div>
      </Advanced>
    </div>)
}

// ------------------------------------------------------------------ fail2ban
const DUR = (opts) => opts.map(([id, label]) => <option key={id} value={id}>{label}</option>)
export function Fail2banForm({ value: v, onChange }) {
  const r = v.rules || {}
  const upR = (k, x) => onChange({ ...v, rules: set(r, k, x) })
  const allow = (v.allowlist || {}).ip || []
  return (
    <div className="col" style={{ gap: 12 }}>
      <Section title="Quand bannir ?">
        <Toggle label="Bannissement automatique activé" value={r.enabled} onChange={(x) => upR('enabled', x)} />
        <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
          <span>Bannir une adresse après</span>
          <input className="input" type="number" min={1} style={{ width: 70 }} value={r.maxretry ?? ''} onChange={(e) => upR('maxretry', e.target.value === '' ? undefined : Number(e.target.value))} />
          <span>erreurs en</span>
          <select className="select" style={{ width: 'auto' }} value={r.findtime || '10m'} onChange={(e) => upR('findtime', e.target.value)}>{DUR([['1m', '1 minute'], ['5m', '5 minutes'], ['10m', '10 minutes'], ['30m', '30 minutes'], ['1h', '1 heure']])}</select>
          <span>, pendant</span>
          <select className="select" style={{ width: 'auto' }} value={r.bantime || '3h'} onChange={(e) => upR('bantime', e.target.value)}>{DUR([['10m', '10 minutes'], ['1h', '1 heure'], ['3h', '3 heures'], ['12h', '12 heures'], ['24h', '1 jour'], ['168h', '1 semaine']])}</select>
        </div>
        <div className="muted small">Une « erreur », c'est une réponse en 400 à 499 : mot de passe refusé, page inexistante, accès interdit…</div>
      </Section>
      <Section title="Ne jamais bannir" tip="Vos adresses : pour ne jamais vous bannir vous-même en vous trompant de mot de passe.">
        <IpList value={allow} onChange={(x) => onChange(set(v, 'allowlist', x.length ? { ...(v.allowlist || {}), ip: x } : undefined))} />
      </Section>
      <Advanced>
        <Small label="Réponses comptées comme erreurs" tip="Codes HTTP séparés par des virgules, intervalles permis."><input className="input mono" value={r.statuscode || ''} placeholder="400,401,403-499" onChange={(e) => upR('statuscode', e.target.value)} /></Small>
        <Small label="Adresses toujours bannies"><Chips value={(v.denylist || {}).ip || []} onChange={(x) => onChange(set(v, 'denylist', x.length ? { ip: x } : undefined))} placeholder="Adresse ou réseau" /></Small>
      </Advanced>
    </div>)
}

// ------------------------------------------------------------------ Sablier
function ContainerPicker({ value, onChange }) {
  const { hasModule } = useNode()
  const q = useQuery({ queryKey: ['docker-containers-pick'], queryFn: () => api.get('/docker/containers'), enabled: hasModule('docker'), staleTime: 30000, retry: false })
  const cur = String(value || '').split(',').map((x) => x.trim()).filter(Boolean)
  const toggle = (n) => onChange((cur.includes(n) ? cur.filter((x) => x !== n) : [...cur, n]).join(','))
  const skip = (c) => c.protected || ['crowdsec', 'sablier'].includes(c.name)
  const groups = {}
  for (const c of q.data?.containers || []) if (!skip(c)) (groups[c.project || 'Sans projet'] ||= []).push(c)
  if (!hasModule('docker') || q.error) return <Small label="Noms des conteneurs" tip="Séparés par des virgules."><input className="input mono" value={value || ''} onChange={(e) => onChange(e.target.value)} placeholder="blog-web,blog-db" /></Small>
  return (
    <div className="col" style={{ gap: 8 }}>
      {Object.entries(groups).sort(([a], [b]) => a.localeCompare(b)).map(([g, cs]) => (
        <div key={g} className="col" style={{ gap: 4 }}><span className="muted small">{g}</span>
          <div className="row wrap" style={{ gap: 6 }}>{cs.map((c) => <label key={c.name} className="row" style={{ gap: 6, cursor: 'pointer' }}><input type="checkbox" checked={cur.includes(c.name)} onChange={() => toggle(c.name)} /><span className="mono small">{c.name}</span></label>)}</div></div>))}
      {cur.filter((n) => !(q.data?.containers || []).some((c) => c.name === n)).map((n) => <div key={n} className="small" style={{ color: 'var(--warn)' }}>« {n} » n'existe pas sur ce nœud.</div>)}
    </div>)
}

export function SablierForm({ value: v, onChange }) {
  const up = (k, x) => onChange(set(v, k, x))
  const page = !v.blocking
  const dyn = v.dynamic || {}
  return (
    <div className="col" style={{ gap: 12 }}>
      <Section title="Quels conteneurs mettre en veille ?" tip="Tous les conteneurs de l'application : ils s'arrêtent et redémarrent ensemble. Traefik, Armadok, CrowdSec et Sablier ne sont pas proposés.">
        <ContainerPicker value={v.names} onChange={(x) => up('names', x)} />
      </Section>
      <Section title="Quand ?">
        <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}><span>Mettre en veille après</span>
          <select className="select" style={{ width: 'auto' }} value={v.sessionDuration || '30m'} onChange={(e) => up('sessionDuration', e.target.value)}>{DUR([['5m', '5 minutes'], ['15m', '15 minutes'], ['30m', '30 minutes'], ['1h', '1 heure'], ['2h', '2 heures'], ['6h', '6 heures'], ['24h', '1 jour']])}</select>
          <span>sans visite.</span></div>
      </Section>
      <Section title="Pendant le réveil, le visiteur voit…">
        <Seg value={page ? 'page' : 'wait'} onChange={(x) => onChange(x === 'page' ? set({ ...v, dynamic: dyn }, 'blocking') : set({ ...v, blocking: { timeout: '1m' } }, 'dynamic'))}
          options={[{ id: 'page', label: 'Une page d\'attente' }, { id: 'wait', label: 'Rien : la page attend' }]} />
        {page ? <div className="fgrid">
          <Small label="Nom affiché sur la page"><input className="input" value={dyn.displayName || ''} placeholder="Mon application" onChange={(e) => up('dynamic', set(dyn, 'displayName', e.target.value))} /></Small>
          <Small label="Apparence"><select className="select" value={dyn.theme || 'ghost'} onChange={(e) => up('dynamic', set(dyn, 'theme', e.target.value))}>{DUR([['ghost', 'Sobre'], ['shuffle', 'Animée'], ['hacker-terminal', 'Terminal'], ['matrix', 'Matrix']])}</select></Small>
        </div> : <div className="muted small">Pour une API ou une application mobile : la requête attend que l'application soit prête (une minute au plus).</div>}
      </Section>
      <Advanced>
        <Small label="Adresse du service Sablier" tip="Nom du conteneur Sablier et son port, sur le réseau de Traefik."><input className="input mono" value={v.sablierUrl || ''} placeholder="http://sablier:10000" onChange={(e) => up('sablierUrl', e.target.value)} /></Small>
      </Advanced>
    </div>)
}

export const FORMS = { crowdsec: CrowdsecForm, geoblock: GeoblockForm, fail2ban: Fail2banForm, sablier: SablierForm }

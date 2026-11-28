// Plugins Traefik du catalogue : le formulaire de chacun (mêmes types de champs que schema.js) et ses valeurs de départ.
// L'état (déclaré, chargé, versions) vient du serveur : /api/plugins. Les noms d'options sont ceux de chaque plugin, à l'identique.
const f = (k, t, label, extra = {}) => ({ k, t, label: label || k, ...extra })
const s = (k, label, x) => f(k, 's', label, x)
const n = (k, label, x) => f(k, 'n', label, x)
const b = (k, label, x) => f(k, 'b', label, x)
const d = (k, label, x) => f(k, 'd', label, { ph: '10m', ...x })
const e = (k, opts, label, x) => f(k, 'e', label, { opts, ...x })
const sl = (k, label, x) => f(k, 'sl', label, x)
const o = (k, fields, label, x) => f(k, 'o', label, { f: fields, ...x })

export const PLUGIN_UI = {
  crowdsec: {
    icon: 'ShieldAlert', name: 'crowdsec',
    defaults: { enabled: true, crowdsecMode: 'stream', crowdsecLapiScheme: 'http', crowdsecLapiHost: 'crowdsec:8080', crowdsecLapiKey: '', updateIntervalSeconds: 60, streamStartupBlock: false, updateMaxFailure: -1 },
    show: ['enabled', 'crowdsecLapiKey', 'crowdsecLapiHost', 'crowdsecMode', 'crowdsecAppsecEnabled'],
    fields: [
      b('enabled', 'Activé', { def: false }),
      s('crowdsecLapiKey', 'Clé du bouncer', { help: 'La clé que l\'agent CrowdSec accepte (BOUNCER_KEY_TRAEFIK dans le .env de son projet, ou « cscli bouncers add »).' }),
      s('crowdsecLapiHost', 'Adresse de l\'agent', { ph: 'crowdsec:8080', help: 'Nom du conteneur CrowdSec et port de son API locale, sur le réseau de Traefik.' }),
      e('crowdsecMode', ['stream', 'live', 'none', 'alone', 'appsec'], 'Mode', { help: 'stream (conseillé) : la liste des bannis est recopiée régulièrement, aucune attente par requête. live : l\'agent est interrogé à chaque nouvelle adresse.' }),
      b('crowdsecAppsecEnabled', 'Pare-feu applicatif (AppSec)', { def: false, help: 'Analyse aussi le contenu des requêtes (injections, failles connues). Demande le composant AppSec de l\'agent (déjà prévu par le projet créé par Armadok).' }),
      s('crowdsecAppsecHost', 'Adresse AppSec', { ph: 'crowdsec:7422' }),
      e('crowdsecLapiScheme', ['http', 'https'], 'Protocole vers l\'agent'),
      n('updateIntervalSeconds', 'Rafraîchissement (secondes, mode stream)', { ph: '60' }),
      b('streamStartupBlock', 'Tout bloquer tant que l\'agent n\'a pas répondu', { def: true, help: 'Désactivé ici par défaut : si l\'agent CrowdSec est arrêté au démarrage de Traefik, les sites (et cette interface) restent joignables au lieu de répondre 403 à tout le monde.' }),
      n('updateMaxFailure', 'Échecs tolérés avant de tout bloquer', { ph: '-1', help: '-1 (par défaut ici) : ne jamais tout bloquer quand l\'agent ne répond plus ; on garde la dernière liste connue.' }),
      sl('clientTrustedIPs', 'Adresses jamais bloquées', { ph: '192.168.1.0/24' }),
      sl('forwardedHeadersTrustedIPs', 'Proxys de confiance (Cloudflare…)', { help: 'Derrière un proxy, l\'adresse du visiteur est lue dans X-Forwarded-For seulement si la requête vient de ces adresses.' }),
      n('remediationStatusCode', 'Code HTTP renvoyé', { ph: '403' }),
      e('logLevel', ['DEBUG', 'INFO', 'WARN', 'ERROR'], 'Niveau de journal'),
    ],
  },
  geoblock: {
    icon: 'Globe', name: 'geoblock',
    defaults: { mode: 'block', defaultAllow: true, blockedCountries: [], allowPrivate: true, banIfError: false, disallowedStatusCode: 403 },
    show: ['defaultAllow', 'blockedCountries', 'allowedCountries', 'allowPrivate'],
    fields: [
      b('defaultAllow', 'Autoriser les pays non listés', { def: false, help: 'Activé : on bloque seulement les « pays bloqués ». Désactivé : seuls les « pays autorisés » passent (liste blanche).' }),
      sl('blockedCountries', 'Pays bloqués', { ph: 'RU, CN… (codes ISO à 2 lettres)' }),
      sl('allowedCountries', 'Pays autorisés', { ph: 'FR, BE…', help: 'Utile en liste blanche (« autoriser les pays non listés » désactivé).' }),
      b('allowPrivate', 'Toujours autoriser le réseau local', { def: false }),
      sl('allowedIPBlocks', 'Adresses toujours autorisées', { ph: '203.0.113.0/24' }),
      sl('blockedIPBlocks', 'Adresses toujours bloquées'),
      b('banIfError', 'Bloquer si le pays est introuvable', { def: true, help: 'Désactivé par défaut ici : une adresse inconnue de la base n\'est pas bloquée.' }),
      e('mode', ['block', 'enrich', 'enrichandblock', 'disabled'], 'Mode', { help: 'enrich ajoute seulement un en-tête avec le pays (X-IPCountry), sans bloquer.' }),
      n('disallowedStatusCode', 'Code HTTP renvoyé', { ph: '403' }),
      s('excludedPathsRegex', 'Chemins jamais bloqués (expression régulière)', { ph: '^/\\.well-known/' }),
    ],
  },
  fail2ban: {
    icon: 'Ban', name: 'fail2ban',
    defaults: { rules: { enabled: true, bantime: '3h', findtime: '10m', maxretry: 4, statuscode: '400,401,403-499' } },
    show: ['rules'],
    fields: [
      o('rules', [
        b('enabled', 'Activé', { def: false }),
        n('maxretry', 'Erreurs avant bannissement', { ph: '4' }),
        d('findtime', 'Sur une durée de', { ph: '10m' }),
        d('bantime', 'Bannie pendant', { ph: '3h' }),
        s('statuscode', 'Codes HTTP comptés comme erreurs', { ph: '400,401,403-499' }),
      ], 'Règles'),
      o('allowlist', [sl('ip', 'Adresses jamais bannies', { ph: '192.168.1.0/24' })], 'Liste blanche'),
      o('denylist', [sl('ip', 'Adresses toujours bannies')], 'Liste noire'),
    ],
  },
  sablier: {
    icon: 'Moon', name: 'sablier',
    defaults: { sablierUrl: 'http://sablier:10000', names: '', sessionDuration: '30m', dynamic: { displayName: '', theme: 'ghost' } },
    show: ['names', 'sessionDuration', 'dynamic'],
    fields: [
      s('names', 'Conteneurs à mettre en veille', { ph: 'blog-web,blog-db', help: 'Noms des conteneurs, séparés par des virgules. Ils sont arrêtés après la durée d\'inactivité et redémarrés à la première visite.' }),
      d('sessionDuration', 'Mis en veille après', { ph: '30m' }),
      o('dynamic', [s('displayName', 'Nom affiché sur la page d\'attente'), e('theme', ['ghost', 'hacker-terminal', 'matrix', 'shuffle'], 'Thème de la page d\'attente'), b('showDetails', 'Montrer le détail du réveil', { def: false }), d('refreshFrequency', 'Rafraîchir la page toutes les', { ph: '5s' })], 'Page d\'attente (navigateur)'),
      o('blocking', [d('timeout', 'Attendre au plus', { ph: '1m' })], 'Requête retenue (API, robots) au lieu de la page'),
      s('sablierUrl', 'Adresse de Sablier', { ph: 'http://sablier:10000' }),
    ],
  },
}

export const pluginByKey = (key, plugins) => (plugins || []).find((p) => p.key === key)

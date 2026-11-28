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

// Guide d'installation de chaque plugin : les étapes dans l'ordre, ce que fait chacune, et ce qui suit. L'état de chaque étape est calculé dans PluginGuide.
// Étapes connues : version (Traefik trop ancien), install, companion, middleware, global, sites, bans.
export const GUIDES = {
  crowdsec: {
    help: 'Installer CrowdSec',
    intro: 'CrowdSec, c\'est deux morceaux : un AGENT (un conteneur qui lit le journal d\'accès de Traefik, repère les attaques et tient la liste des adresses à bloquer, la vôtre et celle de la communauté) et le PLUGIN dans Traefik (le « bouncer »), qui demande à l\'agent si un visiteur est bloqué.',
    steps: [
      { id: 'install' },
      { id: 'companion', title: 'Lancer l\'agent CrowdSec', text: 'Armadok crée un projet « crowdsec » à côté de Traefik : son docker-compose.yml, la lecture du journal d\'accès de Traefik (en lecture seule) et une clé secrète tirée au hasard (dans son .env) pour que le plugin puisse lui parler. Puis il le lance. Le premier démarrage prend une à deux minutes : l\'agent télécharge ses règles.', needAccessLog: true },
      { id: 'middleware', title: 'Créer le middleware CrowdSec', text: 'C\'est lui qui relie Traefik à l\'agent. Dans le formulaire, « Remplir la clé de l\'agent » met la bonne clé. Gardez les réglages de départ : si l\'agent tombe en panne, vos sites restent joignables au lieu de répondre 403 à tout le monde.' },
      { id: 'global', title: 'Le placer sur tous les sites', text: 'Activez « tous les sites » sur ce middleware (dans la liste du plugin). Armadok vérifie d\'abord que Traefik l\'a bien chargé, puis relance Traefik. Dès lors, tout visiteur bloqué par CrowdSec reçoit un 403, sur tous les sites du nœud.' },
      { id: 'bans', title: 'Facultatif : confier les bannissements d\'Armadok à CrowdSec', text: 'Les adresses que vous bannissez dans Armadok (à la main ou par l\'automod) deviennent des décisions de l\'agent. La liste des bannies, les durées et la limite restent les mêmes ; le fichier zz-webui-bans.yml disparaît.', optional: true },
    ],
  },
  geoblock: {
    help: 'Installer le blocage par pays',
    intro: 'Bloque des pays entiers (ou n\'autorise que certains pays). La base qui donne le pays d\'une adresse est dans le plugin : aucune adresse de visiteur n\'est envoyée à un service extérieur.',
    steps: [
      { id: 'version' },
      { id: 'install' },
      { id: 'middleware', title: 'Créer le middleware et choisir les pays', text: 'Deux façons : bloquer une liste de pays (« Pays bloqués », codes à deux lettres : RU, CN…) en laissant passer les autres, ou ne laisser passer QUE certains pays (désactivez « Autoriser les pays non listés » et remplissez « Pays autorisés »). Le réseau local reste toujours autorisé.' },
      { id: 'where', title: 'Choisir où il s\'applique', text: 'Sur tous les sites : activez « tous les sites » sur le middleware. Sur quelques sites seulement : ajoutez-le à ces sites (Sites → le site → protections), comme toute autre protection.' },
    ],
    after: 'Ensuite, depuis la carte des visiteurs (Surveillance → Adresses IP → un point → « Ce pays »), un bouton bloque ou débloque ce pays d\'un clic.',
  },
  fail2ban: {
    help: 'Installer fail2ban',
    intro: 'Bannit pour un temps une adresse qui accumule les erreurs (mauvais mots de passe, pages qui n\'existent pas…). Tout se passe dans Traefik : rien d\'autre à installer.',
    steps: [
      { id: 'install' },
      { id: 'middleware', title: 'Créer le middleware et régler le seuil', text: 'Réglage de départ : 4 réponses en erreur (codes 400 à 499) en 10 minutes ⇒ adresse bannie 3 heures. Ajoutez vos propres adresses dans la liste blanche pour ne jamais vous bannir vous-même.' },
      { id: 'where', title: 'Choisir où il s\'applique', text: 'Sur tous les sites : activez « tous les sites » sur le middleware. Sur quelques sites seulement (par exemple ceux qui ont une page de connexion) : ajoutez-le à ces sites (Sites → le site → protections).' },
    ],
    after: 'Les bannissements de fail2ban restent dans Traefik : ils n\'apparaissent pas dans l\'onglet Bannies d\'Armadok et s\'effacent quand Traefik redémarre. L\'automod d\'Armadok fait un travail proche : en général on garde l\'un ou l\'autre.',
  },
  sablier: {
    help: 'Installer Sablier',
    intro: 'Met en veille les applications peu utilisées : leurs conteneurs sont arrêtés après un temps sans visite, et redémarrés à la première visite (le visiteur voit une page d\'attente quelques secondes). Deux morceaux : le SERVICE Sablier (un conteneur qui arrête et démarre les autres) et le PLUGIN dans Traefik.',
    steps: [
      { id: 'install' },
      { id: 'companion', title: 'Lancer le service Sablier', text: 'Armadok crée un projet « sablier » à côté de Traefik, sur le même réseau, et le lance. Il a besoin du socket Docker : c\'est lui qui arrête et redémarre vos conteneurs.' },
      { id: 'middleware', title: 'Créer un middleware par application', text: 'Dans « Conteneurs à mettre en veille », mettez les noms des conteneurs de l\'application (séparés par des virgules, par exemple blog-web,blog-db), puis la durée sans visite avant la mise en veille. Ne mettez jamais en veille Traefik, Armadok, CrowdSec ni Sablier lui-même.' },
      { id: 'sites', title: 'L\'ajouter au site de l\'application', text: 'Sites → le site de l\'application → protections : ajoutez ce middleware. Pas sur tous les sites : chaque application a le sien.' },
    ],
    after: 'Dans Docker et Projets, ces conteneurs apparaissent « en veille » (et non « arrêtés ») et ne déclenchent pas d\'alerte.',
  },
}

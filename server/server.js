'use strict';
/**
 * NextVirt — panel web façon Proxmox qui pilote de vrais conteneurs LXC via Incus.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { WebSocketServer } = require('ws');

const config = require('./lib/config');
const auth = require('./lib/auth');
const incus = require('./lib/incus');
const stats = require('./lib/stats');
const tasks = require('./lib/tasks');
const images = require('./lib/images');
const crypto = require('crypto');
const { HttpError, route, match, readBody, send } = require('./lib/router');

const VERSION = require('./package.json').version;
const cfg = config.load();
const PUBLIC = path.join(__dirname, '..', 'public');
const MODULES = path.join(__dirname, 'node_modules');

const tlsEnabled = fs.existsSync(cfg.tls.cert) && fs.existsSync(cfg.tls.key);

/* ------------------------------------------------------------------ */
/* Utilitaires                                                         */
/* ------------------------------------------------------------------ */

const NAME_RE = /^[a-zA-Z](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const SNAP_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/;
const ALIAS_RE = /^[a-z0-9][a-z0-9._/-]{1,60}$/;
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const SSHKEY_RE = /^(ssh-(rsa|ed25519|dss)|ecdsa-sha2-nistp\d+|sk-[a-z0-9@.-]+) [A-Za-z0-9+/=]+( [^\r\n]*)?$/;

const TEMPLATES = [
  { alias: 'debian/13', label: 'Debian 13 (Trixie)' },
  { alias: 'debian/12', label: 'Debian 12 (Bookworm)' },
  { alias: 'ubuntu/24.04', label: 'Ubuntu 24.04 LTS' },
  { alias: 'ubuntu/22.04', label: 'Ubuntu 22.04 LTS' },
  { alias: 'alpine/3.21', label: 'Alpine Linux 3.21' },
  { alias: 'rockylinux/9', label: 'Rocky Linux 9' },
  { alias: 'almalinux/9', label: 'AlmaLinux 9' },
  { alias: 'archlinux', label: 'Arch Linux' },
];

// IDs et noms réservés par les créations encore en cours (l'image peut mettre des minutes).
const reservedIds = new Set();
const reservedNames = new Set();

const isLoopback = (a) => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';

/** Derrière cloudflared (connexion locale), l'IP réelle est dans CF-Connecting-IP. */
function clientIp(req) {
  const remote = req.socket.remoteAddress || '?';
  const cf = req.headers['cf-connecting-ip'];
  return isLoopback(remote) && cf ? String(cf).slice(0, 64) : remote;
}

function viaProxy(req) {
  return isLoopback(req.socket.remoteAddress || '') && !!req.headers['cf-connecting-ip'];
}

function instName(params) {
  const n = params.name;
  if (!NAME_RE.test(n || '')) throw new HttpError(400, 'Nom de conteneur invalide');
  return n;
}

function int(v, min, max, label) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${label} : valeur entre ${min} et ${max} attendue`);
  return n;
}

function extractIps(network) {
  const out = [];
  for (const [iface, n] of Object.entries(network || {})) {
    if (iface === 'lo' || !n) continue;
    for (const a of n.addresses || []) {
      if (a.scope === 'global') out.push({ iface, family: a.family, address: a.address, netmask: a.netmask });
    }
  }
  return out;
}

function summarize(inst) {
  const cfgI = inst.config || {};
  const ec = inst.expanded_config || cfgI;
  const st = inst.state || {};
  const root = (inst.expanded_devices || {}).root || {};
  const last = stats.lastPoint(inst.name);
  return {
    name: inst.name,
    id: Number(cfgI['user.nextvirt.id']) || null,
    type: inst.type,
    status: String(inst.status || 'Unknown').toLowerCase(),
    description: inst.description || '',
    os: [ec['image.os'], ec['image.release']].filter(Boolean).join(' ') || ec['image.description'] || '',
    cores: stats.cpuCount(ec['limits.cpu']),
    coresLimited: !!ec['limits.cpu'],
    memory: stats.memLimit(ec['limits.memory']),
    memoryLimited: !!ec['limits.memory'],
    disk: stats.parseSize(root.size),
    network: ((inst.expanded_devices || {}).eth0 || {}).network || null,
    autostart: ec['boot.autostart'] === 'true',
    nesting: ec['security.nesting'] === 'true',
    created: inst.created_at,
    ips: extractIps(st.network),
    memUsed: (st.memory && st.memory.usage) || 0,
    diskUsed: (st.disk && st.disk.root && st.disk.root.usage) || 0,
    processes: st.processes || 0,
    cpu: last ? last.cpu : 0,
    startedAt: st.started_at && !String(st.started_at).startsWith('0001') ? st.started_at : null,
  };
}

async function listInstances() {
  const list = await incus.get('/1.0/instances?recursion=2');
  return list.map(summarize).sort((a, b) => (a.id || 1e12) - (b.id || 1e12) || a.name.localeCompare(b.name));
}

let poolInfoCache = { t: 0, v: null };
async function poolInfo() {
  if (Date.now() - poolInfoCache.t < 15000 && poolInfoCache.v) return poolInfoCache.v;
  const pool = await incus.get(`/1.0/storage-pools/${encodeURIComponent(cfg.storagePool)}`);
  let res = null;
  try {
    res = await incus.get(`/1.0/storage-pools/${encodeURIComponent(cfg.storagePool)}/resources`);
  } catch {
    /* certains pilotes ne l'exposent pas */
  }
  const v = {
    name: pool.name,
    driver: pool.driver,
    source: (pool.config || {}).source || '',
    used: res && res.space ? res.space.used || 0 : null,
    total: res && res.space ? res.space.total : null,
    // Le pilote « dir » sans quotas de projet n'applique pas de taille de disque.
    supportsSize: pool.driver !== 'dir',
  };
  poolInfoCache = { t: Date.now(), v };
  return v;
}

/** Récupère l'instance, applique `mutate` sur une copie PUT et renvoie le tout à Incus. */
async function updateInstance(name, mutate) {
  const inst = await incus.get(`/1.0/instances/${name}`);
  const put = {
    architecture: inst.architecture,
    config: { ...inst.config },
    devices: JSON.parse(JSON.stringify(inst.devices || {})),
    ephemeral: inst.ephemeral,
    profiles: inst.profiles,
    stateful: inst.stateful,
    description: inst.description,
  };
  await mutate(put, inst);
  await incus.call('PUT', `/1.0/instances/${name}`, put);
}

function overrideDevice(put, inst, dev) {
  if (!put.devices[dev]) {
    const base = (inst.expanded_devices || {})[dev];
    if (!base) throw new HttpError(400, `Périphérique ${dev} introuvable`);
    put.devices[dev] = { ...base };
  }
  return put.devices[dev];
}

async function waitRunningShell(name, log) {
  for (let i = 0; i < 20; i += 1) {
    try {
      const code = await incus.exec(name, ['/bin/sh', '-c', 'true'], { timeoutSec: 20 });
      if (code === 0) return;
    } catch {
      /* le système démarre encore */
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  log('Le conteneur ne répond pas aux commandes, on continue quand même');
}

async function waitIpv4(name, log, seconds = 60) {
  for (let i = 0; i < seconds / 2; i += 1) {
    const st = await incus.get(`/1.0/instances/${name}/state`);
    const ip = extractIps(st.network).find((a) => a.family === 'inet');
    if (ip) return ip.address;
    await new Promise((r) => setTimeout(r, 2000));
  }
  log('Aucune adresse IPv4 obtenue (DHCP) après 60 s');
  return null;
}

const PROVISION_SCRIPT = `set -e
if [ -n "$PV_PW" ]; then printf 'root:%s\\n' "$PV_PW" | chpasswd; fi
if [ -n "$PV_KEY" ]; then
  mkdir -p /root/.ssh && chmod 700 /root/.ssh
  printf '%s\\n' "$PV_KEY" >> /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys
fi
if [ "$PV_SSH" = 1 ]; then
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -q && apt-get install -y -q openssh-server
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache openssh && rc-update add sshd default && (rc-service sshd start || true)
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q openssh-server && systemctl enable --now sshd
  elif command -v pacman >/dev/null 2>&1; then
    pacman -Sy --noconfirm openssh && systemctl enable --now sshd
  fi
  if [ -n "$PV_PW" ] && [ -f /etc/ssh/sshd_config ]; then
    sed -i 's/^#\\?PermitRootLogin.*/PermitRootLogin yes/' /etc/ssh/sshd_config
    grep -q '^PermitRootLogin' /etc/ssh/sshd_config || echo 'PermitRootLogin yes' >> /etc/ssh/sshd_config
    systemctl restart ssh 2>/dev/null || systemctl restart sshd 2>/dev/null || rc-service sshd restart 2>/dev/null || true
  fi
fi
`;

/** eth0 en DHCP pour les rootfs importés (ifupdown, systemd-networkd ou Alpine), sans toucher une config existante. */
const NETFIX_SCRIPT = `
if [ -f /etc/network/interfaces ] && command -v ifup >/dev/null 2>&1; then
  if ! grep -qE '^\\s*iface\\s+eth0' /etc/network/interfaces; then
    printf '\\nauto eth0\\niface eth0 inet dhcp\\n' >> /etc/network/interfaces
  fi
  (systemctl restart networking 2>/dev/null || ifup eth0 2>/dev/null || rc-service networking restart 2>/dev/null) >/dev/null 2>&1
  exit 0
fi
if [ -d /etc/systemd/network ]; then
  ls /etc/systemd/network/*.network >/dev/null 2>&1 || printf '[Match]\\nName=eth0\\n\\n[Network]\\nDHCP=yes\\n' > /etc/systemd/network/eth0.network
  systemctl enable --now systemd-networkd >/dev/null 2>&1 || true
  systemctl restart systemd-networkd >/dev/null 2>&1 || true
  exit 0
fi
exit 1
`;

async function provision(name, { password, sshKey, installSsh }, log) {
  const env = { PV_PW: password || '', PV_KEY: sshKey || '', PV_SSH: installSsh ? '1' : '0' };
  const code = await incus.exec(name, ['/bin/sh', '-c', PROVISION_SCRIPT], { env, timeoutSec: 900 });
  if (code !== 0) throw new Error(`Le script de configuration a échoué (code ${code})`);
}

/* ------------------------------------------------------------------ */
/* Routes : session et utilisateurs                                    */
/* ------------------------------------------------------------------ */

route(
  'POST',
  '/api/login',
  async ({ req, res, body }) => {
    const ip = clientIp(req);
    if (auth.isBlocked(ip)) throw new HttpError(429, 'Trop d’échecs, réessaie dans 10 minutes');
    const username = String(body.username || '').trim().toLowerCase();
    const user = cfg.users[username];
    const ok = user ? await auth.verifyPassword(body.password || '', user.hash) : await auth.hashPassword('leurre').then(() => false);
    if (!ok) {
      auth.noteFailure(ip);
      throw new HttpError(401, 'Identifiants incorrects');
    }
    auth.clearFailures(ip);
    res.setHeader('Set-Cookie', auth.cookieHeader(auth.createSession(username), tlsEnabled));
    return { user: username };
  },
  { public: true },
);

route('POST', '/api/logout', async ({ req, res }) => {
  const s = auth.session(req);
  if (s) auth.destroySession(s.token);
  res.setHeader('Set-Cookie', auth.cookieHeader('', tlsEnabled));
  return { ok: true };
});

route('GET', '/api/me', async ({ user }) => ({ user, version: VERSION }));

route('POST', '/api/me/password', async ({ res, user, body }) => {
  const u = cfg.users[user];
  if (!u || !(await auth.verifyPassword(body.current || '', u.hash))) throw new HttpError(400, 'Mot de passe actuel incorrect');
  if (String(body.next || '').length < 8) throw new HttpError(400, 'Le nouveau mot de passe doit faire au moins 8 caractères');
  u.hash = await auth.hashPassword(body.next);
  config.save(cfg);
  // Déconnecte toutes les autres sessions de ce compte.
  auth.destroyUserSessions(user);
  res.setHeader('Set-Cookie', auth.cookieHeader(auth.createSession(user), tlsEnabled));
  return { ok: true };
});

route('GET', '/api/users', async () => Object.entries(cfg.users).map(([name, u]) => ({ name, created: u.created || null })));

route('POST', '/api/users', async ({ body }) => {
  const name = String(body.username || '').trim().toLowerCase();
  if (!auth.USERNAME_RE.test(name)) throw new HttpError(400, 'Nom d’utilisateur invalide (a-z, 0-9, . _ -, 2 à 32 caractères)');
  if (cfg.users[name]) throw new HttpError(409, 'Cet utilisateur existe déjà');
  if (String(body.password || '').length < 8) throw new HttpError(400, 'Mot de passe : 8 caractères minimum');
  cfg.users[name] = { hash: await auth.hashPassword(body.password), created: new Date().toISOString() };
  config.save(cfg);
  return { ok: true };
});

route('DELETE', '/api/users/:username', async ({ params, user }) => {
  const name = params.username;
  if (!cfg.users[name]) throw new HttpError(404, 'Utilisateur introuvable');
  if (name === user) throw new HttpError(400, 'Tu ne peux pas supprimer ton propre compte');
  delete cfg.users[name];
  config.save(cfg);
  auth.destroyUserSessions(name);
  return { ok: true };
});

/* ------------------------------------------------------------------ */
/* Routes : nœud, modèles, tâches                                      */
/* ------------------------------------------------------------------ */

route('GET', '/api/node', async () => {
  const [server, pool, instances] = await Promise.all([incus.get('/1.0'), poolInfo(), listInstances()]);
  let network = null;
  try {
    const n = await incus.get(`/1.0/networks/${encodeURIComponent(cfg.network)}`);
    network = { name: n.name, type: n.type, ipv4: (n.config || {})['ipv4.address'] || null, ipv6: (n.config || {})['ipv6.address'] || null };
  } catch {
    /* réseau absent */
  }
  const env = server.environment || {};
  return {
    ...stats.hostInfo(),
    version: VERSION,
    incus: { version: env.server_version, kernel: env.kernel_version, lxc: env.driver_version, driver: env.driver },
    pool,
    network,
    counts: {
      total: instances.length,
      running: instances.filter((i) => i.status === 'running').length,
      stopped: instances.filter((i) => i.status === 'stopped').length,
    },
  };
});

route('GET', '/api/node/rrd', async () => stats.hostHistory());

route('GET', '/api/templates', async () => {
  const [pool, local, nets] = await Promise.all([poolInfo(), images.listLocal().catch(() => []), listNetworks().catch(() => ({ networks: [] }))]);
  const imported = [];
  for (const img of local) {
    for (const a of img.aliases) {
      if (a.startsWith(images.ALIAS_PREFIX)) imported.push({ alias: a, label: `${a.slice(images.ALIAS_PREFIX.length)} — importé${img.description ? ` (${img.description})` : ''}`, local: true });
    }
  }
  return {
    templates: [...imported, ...TEMPLATES],
    supportsDiskSize: pool.supportsSize,
    poolDriver: pool.driver,
    networks: nets.networks,
    defaultNetwork: cfg.network,
  };
});

/* ------------------------------------------------------------------ */
/* Routes : modèles importés (.tar.zst / .tar.gz / .tar.xz)            */
/* ------------------------------------------------------------------ */

const DATA_DIR = process.env.NEXTVIRT_DATA || '/var/lib/nextvirt';
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const IMG_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const MAX_UPLOAD = 32 * 1024 ** 3;
let uploadsInProgress = 0;

route('GET', '/api/images', async () => images.listLocal());

route(
  'PUT',
  '/api/images/upload',
  async ({ req, query, user }) => {
    const name = String(query.get('name') || '').trim().toLowerCase();
    const filename = path.basename(String(query.get('filename') || 'archive.tar'));
    const description = String(query.get('description') || '').slice(0, 200);
    if (!IMG_NAME_RE.test(name)) throw new HttpError(400, 'Nom du modèle invalide (a-z, 0-9, . _ -)');
    const declared = Number(req.headers['content-length'] || 0);
    if (!declared) throw new HttpError(411, 'Taille du fichier manquante');
    if (declared > MAX_UPLOAD) throw new HttpError(413, 'Archive trop grosse (32 Gio max)');
    if (uploadsInProgress >= 2) throw new HttpError(429, 'Deux envois sont déjà en cours, attends qu’ils finissent');
    fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 });
    try {
      const st = fs.statfsSync(UPLOAD_DIR);
      // Il faut l'archive ici + sa copie décompressée côté Incus : on exige 3× la taille.
      if (st.bavail * st.bsize < declared * 3) throw new HttpError(507, `Pas assez d’espace disque (il faut environ ${Math.ceil((declared * 3) / 1024 ** 3)} Gio libres)`);
    } catch (e) {
      if (e instanceof HttpError) throw e;
    }
    const file = path.join(UPLOAD_DIR, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.upload`);
    uploadsInProgress += 1;
    try {
      await new Promise((resolve, reject) => {
        let got = 0;
        const ws = fs.createWriteStream(file, { mode: 0o600 });
        req.on('data', (c) => {
          got += c.length;
          if (got > declared || got > MAX_UPLOAD) {
            req.destroy();
            ws.destroy();
            reject(new HttpError(413, 'Archive plus grosse qu’annoncé'));
          }
        });
        req.on('aborted', () => reject(new HttpError(400, 'Envoi interrompu')));
        req.on('error', reject);
        ws.on('error', reject);
        ws.on('finish', () => (got === declared ? resolve() : reject(new HttpError(400, 'Envoi incomplet'))));
        req.pipe(ws);
      });
    } catch (e) {
      fs.rm(file, { force: true }, () => {});
      uploadsInProgress -= 1;
      throw e;
    }
    uploadsInProgress -= 1;
    if (!images.detectCompression(file)) {
      fs.rm(file, { force: true }, () => {});
      throw new HttpError(400, 'Ce fichier n’est pas une archive tar (.tar, .tar.gz, .tar.xz, .tar.zst)');
    }
    const task = tasks.start(`Import modèle ${name}`, `modele:${name}`, user, async (log) => {
      try {
        log(`Fichier reçu : ${(declared / 1024 ** 2).toFixed(1)} Mio`);
        await images.importArchive({ file, filename, name, description }, log);
      } finally {
        fs.rm(file, { force: true }, () => {});
      }
    });
    return { task: tasks.brief(task) };
  },
  { raw: true },
);

route('DELETE', '/api/images/:fp', async ({ params, user }) => {
  const fp = params.fp;
  if (!/^[a-f0-9]{12,64}$/.test(fp)) throw new HttpError(400, 'Empreinte invalide');
  const task = tasks.start('Suppression modèle', `image:${fp.slice(0, 12)}`, user, async (log) => {
    await incus.call('DELETE', `/1.0/images/${fp}`);
    log('Modèle supprimé (les CT déjà créés ne sont pas touchés)');
  });
  return { task: tasks.brief(task) };
});

/* ------------------------------------------------------------------ */
/* Routes : réseaux                                                    */
/* ------------------------------------------------------------------ */

const NET_NAME_RE = /^[a-z][a-z0-9-]{1,14}$/;
const CIDR_RE = /^((25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3})\/(\d|[12]\d|3[0-2])$/;

function ipToInt(ip) {
  return ip.split('.').reduce((a, b) => a * 256 + Number(b), 0);
}

function inSubnet(ip, cidr) {
  const m = String(cidr || '').match(CIDR_RE);
  if (!m) return true;
  const bits = Number(m[5]);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((ipToInt(ip) & mask) >>> 0) === ((ipToInt(m[1]) & mask) >>> 0);
}

async function listNetworks() {
  const all = await incus.get('/1.0/networks?recursion=1');
  const networks = all
    .filter((n) => n.managed && (n.type === 'bridge' || n.type === 'macvlan'))
    .map((n) => {
      const c = n.config || {};
      return {
        name: n.name,
        type: n.type,
        description: n.description || '',
        ipv4: n.type === 'bridge' ? c['ipv4.address'] || null : null,
        nat: c['ipv4.nat'] === 'true',
        parent: c.parent || null,
        usedBy: (n.used_by || []).filter((u) => u.includes('/instances/')).map((u) => decodeURIComponent(u.split('/instances/')[1].split('?')[0])),
        status: n.status,
        isDefault: n.name === cfg.network,
      };
    });
  // Interfaces de l'hôte utilisables comme parent d'un réseau LAN. Dans une CT, eth0 est
  // souvent lui-même un macvlan/veth : on les accepte, sauf celles créées par Incus.
  // Incus ne liste pas toujours ces interfaces : on lit aussi /sys/class/net.
  const managedNames = new Set(all.filter((n) => n.managed).map((n) => n.name));
  let sysIfaces = [];
  try {
    sysIfaces = fs.readdirSync('/sys/class/net');
  } catch {
    /* ignore */
  }
  const parents = [...new Set([...all.filter((n) => !n.managed && ['physical', 'macvlan', 'bond', 'vlan', 'unknown'].includes(n.type)).map((n) => n.name), ...sysIfaces])]
    .filter((nm) => nm !== 'lo' && !managedNames.has(nm) && !/^(veth|mac|tap|incus|virbr|lxcbr|docker|br-)/.test(nm))
    .sort();
  return { networks, parents };
}

route('GET', '/api/networks', async () => listNetworks());

route('POST', '/api/networks', async ({ body, user }) => {
  const name = String(body.name || '').trim();
  if (!NET_NAME_RE.test(name)) throw new HttpError(400, 'Nom invalide (a-z, 0-9, tirets, 2 à 15 caractères, commence par une lettre)');
  const type = body.type === 'macvlan' ? 'macvlan' : 'bridge';
  const description = String(body.description || '').slice(0, 200);
  const payload = { name, type, description, config: {} };
  if (type === 'bridge') {
    const ipv4 = String(body.ipv4 || 'auto').trim();
    if (ipv4 !== 'auto' && !CIDR_RE.test(ipv4)) throw new HttpError(400, 'Adresse du pont invalide : « auto » ou une IP avec masque, ex. 10.20.0.1/24');
    payload.config['ipv4.address'] = ipv4;
    payload.config['ipv4.nat'] = body.nat === false ? 'false' : 'true';
    payload.config['ipv6.address'] = 'none';
  } else {
    const { parents } = await listNetworks();
    const parent = String(body.parent || '');
    if (!parents.includes(parent)) throw new HttpError(400, `Interface parente inconnue (disponibles : ${parents.join(', ') || 'aucune'})`);
    payload.config.parent = parent;
  }
  const task = tasks.start(`Création réseau ${name}`, `reseau:${name}`, user, async (log) => {
    await incus.call('POST', '/1.0/networks', payload);
    const n = await incus.get(`/1.0/networks/${name}`);
    log(type === 'bridge' ? `Pont ${name} : ${(n.config || {})['ipv4.address']} (NAT ${payload.config['ipv4.nat'] === 'true' ? 'oui' : 'non'}, DHCP actif)` : `Réseau LAN ${name} sur ${payload.config.parent} : les CT prennent une IP du DHCP de ta box`);
  });
  return { task: tasks.brief(task) };
});

route('DELETE', '/api/networks/:net', async ({ params, user }) => {
  const name = params.net;
  if (!NET_NAME_RE.test(name)) throw new HttpError(400, 'Réseau invalide');
  if (name === cfg.network) throw new HttpError(400, 'C’est le réseau par défaut des CT, il ne peut pas être supprimé');
  const { networks } = await listNetworks();
  const n = networks.find((x) => x.name === name);
  if (!n) throw new HttpError(404, 'Réseau introuvable');
  if (n.usedBy.length) throw new HttpError(409, `Réseau encore utilisé par : ${n.usedBy.join(', ')}`);
  const task = tasks.start(`Suppression réseau ${name}`, `reseau:${name}`, user, async (log) => {
    await incus.call('DELETE', `/1.0/networks/${name}`);
    log('Réseau supprimé');
  });
  return { task: tasks.brief(task) };
});

/** Vérifie le couple réseau / IP fixe demandé pour un CT et renvoie le réseau. */
async function checkNicChoice(network, ip) {
  const { networks } = await listNetworks();
  const n = networks.find((x) => x.name === network);
  if (!n) throw new HttpError(400, `Réseau « ${network} » introuvable`);
  if (ip) {
    if (n.type !== 'bridge') throw new HttpError(400, 'IP fixe possible seulement sur un pont NextVirt (sur le LAN, c’est le DHCP de ta box qui décide)');
    if (n.ipv4 && !inSubnet(ip, n.ipv4)) throw new HttpError(400, `L’IP ${ip} n’est pas dans le sous-réseau ${n.ipv4}`);
    if (n.ipv4 && ip === n.ipv4.split('/')[0]) throw new HttpError(400, 'Cette IP est celle de la passerelle du pont');
  }
  return n;
}

route('GET', '/api/tasks', async () => tasks.all());

route('GET', '/api/tasks/:id', async ({ params }) => {
  const t = tasks.get(params.id);
  if (!t) throw new HttpError(404, 'Tâche introuvable');
  return t;
});

/* ------------------------------------------------------------------ */
/* Routes : conteneurs                                                 */
/* ------------------------------------------------------------------ */

route('GET', '/api/instances', async () => listInstances());

route('POST', '/api/instances', async ({ body, user }) => {
  const hostname = String(body.hostname || '').trim();
  if (!NAME_RE.test(hostname)) throw new HttpError(400, 'Nom d’hôte invalide (lettres, chiffres, tirets, commence par une lettre)');
  const alias = String(body.template || '');
  if (!ALIAS_RE.test(alias)) throw new HttpError(400, 'Modèle invalide');
  const cores = int(body.cores, 1, 256, 'Cœurs');
  const memory = int(body.memory, 64, 1024 * 1024, 'Mémoire (Mio)');
  const disk = int(body.disk, 1, 65536, 'Disque (Gio)');
  const password = String(body.password || '');
  if (password && (password.length < 5 || /[\r\n]/.test(password))) throw new HttpError(400, 'Mot de passe : 5 caractères minimum, sans retour à la ligne');
  const sshKey = String(body.sshKey || '').trim();
  if (sshKey && !SSHKEY_RE.test(sshKey)) throw new HttpError(400, 'Clé SSH publique invalide (une seule ligne ssh-ed25519 / ssh-rsa …)');
  const ip = String(body.ipv4 || '').trim();
  if (ip && !IPV4_RE.test(ip)) throw new HttpError(400, 'Adresse IPv4 invalide');
  const netName = String(body.network || cfg.network);
  await checkNicChoice(netName, ip);
  if (alias.startsWith(images.ALIAS_PREFIX)) {
    try {
      await incus.get(`/1.0/images/aliases/${encodeURIComponent(alias)}`);
    } catch {
      throw new HttpError(400, `Modèle importé « ${alias} » introuvable`);
    }
  }
  const description = String(body.description || '').slice(0, 2000);

  const existing = await listInstances();
  if (existing.some((i) => i.name === hostname)) throw new HttpError(409, `Un conteneur « ${hostname} » existe déjà`);
  const usedIds = new Set(existing.map((i) => i.id).filter(Boolean));
  for (const r of reservedIds) usedIds.add(r);
  for (const r of reservedNames) if (r === hostname) throw new HttpError(409, `Un conteneur « ${hostname} » est déjà en cours de création`);
  let id = body.id ? int(body.id, 100, 999999999, 'ID') : 100;
  if (body.id && usedIds.has(id)) throw new HttpError(409, `L’ID ${id} est déjà utilisé`);
  while (usedIds.has(id)) id += 1;

  const pool = await poolInfo();
  const startAfter = body.start !== false;
  const installSsh = !!body.installSsh;
  const needsProvision = !!(password || sshKey || installSsh);

  const payload = {
    name: hostname,
    type: 'container',
    description,
    profiles: ['default'],
    source: alias.startsWith(images.ALIAS_PREFIX) ? { type: 'image', alias } : { type: 'image', alias, server: cfg.imageServer, protocol: 'simplestreams' },
    config: {
      'user.nextvirt.id': String(id),
      'limits.cpu': String(cores),
      'limits.memory': `${memory}MiB`,
      'boot.autostart': body.autostart ? 'true' : 'false',
      'security.nesting': body.nesting ? 'true' : 'false',
    },
    devices: {
      root: { type: 'disk', path: '/', pool: cfg.storagePool, ...(pool.supportsSize ? { size: `${disk}GiB` } : {}) },
      eth0: { type: 'nic', name: 'eth0', network: netName, ...(ip ? { 'ipv4.address': ip } : {}) },
    },
  };

  reservedIds.add(id);
  reservedNames.add(hostname);
  const release = () => {
    reservedIds.delete(id);
    reservedNames.delete(hostname);
  };
  let task;
  try {
    task = tasks.start(`Création CT ${id}`, hostname, user, (log) => createFlow(log).finally(release));
  } catch (e) {
    release();
    throw e;
  }
  return { task: tasks.brief(task), id };

  async function createFlow(log) {
    log(`Modèle ${alias} depuis ${cfg.imageServer} (téléchargé au premier usage, puis mis en cache)`);
    await incus.call('POST', '/1.0/instances', payload, 1800);
    log(`Conteneur ${id} (${hostname}) créé : ${cores} cœur(s), ${memory} Mio, disque ${pool.supportsSize ? `${disk} Gio` : 'non limité (stockage dir)'}`);
    const imported = alias.startsWith(images.ALIAS_PREFIX);
    if (!startAfter && !needsProvision && !imported) return;
    log('Démarrage…');
    await incus.call('PUT', `/1.0/instances/${hostname}/state`, { action: 'start', timeout: 60 });
    if (imported) {
      // Les modèles Proxmox attendent que l'hyperviseur écrive la config réseau : on met eth0 en DHCP.
      await waitRunningShell(hostname, log);
      const code = await incus.exec(hostname, ['/bin/sh', '-c', NETFIX_SCRIPT], { timeoutSec: 90 }).catch(() => -1);
      log(code === 0 ? 'Réseau du modèle configuré (eth0 en DHCP)' : `Réseau du modèle : configuration automatique impossible (code ${code})`);
      if (installSsh || needsProvision) {
        const addr = await waitIpv4(hostname, log, 40);
        if (addr) log(`Adresse IPv4 : ${addr}`);
      }
    }
    if (needsProvision) {
      await waitRunningShell(hostname, log);
      if (installSsh) {
        const addr = await waitIpv4(hostname, log);
        if (addr) log(`Adresse IPv4 : ${addr}`);
        log('Installation du serveur SSH…');
      }
      await provision(hostname, { password, sshKey, installSsh }, log);
      log('Mot de passe / clé SSH configurés');
    }
    if (!startAfter) {
      log('Arrêt (démarrage après création non demandé)');
      await incus.call('PUT', `/1.0/instances/${hostname}/state`, { action: 'stop', force: true });
    }
  }
});

route('GET', '/api/instances/:name', async ({ params }) => {
  const name = instName(params);
  const inst = await incus.get(`/1.0/instances/${name}?recursion=1`);
  const pool = await poolInfo();
  const st = inst.state || {};
  return {
    ...summarize(inst),
    pool,
    devices: inst.expanded_devices || {},
    localDevices: inst.devices || {},
    profiles: inst.profiles || [],
    architecture: inst.architecture,
    memPeak: (st.memory && st.memory.usage_peak) || 0,
    snapshots: (inst.snapshots || [])
      .map((s) => ({ name: s.name.split('/').pop(), created: s.created_at, stateful: !!s.stateful }))
      .sort((a, b) => String(a.created).localeCompare(String(b.created))),
    network: Object.entries(st.network || {})
      .filter(([k]) => k !== 'lo')
      .map(([iface, n]) => ({
        iface,
        hwaddr: n.hwaddr,
        state: n.state,
        hostName: n.host_name,
        addresses: (n.addresses || []).filter((a) => a.scope !== 'link'),
        rx: n.counters ? n.counters.bytes_received : 0,
        tx: n.counters ? n.counters.bytes_sent : 0,
      })),
  };
});

route('GET', '/api/instances/:name/rrd', async ({ params }) => stats.instanceHistory(instName(params)));

const POWER = {
  start: { label: 'Démarrage', state: { action: 'start', timeout: 60 } },
  shutdown: { label: 'Extinction', state: { action: 'stop', force: false, timeout: 60 } },
  stop: { label: 'Arrêt forcé', state: { action: 'stop', force: true, timeout: 30 } },
  reboot: { label: 'Redémarrage', state: { action: 'restart', force: false, timeout: 60 } },
  freeze: { label: 'Mise en pause', state: { action: 'freeze', timeout: 30 } },
  unfreeze: { label: 'Reprise', state: { action: 'unfreeze', timeout: 30 } },
};

route('POST', '/api/instances/:name/power', async ({ params, body, user }) => {
  const name = instName(params);
  const p = Object.prototype.hasOwnProperty.call(POWER, body.action) ? POWER[body.action] : null;
  if (!p) throw new HttpError(400, 'Action inconnue');
  const task = tasks.start(`${p.label}`, name, user, async (log) => {
    await incus.call('PUT', `/1.0/instances/${name}/state`, p.state, 180);
    log(`${p.label} terminé`);
  });
  return { task: tasks.brief(task) };
});

route('PUT', '/api/instances/:name/resources', async ({ params, body, user }) => {
  const name = instName(params);
  const cores = int(body.cores, 1, 256, 'Cœurs');
  const memory = int(body.memory, 64, 1024 * 1024, 'Mémoire (Mio)');
  const pool = await poolInfo();
  const disk = body.disk !== undefined && body.disk !== null && body.disk !== '' ? int(body.disk, 1, 65536, 'Disque (Gio)') : null;
  const task = tasks.start('Modification des ressources', name, user, async (log) => {
    await updateInstance(name, (put, inst) => {
      put.config['limits.cpu'] = String(cores);
      put.config['limits.memory'] = `${memory}MiB`;
      if (disk && pool.supportsSize) {
        const root = overrideDevice(put, inst, 'root');
        const current = stats.parseSize(root.size);
        if (current && disk * 1024 ** 3 < current) throw new HttpError(400, 'Réduire un disque n’est pas supporté, seulement l’agrandir');
        root.size = `${disk}GiB`;
      }
    });
    log(`CPU ${cores} cœur(s), mémoire ${memory} Mio${disk && pool.supportsSize ? `, disque ${disk} Gio` : ''} (appliqué à chaud)`);
  });
  return { task: tasks.brief(task) };
});

route('PUT', '/api/instances/:name/options', async ({ params, body, user }) => {
  const name = instName(params);
  const task = tasks.start('Modification des options', name, user, async (log) => {
    await updateInstance(name, (put) => {
      if (body.description !== undefined) put.description = String(body.description).slice(0, 2000);
      if (body.autostart !== undefined) put.config['boot.autostart'] = body.autostart ? 'true' : 'false';
      if (body.nesting !== undefined) put.config['security.nesting'] = body.nesting ? 'true' : 'false';
    });
    log('Options enregistrées (l’imbrication prend effet au prochain démarrage)');
  });
  return { task: tasks.brief(task) };
});

route('PUT', '/api/instances/:name/network', async ({ params, body, user }) => {
  const name = instName(params);
  const ip = String(body.ipv4 || '').trim();
  if (ip && !IPV4_RE.test(ip)) throw new HttpError(400, 'Adresse IPv4 invalide');
  const netName = String(body.network || cfg.network);
  const net = await checkNicChoice(netName, ip);
  const restart = !!body.restart;
  const task = tasks.start('Configuration réseau', name, user, async (log) => {
    await updateInstance(name, (put, inst) => {
      const cur = overrideDevice(put, inst, 'eth0');
      const nic = { type: 'nic', name: 'eth0', network: netName };
      if (ip) nic['ipv4.address'] = ip;
      if (cur.hwaddr) nic.hwaddr = cur.hwaddr;
      put.devices.eth0 = nic;
    });
    log(`eth0 → réseau ${netName} (${net.type === 'macvlan' ? 'LAN, IP donnée par la box' : net.ipv4 || 'pont'}), ${ip ? `IPv4 fixe ${ip}` : 'IPv4 en DHCP'}`);
    const inst = await incus.get(`/1.0/instances/${name}`);
    if (restart && inst.status === 'Running') {
      log('Redémarrage du CT pour prendre la nouvelle adresse…');
      await incus.call('PUT', `/1.0/instances/${name}/state`, { action: 'restart', timeout: 60, force: false }, 180);
      const addr = await waitIpv4(name, log, 40);
      if (addr) log(`Nouvelle adresse : ${addr}`);
    } else if (inst.status === 'Running') {
      log('Redémarre le CT pour qu’il prenne la nouvelle adresse');
    }
  });
  return { task: tasks.brief(task) };
});

route('POST', '/api/instances/:name/forwards', async ({ params, body, user }) => {
  const name = instName(params);
  const proto = body.proto === 'udp' ? 'udp' : 'tcp';
  const hostPort = int(body.hostPort, 1, 65535, 'Port hôte');
  const ctPort = int(body.ctPort, 1, 65535, 'Port conteneur');
  if (hostPort === cfg.port && proto === 'tcp') throw new HttpError(400, `Le port ${cfg.port} est utilisé par le panel`);
  const all = await incus.get('/1.0/instances?recursion=1');
  for (const inst of all) {
    for (const d of Object.values(inst.expanded_devices || {})) {
      if (d.type === 'proxy' && String(d.listen || '').startsWith(`${proto}:`) && String(d.listen).endsWith(`:${hostPort}`)) {
        throw new HttpError(409, `Le port ${proto}/${hostPort} est déjà redirigé vers ${inst.name}`);
      }
    }
  }
  const dev = `fwd-${proto}-${hostPort}`;
  const task = tasks.start(`Redirection ${proto}/${hostPort}`, name, user, async (log) => {
    await updateInstance(name, (put) => {
      put.devices[dev] = { type: 'proxy', listen: `${proto}:0.0.0.0:${hostPort}`, connect: `${proto}:127.0.0.1:${ctPort}` };
    });
    log(`Port hôte ${proto}/${hostPort} → conteneur ${ctPort}`);
  });
  return { task: tasks.brief(task) };
});

route('DELETE', '/api/instances/:name/forwards/:dev', async ({ params, user }) => {
  const name = instName(params);
  const dev = params.dev;
  if (!/^fwd-(tcp|udp)-\d{1,5}$/.test(dev)) throw new HttpError(400, 'Redirection invalide');
  const task = tasks.start(`Suppression redirection ${dev.slice(4)}`, name, user, async (log) => {
    await updateInstance(name, (put) => {
      if (!put.devices[dev]) throw new HttpError(404, 'Redirection introuvable');
      delete put.devices[dev];
    });
    log('Redirection supprimée');
  });
  return { task: tasks.brief(task) };
});

route('POST', '/api/instances/:name/password', async ({ params, body, user }) => {
  const name = instName(params);
  const password = String(body.password || '');
  if (password.length < 5 || /[\r\n]/.test(password)) throw new HttpError(400, 'Mot de passe : 5 caractères minimum');
  const task = tasks.start('Mot de passe root', name, user, async (log) => {
    const inst = await incus.get(`/1.0/instances/${name}`);
    if (inst.status !== 'Running') throw new Error('Le conteneur doit être démarré');
    await provision(name, { password }, log);
    log('Mot de passe root changé');
  });
  return { task: tasks.brief(task) };
});

route('DELETE', '/api/instances/:name', async ({ params, user }) => {
  const name = instName(params);
  const task = tasks.start('Suppression', name, user, async (log) => {
    const inst = await incus.get(`/1.0/instances/${name}`);
    if (inst.status !== 'Stopped') {
      log('Arrêt forcé avant suppression');
      await incus.call('PUT', `/1.0/instances/${name}/state`, { action: 'stop', force: true, timeout: 30 });
    }
    await incus.call('DELETE', `/1.0/instances/${name}`);
    log('Conteneur et snapshots supprimés');
  });
  return { task: tasks.brief(task) };
});

route('POST', '/api/instances/:name/snapshots', async ({ params, body, user }) => {
  const name = instName(params);
  const snap = String(body.name || '').trim();
  if (!SNAP_RE.test(snap)) throw new HttpError(400, 'Nom de snapshot invalide (lettres, chiffres, . _ -)');
  const task = tasks.start(`Snapshot ${snap}`, name, user, async (log) => {
    await incus.call('POST', `/1.0/instances/${name}/snapshots`, { name: snap, stateful: false });
    log('Snapshot créé');
  });
  return { task: tasks.brief(task) };
});

route('POST', '/api/instances/:name/snapshots/:snap/restore', async ({ params, user }) => {
  const name = instName(params);
  const snap = params.snap;
  if (!SNAP_RE.test(snap)) throw new HttpError(400, 'Snapshot invalide');
  const task = tasks.start(`Restauration ${snap}`, name, user, async (log) => {
    await incus.call('PUT', `/1.0/instances/${name}`, { restore: snap });
    log(`Restauré à l’état « ${snap} »`);
  });
  return { task: tasks.brief(task) };
});

route('DELETE', '/api/instances/:name/snapshots/:snap', async ({ params, user }) => {
  const name = instName(params);
  const snap = params.snap;
  if (!SNAP_RE.test(snap)) throw new HttpError(400, 'Snapshot invalide');
  const task = tasks.start(`Suppression snapshot ${snap}`, name, user, async (log) => {
    await incus.call('DELETE', `/1.0/instances/${name}/snapshots/${encodeURIComponent(snap)}`);
    log('Snapshot supprimé');
  });
  return { task: tasks.brief(task) };
});

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

const STATIC = {
  '/': [path.join(PUBLIC, 'index.html'), 'text/html; charset=utf-8'],
  '/app.js': [path.join(PUBLIC, 'app.js'), 'text/javascript; charset=utf-8'],
  '/style.css': [path.join(PUBLIC, 'style.css'), 'text/css; charset=utf-8'],
  '/logo.svg': [path.join(PUBLIC, 'logo.svg'), 'image/svg+xml'],
  '/vendor/xterm.js': [path.join(MODULES, '@xterm/xterm/lib/xterm.js'), 'text/javascript; charset=utf-8'],
  '/vendor/xterm.css': [path.join(MODULES, '@xterm/xterm/css/xterm.css'), 'text/css; charset=utf-8'],
  '/vendor/addon-fit.js': [path.join(MODULES, '@xterm/addon-fit/lib/addon-fit.js'), 'text/javascript; charset=utf-8'],
};

/* ------------------------------------------------------------------ */
/* Téléchargements publics : installeur, archive et chaque fichier     */
/* ------------------------------------------------------------------ */

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist', 'nextvirt.tar.gz');
const HOST_RE = /^[a-zA-Z0-9.\-]+(:\d{1,5})?$|^\[[0-9a-fA-F:]+\](:\d{1,5})?$/;
const MIME = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.json': 'application/json', '.sh': 'text/x-shellscript', '.md': 'text/markdown' };

function listSourceFiles() {
  const out = [];
  const walk = (rel) => {
    const abs = path.join(ROOT, rel);
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (['node_modules', 'dist', '.git'].includes(ent.name)) continue;
        walk(r);
      } else if (ent.isFile()) {
        out.push({ path: r, size: fs.statSync(path.join(ROOT, r)).size });
      }
    }
  };
  for (const top of ['install.sh', 'ct.sh', 'README.md']) {
    if (fs.existsSync(path.join(ROOT, top))) out.push({ path: top, size: fs.statSync(path.join(ROOT, top)).size });
  }
  for (const dir of ['server', 'public']) if (fs.existsSync(path.join(ROOT, dir))) walk(dir);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}
const SOURCE_FILES = listSourceFiles();
const SOURCE_SET = new Set(SOURCE_FILES.map((f) => f.path));

const TEMPLATE_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\.tar\.(zst|gz|xz)$/;

/** Modèles de CT prêts à l'emploi déposés dans /var/lib/nextvirt/templates. */
function listTemplateFiles() {
  try {
    return fs
      .readdirSync(path.join(DATA_DIR, 'templates'))
      .filter((f) => TEMPLATE_FILE_RE.test(f))
      .map((f) => ({ name: f, path: `/templates/${f}`, size: fs.statSync(path.join(DATA_DIR, 'templates', f)).size }));
  } catch {
    return [];
  }
}

function publicBase(req) {
  const host = String(req.headers.host || '');
  if (!HOST_RE.test(host)) return null;
  return `${tlsEnabled ? 'https' : 'http'}://${host}`;
}

/** Sert install.sh / ct.sh avec l'adresse de ce panel déjà renseignée. */
function scriptWithBase(req, file) {
  const base = publicBase(req);
  let sh = fs.readFileSync(path.join(ROOT, file), 'utf8');
  if (base) {
    sh = sh
      .replace(/^NEXTVIRT_SOURCE=.*# __NEXTVIRT_SOURCE__$/m, `NEXTVIRT_SOURCE="\${NEXTVIRT_SOURCE:-${base}/nextvirt.tar.gz}"`)
      .replace(/^NEXTVIRT_BASE=.*# __NEXTVIRT_BASE__$/m, `NEXTVIRT_BASE="\${NEXTVIRT_BASE:-${base}}"`)
      .replace(/^NEXTVIRT_INSECURE=.*# __NEXTVIRT_INSECURE__$/m, `NEXTVIRT_INSECURE="\${NEXTVIRT_INSECURE:-${tlsEnabled ? 1 : 0}}"`);
  }
  return sh;
}
const SCRIPTS = new Set(['install.sh', 'ct.sh']);

function serveDownload(req, res, pathname) {
  if (pathname === '/install.sh' || pathname === '/ct.sh') {
    const file = pathname.slice(1);
    if (!fs.existsSync(path.join(ROOT, file))) return false;
    const body = scriptWithBase(req, file);
    res.writeHead(200, { 'Content-Type': 'text/x-shellscript; charset=utf-8', 'Content-Disposition': `inline; filename="${file}"`, 'Cache-Control': 'no-store' });
    res.end(body);
    return true;
  }
  if (pathname === '/nextvirt.tar.gz') {
    if (!fs.existsSync(DIST)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Archive absente : relance « bash install.sh update »');
      return true;
    }
    const fd = fs.openSync(DIST, 'r'); // fichier figé même si une MAJ le remplace pendant l'envoi
    const size = fs.fstatSync(fd).size;
    const rs = fs.createReadStream(null, { fd });
    rs.on('error', () => res.destroy());
    res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': 'attachment; filename="nextvirt.tar.gz"', 'Content-Length': size });
    rs.pipe(res);
    return true;
  }
  if (pathname.startsWith('/templates/')) {
    const fname = pathname.slice(11);
    if (!TEMPLATE_FILE_RE.test(fname)) return false;
    const full = path.join(DATA_DIR, 'templates', fname);
    if (!fs.existsSync(full)) return false;
    const fd = fs.openSync(full, 'r');
    const size = fs.fstatSync(fd).size;
    const rs = fs.createReadStream(null, { fd });
    rs.on('error', () => res.destroy());
    res.writeHead(200, { 'Content-Type': 'application/zstd', 'Content-Disposition': `attachment; filename="${fname}"`, 'Content-Length': size });
    rs.pipe(res);
    return true;
  }
  if (pathname.startsWith('/files/')) {
    let rel;
    try {
      rel = decodeURIComponent(pathname.slice(7));
    } catch {
      rel = '';
    }
    if (!SOURCE_SET.has(rel)) return false;
    const name = rel.split('/').pop();
    const body = SCRIPTS.has(rel) ? Buffer.from(scriptWithBase(req, rel)) : fs.readFileSync(path.join(ROOT, rel));
    res.writeHead(200, {
      'Content-Type': `${MIME[path.extname(rel)] || 'text/plain'}; charset=utf-8`,
      'Content-Disposition': `attachment; filename="${name.replace(/"/g, '')}"`,
      'Content-Length': body.length,
      'Cache-Control': 'no-cache',
    });
    res.end(body);
    return true;
  }
  return false;
}

route(
  'GET',
  '/api/downloads',
  async ({ req }) => {
    const base = publicBase(req) || '';
    return {
      base,
      command: `curl -fsSL${tlsEnabled ? 'k' : ''} ${base}/install.sh | bash`,
      ctCommand: `curl -fsSL${tlsEnabled ? 'k' : ''} ${base}/ct.sh | bash -s -- <ID de la CT>`,
      archive: fs.existsSync(DIST) ? { path: '/nextvirt.tar.gz', size: fs.statSync(DIST).size } : null,
      templates: listTemplateFiles(),
      files: SOURCE_FILES,
    };
  },
  { public: true },
);

function securityHeaders(res) {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
}

function serveStatic(pathname, res) {
  const entry = STATIC[pathname];
  if (!entry) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Introuvable');
  }
  fs.readFile(entry[0], (err, data) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Fichier manquant');
    }
    res.writeHead(200, { 'Content-Type': entry[1], 'Cache-Control': pathname === '/' ? 'no-store' : 'no-cache' });
    res.end(data);
  });
}

async function handle(req, res) {
  securityHeaders(res);
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return send(res, 400, { error: 'URL invalide' });
  }
  if (!url.pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Méthode non autorisée' });
    try {
      if (serveDownload(req, res, url.pathname)) return;
    } catch (e) {
      console.error('[download]', e.message);
      return send(res, 500, { error: 'Téléchargement impossible' });
    }
    return serveStatic(url.pathname, res);
  }
  try {
    const m = match(req.method, url.pathname);
    if (!m) throw new HttpError(404, 'Route inconnue');
    // Protection CSRF : en-tête personnalisé impossible à envoyer depuis un autre site sans CORS.
    if (req.method !== 'GET' && req.headers['x-pv'] !== '1') throw new HttpError(403, 'Requête refusée');
    let user = null;
    if (!m.r.public) {
      const s = auth.session(req);
      if (!s || !cfg.users[s.user]) throw new HttpError(401, 'Session expirée, reconnecte-toi');
      user = s.user;
    }
    const body = req.method === 'GET' || req.method === 'DELETE' || m.r.raw ? {} : await readBody(req);
    const out = await m.r.handler({ req, res, params: m.params, body, user, query: url.searchParams });
    if (!res.writableEnded) send(res, 200, out === undefined ? { ok: true } : out);
  } catch (e) {
    const status = e.status >= 400 && e.status < 600 ? e.status : 500;
    if (status >= 500) console.error(`[api] ${req.method} ${url.pathname} :`, e.message);
    if (!res.headersSent) send(res, status, { error: e.message || 'Erreur interne' });
  }
}

/* ------------------------------------------------------------------ */
/* Console (WebSocket ↔ exec Incus)                                    */
/* ------------------------------------------------------------------ */

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

async function consoleSession(client, name, cols, rows) {
  // Écouteurs posés tout de suite : une trame invalide ou une fermeture pendant
  // l'ouverture du shell ne doit ni planter le process ni laisser un shell orphelin.
  let gone = false;
  const early = [];
  client.on('error', () => {});
  client.on('close', () => {
    gone = true;
  });
  const onEarly = (m, bin) => {
    if (early.length < 100) early.push([m, bin]);
  };
  client.on('message', onEarly);
  const fail = (msg) => {
    try {
      client.send(JSON.stringify({ type: 'error', message: msg }));
    } catch {
      /* ignore */
    }
    client.close();
  };
  let term;
  try {
    const inst = await incus.get(`/1.0/instances/${name}`);
    if (inst.status !== 'Running') return fail('Le conteneur n’est pas démarré.');
    term = await incus.openShell(name, cols, rows);
  } catch (e) {
    return fail(e.message);
  }
  const { data, control } = term;
  if (gone || client.readyState !== 1) {
    data.on('error', () => {});
    control.on('error', () => {});
    data.terminate();
    control.terminate();
    return;
  }
  client.off('message', onEarly);
  const queue = [];
  let closed = false;
  const closeAll = () => {
    if (closed) return;
    closed = true;
    for (const s of [data, control, client]) {
      try {
        s.close();
      } catch {
        /* ignore */
      }
    }
  };
  data.on('open', () => {
    for (const b of queue.splice(0)) data.send(b);
  });
  // Contrôle de débit : si le navigateur lit moins vite que le shell n'écrit (yes, cat …),
  // on met en pause la lecture côté Incus au lieu de tout garder en mémoire.
  let paused = false;
  data.on('message', (buf) => {
    if (client.readyState !== 1) return;
    client.send(buf, { binary: true });
    if (!paused && client.bufferedAmount > 4 * 1024 * 1024 && data._socket) {
      paused = true;
      data._socket.pause();
      const t = setInterval(() => {
        if (client.readyState !== 1 || client.bufferedAmount < 1024 * 1024) {
          clearInterval(t);
          paused = false;
          if (data._socket) data._socket.resume();
        }
      }, 50);
    }
  });
  data.on('close', closeAll);
  data.on('error', (e) => fail(`Terminal : ${e.message}`));
  let pendingResize = null;
  control.on('open', () => {
    if (pendingResize) control.send(pendingResize);
    pendingResize = null;
  });
  control.on('error', () => {});
  control.on('close', closeAll);
  client.on('message', (msg, isBinary) => {
    if (!isBinary) {
      try {
        const j = JSON.parse(msg.toString());
        if (j.type === 'resize') {
          const msgResize = JSON.stringify({ command: 'window-resize', args: { width: String(j.cols | 0), height: String(j.rows | 0) } });
          // Le canal control peut ne pas être encore ouvert : on garde la dernière taille demandée.
          if (control.readyState === 1) control.send(msgResize);
          else pendingResize = msgResize;
        }
      } catch {
        /* ignore */
      }
      return;
    }
    if (data.readyState === 1) data.send(msg, { binary: true });
    else if (queue.length < 100) queue.push(msg);
  });
  client.on('close', closeAll);
  client.on('error', closeAll);
  for (const [m, bin] of early) client.emit('message', m, bin);
}

function onUpgrade(req, socket, head) {
  try {
    upgrade(req, socket, head);
  } catch (e) {
    console.error('[console] upgrade :', e.message);
    socket.destroy();
  }
}

function upgrade(req, socket, head) {
  const reject = (code, text) => {
    socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return reject(400, 'Bad Request');
  }
  const m = url.pathname.match(/^\/api\/instances\/([^/]+)\/console$/);
  if (!m || !NAME_RE.test(m[1])) return reject(404, 'Not Found');
  const s = auth.session(req);
  if (!s || !cfg.users[s.user]) return reject(401, 'Unauthorized');
  let originHost = '';
  try {
    originHost = new URL(req.headers.origin || '').host;
  } catch {
    /* pas d'origine */
  }
  if (!originHost || originHost !== req.headers.host) return reject(403, 'Forbidden');
  const cols = Math.min(500, Math.max(10, Number(url.searchParams.get('cols')) || 80));
  const rows = Math.min(200, Math.max(5, Number(url.searchParams.get('rows')) || 24));
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
    consoleSession(ws, m[1], cols, rows);
  });
}

// Détection des clients morts (Wi-Fi coupé, NAT expiré) : ferme shell et websockets Incus.
wss.on('connection', (ws) => {
  ws.alive = true;
  ws.on('pong', () => {
    ws.alive = true;
  });
});
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) {
      ws.terminate();
      continue;
    }
    ws.alive = false;
    if (ws.readyState === 1) ws.ping();
  }
}, 30000).unref();

/* ------------------------------------------------------------------ */

const server = tlsEnabled
  ? https.createServer({ cert: fs.readFileSync(cfg.tls.cert), key: fs.readFileSync(cfg.tls.key) }, handle)
  : http.createServer(handle);
server.on('upgrade', onUpgrade);
// Évite les « connexion réinitialisée » quand un client réutilise une connexion keep-alive.
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.requestTimeout = 0; // les envois de modèles peuvent durer longtemps

/**
 * Un seul port pour HTTPS et HTTP : on lit le premier octet de la connexion.
 * 0x16 = début d'une poignée de main TLS → serveur HTTPS ; sinon c'est du HTTP clair
 * (adresse tapée sans https://) → redirection 301 vers https://.
 */
const net = require('net');
// Désactivé : le TLS natif de Node lit directement la socket et perd l'octet relu
// (les connexions HTTPS échouaient). À refaire autrement avant de le réactiver.
const SNIFF_HTTP = false;
const front = tlsEnabled && SNIFF_HTTP
  ? net.createServer((sock) => {
      sock.on('error', () => sock.destroy());
      sock.setTimeout(15000, () => sock.destroy());
      sock.once('data', (buf) => {
        sock.setTimeout(0);
        sock.pause();
        sock.unshift(buf);
        if (buf[0] === 0x16) {
          server.emit('connection', sock);
          sock.resume();
          return;
        }
        const head = buf.toString('latin1');
        const hostLine = head.match(/^host:\s*([^\r\n]+)/im);
        let host = hostLine ? hostLine[1].trim() : '';
        if (!HOST_RE.test(host)) host = `${cfg.listen === '0.0.0.0' ? 'localhost' : cfg.listen}:${cfg.port}`;
        const pathM = head.match(/^[A-Z]+ (\/[^\s]*) HTTP/);
        const p = pathM && /^\/[\x21-\x7e]*$/.test(pathM[1]) ? pathM[1] : '/';
        const loc = `https://${host}${p}`;
        sock.end(`HTTP/1.1 301 Moved Permanently\r\nLocation: ${loc}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      });
    })
  : server;

front.listen(cfg.port, cfg.listen, () => {
  console.log(`NextVirt ${VERSION} à l'écoute sur ${tlsEnabled ? 'https' : 'http'}://${cfg.listen}:${cfg.port} (socket Incus ${incus.SOCKET})`);
  if (!tlsEnabled) console.warn('ATTENTION : certificat TLS absent, le panel tourne en HTTP clair.');
});
stats.startCollector();

process.on('SIGTERM', () => {
  server.close();
  process.exit(0);
});

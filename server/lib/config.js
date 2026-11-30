'use strict';
const fs = require('fs');

const CONFIG_PATH = process.env.NEXTVIRT_CONFIG || '/etc/nextvirt/config.json';

const DEFAULTS = {
  listen: '0.0.0.0',
  port: 8006,
  tls: { cert: '/etc/nextvirt/tls/cert.pem', key: '/etc/nextvirt/tls/key.pem' },
  storagePool: 'default',
  network: 'incusbr0',
  imageServer: 'https://images.linuxcontainers.org',
  users: {},
};

function load() {
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  return { ...DEFAULTS, ...raw, tls: { ...DEFAULTS.tls, ...(raw.tls || {}) }, users: raw.users || {} };
}

function exists() {
  return fs.existsSync(CONFIG_PATH);
}

function save(cfg) {
  const tmp = `${CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
}

module.exports = { CONFIG_PATH, DEFAULTS, load, save, exists };

#!/usr/bin/env node
'use strict';
/**
 * Outil d'administration local de NextVirt.
 *   node cli.js init                 crée la config (si absente) + compte admin, affiche le mot de passe
 *   node cli.js passwd <user>        (ré)initialise le mot de passe (aléatoire, ou variable PV_PASSWORD)
 *   node cli.js users                liste les comptes
 */
const crypto = require('crypto');
const config = require('./lib/config');
const auth = require('./lib/auth');

function randomPassword() {
  return crypto.randomBytes(12).toString('base64url');
}

async function setPassword(cfg, user, password) {
  cfg.users[user] = { ...(cfg.users[user] || { created: new Date().toISOString() }), hash: await auth.hashPassword(password) };
  config.save(cfg);
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'init') {
    if (config.exists()) {
      console.log(`Configuration déjà présente : ${config.CONFIG_PATH}`);
      return;
    }
    const cfg = JSON.parse(JSON.stringify(config.DEFAULTS));
    if (process.env.PV_POOL) cfg.storagePool = process.env.PV_POOL;
    if (process.env.PV_NETWORK) cfg.network = process.env.PV_NETWORK;
    if (process.env.PV_PORT) cfg.port = Number(process.env.PV_PORT);
    const pw = process.env.PV_PASSWORD || randomPassword();
    await setPassword(cfg, 'admin', pw);
    console.log(`ADMIN_PASSWORD=${pw}`);
    return;
  }
  if (cmd === 'passwd') {
    const user = String(arg || 'admin').toLowerCase();
    if (!auth.USERNAME_RE.test(user)) throw new Error('Nom d’utilisateur invalide');
    const cfg = config.load();
    const pw = process.env.PV_PASSWORD || randomPassword();
    await setPassword(cfg, user, pw);
    console.log(`ADMIN_PASSWORD=${pw}`);
    return;
  }
  if (cmd === 'users') {
    const cfg = config.load();
    for (const u of Object.keys(cfg.users)) console.log(u);
    return;
  }
  console.log('Usage : node cli.js init | passwd <utilisateur> | users');
  process.exitCode = 1;
}

main().catch((e) => {
  console.error(`Erreur : ${e.message}`);
  process.exit(1);
});

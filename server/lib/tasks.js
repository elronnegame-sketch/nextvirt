'use strict';
/** Journal des tâches façon Proxmox, avec verrou par cible (une tâche à la fois par conteneur). */
const crypto = require('crypto');

const MAX = 300;
const list = [];

class TaskConflict extends Error {
  constructor(target) {
    super(`Une tâche est déjà en cours sur « ${target} », réessaie quand elle sera finie.`);
    this.status = 409;
  }
}

function running(target) {
  return list.find((t) => t.target === target && t.status === 'running');
}

function start(type, target, user, fn) {
  if (target && running(target)) throw new TaskConflict(target);
  const t = {
    id: `UNV:${Date.now().toString(16)}:${crypto.randomBytes(3).toString('hex')}`,
    type,
    target,
    user,
    started: Date.now(),
    ended: null,
    status: 'running',
    error: null,
    log: [],
  };
  const log = (msg) => {
    t.log.push(`${new Date().toISOString().slice(11, 19)}  ${msg}`);
    if (t.log.length > 500) t.log.shift();
  };
  list.unshift(t);
  if (list.length > MAX) list.length = MAX;
  log(`Début : ${type}${target ? ` (${target})` : ''} par ${user}`);
  Promise.resolve()
    .then(() => fn(log))
    .then(
      () => {
        t.status = 'OK';
        log('TASK OK');
      },
      (e) => {
        t.status = 'error';
        t.error = (e && e.message) || String(e);
        log(`TASK ERROR : ${t.error}`);
      },
    )
    .finally(() => {
      t.ended = Date.now();
    });
  return t;
}

function brief(t) {
  const { log, ...rest } = t;
  return rest;
}

function all() {
  return list.map(brief);
}

function get(id) {
  return list.find((t) => t.id === id) || null;
}

module.exports = { start, all, get, running, brief };

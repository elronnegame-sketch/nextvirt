'use strict';
/**
 * Client minimal de l'API REST d'Incus via son socket Unix.
 * Doc : https://linuxcontainers.org/incus/docs/main/rest-api/
 */
const http = require('http');
const WebSocket = require('ws');

const SOCKET = process.env.INCUS_SOCKET || '/var/lib/incus/unix.socket';

class IncusError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status && status >= 400 && status < 600 ? status : 500;
  }
}

function raw(method, path, body, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { Accept: 'application/json' };
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = data.length;
    }
    const req = http.request({ socketPath: SOCKET, method, path, headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return reject(new IncusError(`Réponse illisible d'Incus (HTTP ${res.statusCode})`, 502));
        }
        if (json.type === 'error' || res.statusCode >= 400) {
          return reject(new IncusError(json.error || `Erreur Incus (HTTP ${res.statusCode})`, json.error_code || res.statusCode));
        }
        resolve(json);
      });
    });
    req.on('timeout', () => req.destroy(new IncusError('Incus ne répond pas (délai dépassé)', 504)));
    req.on('error', (e) => {
      if (e instanceof IncusError) return reject(e);
      if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') {
        return reject(new IncusError(`Socket Incus introuvable (${SOCKET}) : le service incus tourne-t-il ?`, 503));
      }
      if (e.code === 'EACCES') return reject(new IncusError(`Accès refusé au socket Incus (${SOCKET}) : groupe incus-admin manquant ?`, 503));
      reject(new IncusError(e.message, 502));
    });
    if (data) req.write(data);
    req.end();
  });
}

async function get(path) {
  return (await raw('GET', path)).metadata;
}

/** Attend la fin d'une opération asynchrone et lève une erreur si elle a échoué. */
async function wait(opId, timeoutSec = 900) {
  const r = await raw('GET', `/1.0/operations/${opId}/wait?timeout=${timeoutSec}`, undefined, (timeoutSec + 15) * 1000);
  const op = r.metadata || {};
  if (op.status === 'Failure' || op.status_code >= 400) throw new IncusError(op.err || 'Opération Incus échouée', 500);
  if (op.status === 'Running' || op.status === 'Pending') throw new IncusError('Opération Incus trop longue (toujours en cours)', 504);
  return op;
}

/** Appel qui suit automatiquement les opérations asynchrones. */
async function call(method, path, body, timeoutSec = 900) {
  const r = await raw(method, path, body);
  if (r.type === 'async' && r.metadata && r.metadata.id) return wait(r.metadata.id, timeoutSec);
  return r.metadata;
}

const BASE_ENV = {
  HOME: '/root',
  USER: 'root',
  LANG: 'C.UTF-8',
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
};

/** Exécute une commande non interactive dans l'instance et renvoie son code retour. */
async function exec(name, command, { env = {}, timeoutSec = 900 } = {}) {
  const op = await call(
    'POST',
    `/1.0/instances/${name}/exec`,
    {
      command,
      environment: { ...BASE_ENV, ...env },
      cwd: '/root',
      'wait-for-websocket': false,
      interactive: false,
      'record-output': false,
    },
    timeoutSec,
  );
  const ret = op.metadata && op.metadata.return;
  return typeof ret === 'number' ? ret : 0;
}

function opSocket(opId, secret) {
  return new WebSocket(`ws+unix://${SOCKET}:/1.0/operations/${opId}/websocket?secret=${encodeURIComponent(secret)}`);
}

/** Ouvre un shell root interactif (pty) dans le conteneur : renvoie les websockets data + control. */
async function openShell(name, cols, rows) {
  const r = await raw('POST', `/1.0/instances/${name}/exec`, {
    command: ['/bin/sh', '-c', 'if command -v bash >/dev/null 2>&1; then exec bash -l; else exec sh -l; fi'],
    environment: { ...BASE_ENV, TERM: 'xterm-256color' },
    cwd: '/root',
    'wait-for-websocket': true,
    interactive: true,
    width: cols,
    height: rows,
  });
  const opId = r.metadata && r.metadata.id;
  const fds = r.metadata && r.metadata.metadata && r.metadata.metadata.fds;
  if (!opId || !fds || !fds['0'] || !fds.control) throw new IncusError('Incus n’a pas renvoyé de terminal', 502);
  return { opId, data: opSocket(opId, fds['0']), control: opSocket(opId, fds.control) };
}

module.exports = { SOCKET, IncusError, raw, get, call, wait, exec, openShell };

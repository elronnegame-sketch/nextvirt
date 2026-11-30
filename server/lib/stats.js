'use strict';
/** Collecte des métriques (1 point / 10 s, 1 h d'historique) pour l'hôte et chaque conteneur. */
const fs = require('fs');
const os = require('os');
const incus = require('./incus');

const INTERVAL = 10000;
const KEEP = 360;

const history = new Map(); // nom -> [{t, cpu, mem, memMax, netIn, netOut}]
const prev = new Map(); // nom -> {t, cpuNs, rx, tx}
const hostHistory = [];
let hostPrev = null;

function parseSize(v) {
  if (v === undefined || v === null || v === '') return null;
  const m = String(v).trim().match(/^(\d+(?:\.\d+)?)\s*([kmgtpe]?)(i?)b?$/i);
  if (!m) return null;
  const base = m[3] ? 1024 : 1000;
  const p = m[2] ? 'kmgtpe'.indexOf(m[2].toLowerCase()) + 1 : 0;
  return Math.round(Number(m[1]) * base ** p);
}

function hostCores() {
  return os.cpus().length || 1;
}

/** limits.cpu peut valoir « 2 », « 0-3 » ou « 1,3,5 ». */
function cpuCount(v) {
  if (!v) return hostCores();
  if (/^\d+$/.test(v)) return Number(v) || hostCores();
  let n = 0;
  for (const part of String(v).split(',')) {
    const [a, b] = part.split('-').map(Number);
    n += Number.isFinite(b) ? b - a + 1 : 1;
  }
  return n || hostCores();
}

function memLimit(v) {
  const total = os.totalmem();
  if (!v) return total;
  const pct = String(v).match(/^(\d+(?:\.\d+)?)%$/);
  if (pct) return Math.round((total * Number(pct[1])) / 100);
  return parseSize(v) || total;
}

function netCounters(network) {
  let rx = 0;
  let tx = 0;
  for (const [name, n] of Object.entries(network || {})) {
    if (name === 'lo' || !n || !n.counters) continue;
    rx += n.counters.bytes_received || 0;
    tx += n.counters.bytes_sent || 0;
  }
  return { rx, tx };
}

function push(arr, point) {
  arr.push(point);
  if (arr.length > KEEP) arr.splice(0, arr.length - KEEP);
}

function readHostCpu() {
  const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
  const idle = (line[3] || 0) + (line[4] || 0);
  const total = line.slice(0, 8).reduce((a, b) => a + (b || 0), 0);
  return { idle, total };
}

function readHostNet() {
  let rx = 0;
  let tx = 0;
  try {
    for (const l of fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2)) {
      const [iface, rest] = l.split(':');
      if (!rest) continue;
      const name = iface.trim();
      if (name === 'lo' || name.startsWith('veth') || name.startsWith('incusbr') || name.startsWith('tap')) continue;
      const f = rest.trim().split(/\s+/).map(Number);
      rx += f[0] || 0;
      tx += f[8] || 0;
    }
  } catch {
    /* ignore */
  }
  return { rx, tx };
}

function readMeminfo() {
  const out = {};
  for (const l of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
    const m = l.match(/^(\w+):\s+(\d+)/);
    if (m) out[m[1]] = Number(m[2]) * 1024;
  }
  return out;
}

async function collectInstances(now) {
  const list = await incus.get('/1.0/instances?recursion=2');
  const seen = new Set();
  for (const inst of list) {
    seen.add(inst.name);
    const st = inst.state || {};
    const cfg = inst.expanded_config || {};
    const cpuNs = (st.cpu && st.cpu.usage) || 0;
    const { rx, tx } = netCounters(st.network);
    const p = prev.get(inst.name);
    const point = {
      t: now,
      cpu: 0,
      mem: (st.memory && st.memory.usage) || 0,
      memMax: memLimit(cfg['limits.memory']),
      netIn: 0,
      netOut: 0,
    };
    if (inst.status === 'Running' && p && now > p.t && cpuNs >= p.cpuNs) {
      const dt = (now - p.t) / 1000;
      point.cpu = Math.min(100, ((cpuNs - p.cpuNs) / 1e9 / dt / cpuCount(cfg['limits.cpu'])) * 100);
      point.netIn = Math.max(0, (rx - p.rx) / dt);
      point.netOut = Math.max(0, (tx - p.tx) / dt);
    }
    prev.set(inst.name, { t: now, cpuNs, rx, tx });
    if (!history.has(inst.name)) history.set(inst.name, []);
    push(history.get(inst.name), point);
  }
  for (const name of [...history.keys()]) {
    if (!seen.has(name)) {
      history.delete(name);
      prev.delete(name);
    }
  }
}

function collectHost(now) {
  const cpu = readHostCpu();
  const net = readHostNet();
  const mem = readMeminfo();
  const point = { t: now, cpu: 0, mem: (mem.MemTotal || 0) - (mem.MemAvailable || 0), memMax: mem.MemTotal || 0, netIn: 0, netOut: 0 };
  if (hostPrev) {
    const dt = (now - hostPrev.t) / 1000;
    const dTotal = cpu.total - hostPrev.cpu.total;
    if (dTotal > 0) point.cpu = Math.max(0, Math.min(100, (1 - (cpu.idle - hostPrev.cpu.idle) / dTotal) * 100));
    point.netIn = Math.max(0, (net.rx - hostPrev.net.rx) / dt);
    point.netOut = Math.max(0, (net.tx - hostPrev.net.tx) / dt);
  }
  hostPrev = { t: now, cpu, net };
  push(hostHistory, point);
}

async function collect() {
  const now = Date.now();
  try {
    collectHost(now);
  } catch (e) {
    console.error('[stats] hôte :', e.message);
  }
  try {
    await collectInstances(now);
  } catch (e) {
    console.error('[stats] instances :', e.message);
  }
}

function startCollector() {
  collect();
  setInterval(collect, INTERVAL).unref();
}

function hostInfo() {
  const mem = readMeminfo();
  return {
    hostname: os.hostname(),
    kernel: os.release(),
    cpuModel: (os.cpus()[0] && os.cpus()[0].model) || 'inconnu',
    cores: hostCores(),
    loadavg: os.loadavg(),
    uptime: os.uptime(),
    memTotal: mem.MemTotal || 0,
    memUsed: (mem.MemTotal || 0) - (mem.MemAvailable || 0),
    swapTotal: mem.SwapTotal || 0,
    swapUsed: (mem.SwapTotal || 0) - (mem.SwapFree || 0),
  };
}

module.exports = {
  startCollector,
  hostInfo,
  hostHistory: () => hostHistory,
  instanceHistory: (name) => history.get(name) || [],
  lastPoint: (name) => {
    const h = history.get(name);
    return h && h.length ? h[h.length - 1] : null;
  },
  parseSize,
  cpuCount,
  memLimit,
};

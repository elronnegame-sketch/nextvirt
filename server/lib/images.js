'use strict';
/**
 * Import d'archives de rootfs (modèles CT Proxmox .tar.zst/.tar.gz/.tar.xz, sauvegardes
 * vzdump-lxc, rootfs .tar) en images Incus « split » : metadata.tar.gz généré ici +
 * l'archive envoyée telle quelle comme rootfs (Incus détecte gzip/xz/zstd/bzip2).
 */
const fs = require('fs');
const os = require('os');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const incus = require('./incus');

const ALIAS_PREFIX = 'local/';

function incusArch() {
  const a = os.arch();
  return { x64: 'x86_64', arm64: 'aarch64', arm: 'armv7l', ia32: 'i686', ppc64: 'ppc64le', s390x: 's390x', riscv64: 'riscv64' }[a] || a;
}

/** Archive tar (ustar) contenant un seul fichier. */
function tarSingle(name, content) {
  const data = Buffer.from(content);
  const h = Buffer.alloc(512, 0);
  const put = (str, off, len) => h.write(str, off, len, 'ascii');
  const oct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
  put(name, 0, 100);
  put(oct(0o644, 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(data.length, 12), 124, 12);
  put(oct(Math.floor(Date.now() / 1000), 12), 136, 12);
  put('        ', 148, 8);
  put('0', 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  let sum = 0;
  for (const b of h) sum += b;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512, 0);
  return Buffer.concat([h, data, pad, Buffer.alloc(1024, 0)]);
}

function yamlStr(s) {
  return JSON.stringify(String(s)); // une chaîne JSON est une chaîne YAML valide
}

function metadataTarball({ description, os: osName, release }) {
  const yaml = [
    `architecture: ${incusArch()}`,
    `creation_date: ${Math.floor(Date.now() / 1000)}`,
    'properties:',
    `  description: ${yamlStr(description)}`,
    `  os: ${yamlStr(osName || 'linux')}`,
    `  release: ${yamlStr(release || '')}`,
    'templates: {}',
    '',
  ].join('\n');
  return zlib.gzipSync(tarSingle('metadata.yaml', yaml));
}

/** Devine système et version depuis un nom de fichier Proxmox (debian-12-standard_12.7-1_amd64.tar.zst). */
function guessFromFilename(filename) {
  const base = String(filename || '').replace(/\.(tar\.(gz|xz|zst|bz2)|tgz|tar)$/i, '');
  const m = base.match(/^([a-z]+)-([0-9][0-9.]*)/i);
  if (m) return { os: m[1].toLowerCase(), release: m[2] };
  if (/^vzdump-lxc/i.test(base)) return { os: 'linux', release: 'sauvegarde' };
  return { os: 'linux', release: '' };
}

/** Lit les premiers octets pour vérifier qu'on a bien une archive supportée. */
function detectCompression(file) {
  const fd = fs.openSync(file, 'r');
  const b = Buffer.alloc(512);
  fs.readSync(fd, b, 0, 512, 0);
  fs.closeSync(fd);
  if (b[0] === 0x1f && b[1] === 0x8b) return 'gzip';
  if (b[0] === 0x28 && b[1] === 0xb5 && b[2] === 0x2f && b[3] === 0xfd) return 'zstd';
  if (b[0] === 0xfd && b.toString('latin1', 1, 6) === '7zXZ\0') return 'xz';
  if (b.toString('latin1', 0, 3) === 'BZh') return 'bzip2';
  if (b.toString('latin1', 257, 262) === 'ustar') return 'tar';
  return null;
}

/** Envoie metadata + rootfs à POST /1.0/images (multipart, en flux) et renvoie l'empreinte. */
function uploadSplitImage(metaBuf, rootfsPath, rootfsName, log) {
  return new Promise((resolve, reject) => {
    const boundary = `----nextvirt${crypto.randomBytes(12).toString('hex')}`;
    const partHead = (field, filename) =>
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
    const metaPart = Buffer.concat([partHead('metadata', 'metadata.tar.gz'), metaBuf, Buffer.from('\r\n')]);
    const rootHead = partHead('rootfs', rootfsName.replace(/["\r\n]/g, '_'));
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const size = fs.statSync(rootfsPath).size;
    const req = http.request(
      {
        socketPath: incus.SOCKET,
        method: 'POST',
        path: '/1.0/images',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': metaPart.length + rootHead.length + size + tail.length,
          'X-Incus-public': '0',
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', async () => {
          let json;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            return reject(new Error(`Réponse illisible d'Incus (HTTP ${res.statusCode})`));
          }
          if (json.type === 'error' || res.statusCode >= 400) return reject(new Error(json.error || `Erreur Incus ${res.statusCode}`));
          try {
            log('Archive transmise à Incus, décompression et vérification…');
            const op = await incus.wait(json.metadata.id, 3600);
            const fp = op.metadata && op.metadata.fingerprint;
            if (!fp) return reject(new Error('Incus n’a pas renvoyé d’empreinte d’image'));
            resolve(fp);
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on('error', reject);
    req.write(metaPart);
    req.write(rootHead);
    const rs = fs.createReadStream(rootfsPath);
    rs.on('error', (e) => {
      req.destroy(e);
      reject(e);
    });
    rs.on('end', () => req.end(tail));
    rs.pipe(req, { end: false });
  });
}

async function importArchive({ file, filename, name, description }, log) {
  const comp = detectCompression(file);
  if (!comp) throw new Error('Format non reconnu : il faut une archive .tar, .tar.gz, .tar.xz, .tar.zst ou .tar.bz2');
  const guess = guessFromFilename(filename);
  log(`Archive ${filename} (${comp}), système détecté : ${guess.os} ${guess.release}`.trim());
  const meta = metadataTarball({ description: description || filename, os: guess.os, release: guess.release });
  const fp = await uploadSplitImage(meta, file, filename, log);
  log(`Image créée : ${fp.slice(0, 12)}`);
  const alias = ALIAS_PREFIX + name;
  try {
    await incus.call('DELETE', `/1.0/images/aliases/${encodeURIComponent(alias)}`);
    log(`Ancien alias ${alias} remplacé`);
  } catch {
    /* pas d'alias existant */
  }
  await incus.call('POST', '/1.0/images/aliases', { name: alias, target: fp, description: description || filename });
  log(`Alias ${alias} disponible dans « Créer un CT »`);
  return { fingerprint: fp, alias };
}

async function listLocal() {
  const imgs = await incus.get('/1.0/images?recursion=1');
  return imgs
    .filter((i) => i.type === 'container')
    .map((i) => ({
      fingerprint: i.fingerprint,
      aliases: (i.aliases || []).map((a) => a.name),
      description: (i.properties || {}).description || '',
      os: (i.properties || {}).os || '',
      release: (i.properties || {}).release || '',
      size: i.size,
      created: i.uploaded_at || i.created_at,
      cached: !!i.cached,
    }));
}

module.exports = { ALIAS_PREFIX, importArchive, listLocal, detectCompression };

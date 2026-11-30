'use strict';
(() => {
  /* ---------------------------------------------------------------- */
  /* Outils                                                           */
  /* ---------------------------------------------------------------- */
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const icon = (id) => `<svg><use href="#i-${id}"/></svg>`;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function fmtBytes(b, dec = 1) {
    if (b === null || b === undefined || Number.isNaN(b)) return '—';
    const u = ['o', 'Kio', 'Mio', 'Gio', 'Tio', 'Pio'];
    let i = 0;
    let v = Number(b);
    while (Math.abs(v) >= 1024 && i < u.length - 1) {
      v /= 1024;
      i += 1;
    }
    return `${v.toFixed(i === 0 ? 0 : dec).replace('.', ',')} ${u[i]}`;
  }
  const fmtRate = (b) => `${fmtBytes(b)}/s`;
  const fmtPct = (v) => `${(v || 0).toFixed(1).replace('.', ',')} %`;
  function fmtDur(sec) {
    sec = Math.max(0, Math.floor(sec));
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return d ? `${d} j ${h} h ${m} min` : h ? `${h} h ${m} min` : `${m} min ${sec % 60} s`;
  }
  const fmtDate = (t) => (t ? new Date(t).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'medium' }) : '');
  const fmtTime = (t) => (t ? new Date(t).toLocaleTimeString('fr-FR') : '');
  const STATUS_FR = { running: 'En marche', stopped: 'Arrêté', frozen: 'En pause', error: 'Erreur' };

  function toast(msg, kind = '') {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = msg;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), kind === 'err' ? 7000 : 4000);
  }

  async function api(method, url, body) {
    const opt = { method, headers: { 'X-PV': '1' }, credentials: 'same-origin' };
    if (body !== undefined) {
      opt.headers['Content-Type'] = 'application/json';
      opt.body = JSON.stringify(body);
    }
    const r = await fetch(url, opt);
    let data = null;
    try {
      data = await r.json();
    } catch {
      /* corps vide */
    }
    if (r.status === 401 && url !== '/api/login') {
      showLogin();
      throw new Error('Session expirée');
    }
    if (!r.ok) throw new Error((data && data.error) || `Erreur ${r.status}`);
    return data;
  }

  /* ---------------------------------------------------------------- */
  /* État                                                             */
  /* ---------------------------------------------------------------- */
  const S = {
    me: null,
    node: null,
    instances: [],
    tasks: [],
    sel: 'node',
    tab: 'summary',
    detail: null,
    filter: '',
    gen: 0,
    console: null,
    poll: null,
  };

  const VIEWS = {
    dc: [
      ['summary', 'Résumé'],
      ['users', 'Utilisateurs'],
      ['downloads', 'Téléchargements'],
    ],
    node: [
      ['summary', 'Résumé'],
      ['cts', 'Conteneurs'],
      ['network', 'Réseau'],
      ['templates', 'Modèles'],
    ],
    ct: [
      ['summary', 'Résumé'],
      ['console', 'Console'],
      ['resources', 'Ressources'],
      ['network', 'Réseau'],
      ['snapshots', 'Snapshots'],
      ['options', 'Options'],
    ],
  };

  const kindOf = (sel) => (sel.startsWith('ct:') ? 'ct' : sel);
  const ctName = () => (S.sel.startsWith('ct:') ? S.sel.slice(3) : null);
  const ctLabel = (i) => (i.id ? `${i.id} (${i.name})` : i.name);
  const findCt = (name) => S.instances.find((i) => i.name === name);

  function setHash() {
    const h = `#${S.sel.replace(':', '/')}/${S.tab}`;
    if (location.hash !== h) history.replaceState(null, '', h);
  }
  function readHash() {
    const m = location.hash.slice(1).split('/');
    if (m[0] === 'ct' && m[1]) {
      try {
        S.sel = `ct:${decodeURIComponent(m[1])}`;
      } catch {
        S.sel = 'node';
      }
      S.tab = m[2] || 'summary';
    } else if (m[0] === 'dc' || m[0] === 'node') {
      S.sel = m[0];
      S.tab = m[1] || 'summary';
    }
    if (!VIEWS[kindOf(S.sel)].some(([k]) => k === S.tab)) S.tab = 'summary';
  }

  /* ---------------------------------------------------------------- */
  /* Fenêtres modales                                                 */
  /* ---------------------------------------------------------------- */
  function modal({ title, body = '', wide = false, onClose = null }) {
    const wrap = document.createElement('div');
    wrap.className = 'modal-wrap';
    wrap.innerHTML = `<div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true"><div class="modal-head"><span>${esc(title)}</span><button class="x" type="button" aria-label="Fermer">×</button></div><div class="modal-body">${body}</div><div class="modal-foot"></div></div>`;
    document.body.appendChild(wrap);
    const close = () => {
      if (!wrap.isConnected) return;
      wrap.remove();
      if (onClose) onClose();
    };
    $('.x', wrap).addEventListener('click', close);
    wrap.addEventListener('mousedown', (e) => {
      if (e.target === wrap) close();
    });
    const first = $('input, select, textarea', wrap);
    if (first) setTimeout(() => first.focus(), 30);
    return { el: wrap, body: $('.modal-body', wrap), foot: $('.modal-foot', wrap), close };
  }

  function formModal({ title, fields, submit = 'Valider', danger = false, onSubmit }) {
    const m = modal({ title, body: `<form class="mf" style="display:grid;gap:12px">${fields}<div class="err-box"></div><button type="submit" hidden></button></form>` });
    m.foot.innerHTML = `<button class="btn" type="button" data-c>Annuler</button><button class="btn ${danger ? 'danger solid' : 'primary'}" type="button" data-s>${esc(submit)}</button>`;
    const form = $('form', m.el);
    const errBox = $('.err-box', m.el);
    let busy = false;
    const go = async (e) => {
      if (e) e.preventDefault();
      if (busy) return;
      busy = true;
      errBox.textContent = '';
      const btn = $('[data-s]', m.foot);
      btn.disabled = true;
      try {
        await onSubmit(Object.fromEntries(new FormData(form)), form);
        m.close();
      } catch (err) {
        errBox.textContent = err.message;
      } finally {
        busy = false;
        btn.disabled = false;
      }
    };
    form.addEventListener('submit', go);
    $('[data-s]', m.foot).addEventListener('click', go);
    $('[data-c]', m.foot).addEventListener('click', m.close);
    return m;
  }

  function confirmBox({ title, message, confirm = 'Confirmer', danger = false, typeToConfirm = null }) {
    return new Promise((resolve) => {
      let answer = false;
      const m = modal({
        title,
        body: `<div>${message}</div>${typeToConfirm ? `<label>Tape <b>${esc(typeToConfirm)}</b> pour confirmer<input data-t autocomplete="off"></label>` : ''}`,
        onClose: () => resolve(answer),
      });
      m.foot.innerHTML = `<button class="btn" data-c>Annuler</button><button class="btn ${danger ? 'danger solid' : 'primary'}" data-ok ${typeToConfirm ? 'disabled' : ''}>${esc(confirm)}</button>`;
      const ok = $('[data-ok]', m.foot);
      if (typeToConfirm) $('[data-t]', m.el).addEventListener('input', (e) => (ok.disabled = e.target.value !== typeToConfirm));
      $('[data-c]', m.foot).addEventListener('click', m.close);
      ok.addEventListener('click', () => {
        answer = true;
        m.close();
      });
    });
  }

  /* ---------------------------------------------------------------- */
  /* Tâches                                                           */
  /* ---------------------------------------------------------------- */
  async function waitTask(id) {
    for (;;) {
      const t = await api('GET', `/api/tasks/${encodeURIComponent(id)}`);
      if (t.status !== 'running') {
        if (t.status === 'error') throw new Error(t.error || 'Tâche en échec');
        return t;
      }
      await sleep(1200);
    }
  }

  /** Lance une action qui renvoie une tâche, suit son exécution et rafraîchit l'écran. */
  async function runTask(promise, okMsg) {
    try {
      const r = await promise;
      refreshTasks();
      if (!r || !r.task) return r;
      const t = await waitTask(r.task.id);
      if (okMsg) toast(okMsg, 'ok');
      return { ...r, done: t };
    } catch (e) {
      toast(e.message, 'err');
      throw e;
    } finally {
      await refreshAll();
    }
  }

  function renderTasks() {
    const tb = $('#tasks');
    if (!S.tasks.length) {
      tb.innerHTML = '<tr><td colspan="6" class="muted">Aucune tâche pour le moment</td></tr>';
      return;
    }
    tb.innerHTML = S.tasks
      .slice(0, 60)
      .map((t) => {
        const st = t.status === 'running' ? 'task-running' : t.status;
        const txt = t.status === 'running' ? 'En cours' : t.status === 'OK' ? 'OK' : `Erreur : ${t.error}`;
        return `<tr class="click" data-task="${esc(t.id)}"><td>${fmtDate(t.started)}</td><td>${t.ended ? fmtTime(t.ended) : ''}</td><td>${esc(t.user)}</td><td>${esc(t.target || '')}</td><td>${esc(t.type)}</td><td><span class="badge ${st}">${esc(txt)}</span></td></tr>`;
      })
      .join('');
  }

  async function showTaskLog(id) {
    const m = modal({ title: 'Journal de la tâche', body: '<pre class="log">Chargement…</pre>', wide: true });
    m.foot.innerHTML = '<button class="btn" data-c>Fermer</button>';
    $('[data-c]', m.foot).addEventListener('click', m.close);
    const pre = $('pre', m.el);
    for (;;) {
      if (!document.body.contains(m.el)) return;
      try {
        const t = await api('GET', `/api/tasks/${encodeURIComponent(id)}`);
        pre.textContent = t.log.join('\n');
        pre.scrollTop = pre.scrollHeight;
        if (t.status !== 'running') return;
      } catch (e) {
        pre.textContent = e.message;
        return;
      }
      await sleep(1500);
    }
  }

  /* ---------------------------------------------------------------- */
  /* Arbre                                                            */
  /* ---------------------------------------------------------------- */
  function renderTree() {
    const node = S.node ? S.node.hostname : 'nœud';
    const f = S.filter.toLowerCase();
    const items = S.instances.filter((i) => !f || ctLabel(i).toLowerCase().includes(f));
    $('#tree').innerHTML = `
      <div class="ti ${S.sel === 'dc' ? 'sel' : ''}" data-sel="dc">${icon('dc')}Datacenter</div>
      <div class="ti l1 ${S.sel === 'node' ? 'sel' : ''}" data-sel="node">${icon('node')}${esc(node)}</div>
      ${items
        .map(
          (i) =>
            `<div class="ti l2 ${S.sel === `ct:${i.name}` ? 'sel' : ''}" data-sel="ct:${esc(i.name)}" title="${esc(STATUS_FR[i.status] || i.status)}"><span class="st ${esc(i.status)}">${icon('ct')}</span>${esc(ctLabel(i))}</div>`,
        )
        .join('')}`;
  }

  function select(sel, tab = 'summary') {
    if (S.console) {
      S.console.dispose();
      S.console = null;
    }
    S.sel = sel;
    S.tab = tab;
    S.detail = null;
    setHash();
    renderTree();
    renderContent();
  }

  /* ---------------------------------------------------------------- */
  /* Contenu                                                          */
  /* ---------------------------------------------------------------- */
  function toolbarHtml() {
    const k = kindOf(S.sel);
    if (k === 'dc') return '<h1>Datacenter</h1>';
    if (k === 'node') return `<h1>Nœud « ${esc(S.node ? S.node.hostname : '')} »</h1><button class="btn" data-act="create">${icon('plus')}Créer un CT</button>`;
    const i = findCt(ctName());
    if (!i) return '<h1>Conteneur introuvable</h1>';
    const run = i.status === 'running';
    const frozen = i.status === 'frozen';
    return `<h1>Conteneur ${esc(ctLabel(i))} sur le nœud « ${esc(S.node ? S.node.hostname : '')} »</h1>
      <button class="btn" data-power="start" ${run || frozen ? 'disabled' : ''}>${icon('play')}Démarrer</button>
      <button class="btn" data-power="shutdown" ${!run ? 'disabled' : ''}>${icon('power')}Éteindre</button>
      <button class="btn" data-power="stop" ${!run && !frozen ? 'disabled' : ''}>${icon('stop')}Arrêter</button>
      <button class="btn" data-power="reboot" ${!run ? 'disabled' : ''}>${icon('reboot')}Redémarrer</button>
      <button class="btn" data-power="${frozen ? 'unfreeze' : 'freeze'}" ${!run && !frozen ? 'disabled' : ''}>${icon(frozen ? 'play' : 'pause')}${frozen ? 'Reprendre' : 'Pause'}</button>
      <button class="btn" data-goto="console" ${!run ? 'disabled' : ''}>${icon('term')}Console</button>
      <button class="btn danger" data-act="delete-ct">${icon('trash')}Supprimer</button>`;
  }

  function renderContent() {
    const k = kindOf(S.sel);
    const tabs = VIEWS[k];
    const c = $('#content');
    c.innerHTML = `<div class="toolbar">${toolbarHtml()}</div>
      <div class="body"><nav class="subnav">${tabs.map(([key, label]) => `<a data-tab="${key}" class="${S.tab === key ? 'on' : ''}">${label}</a>`).join('')}</nav><div class="panel" id="panel"></div></div>`;
    renderPanel();
  }

  function renderToolbarOnly() {
    const tb = $('#content .toolbar');
    if (tb) tb.innerHTML = toolbarHtml();
  }

  /**
   * Chaque rendu travaille dans un conteneur détaché puis n'est inséré que s'il est
   * toujours le plus récent : un chargement lent ne peut plus écraser l'onglet suivant.
   */
  async function renderPanel(quiet = false) {
    const k = kindOf(S.sel);
    const el = $('#panel');
    if (!el) return;
    const fn = PANELS[k] && PANELS[k][S.tab];
    if (!fn) return;
    const gen = ++S.gen;
    if (S.tab === 'console') {
      await fn(el, quiet);
      return;
    }
    el.classList.remove('flush');
    if (!quiet) el.innerHTML = '<div class="empty">Chargement…</div>';
    const tmp = document.createElement('div');
    try {
      await fn(tmp, quiet);
    } catch (e) {
      if (quiet) return;
      tmp.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    }
    if (gen !== S.gen || !el.isConnected) return;
    el.replaceChildren(...tmp.childNodes);
    drawCharts(el);
  }

  /* ---------------------------------------------------------------- */
  /* Graphiques SVG                                                   */
  /* ---------------------------------------------------------------- */
  function niceMax(v) {
    if (v <= 0) return 1;
    const p = 10 ** Math.floor(Math.log10(v));
    for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * p) return m * p;
    return 10 * p;
  }

  function chartHtml(title, series, fmt, fixedMax) {
    const legend = series.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.label)} : <b>${fmt(s.data.length ? s.data[s.data.length - 1][1] : 0)}</b></span>`).join('');
    return `<div class="card"><h3>${esc(title)}</h3><div class="legend">${legend}</div><div class="chart" data-chart='${esc(JSON.stringify({ series, fixedMax }))}' data-fmt="${esc(fmt.name)}"></div></div>`;
  }

  const FORMATS = { fmtPct, fmtBytes, fmtRate };

  function drawCharts(root) {
    for (const el of $$('.chart', root)) {
      const { series, fixedMax } = JSON.parse(el.dataset.chart);
      const fmt = FORMATS[el.dataset.fmt] || String;
      const w = el.clientWidth || 600;
      const h = el.clientHeight || 170;
      const pad = { l: 64, r: 12, t: 10, b: 22 };
      const now = Date.now();
      const t0 = now - 3600e3;
      const all = series.flatMap((s) => s.data.map((p) => p[1]));
      const max = fixedMax || niceMax(Math.max(0, ...all) * 1.1);
      const x = (t) => pad.l + ((t - t0) / (now - t0)) * (w - pad.l - pad.r);
      const y = (v) => pad.t + (1 - Math.min(v, max) / max) * (h - pad.t - pad.b);
      let svg = `<svg viewBox="0 0 ${w} ${h}">`;
      for (let k = 0; k <= 4; k += 1) {
        const v = (max * k) / 4;
        svg += `<line class="gl" x1="${pad.l}" x2="${w - pad.r}" y1="${y(v)}" y2="${y(v)}"/><text x="${pad.l - 6}" y="${y(v) + 3}" text-anchor="end">${esc(fmt(v))}</text>`;
      }
      for (let k = 0; k <= 4; k += 1) {
        const t = t0 + (k * (now - t0)) / 4;
        svg += `<text x="${x(t)}" y="${h - 6}" text-anchor="${k === 0 ? 'start' : k === 4 ? 'end' : 'middle'}">${new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}</text>`;
      }
      for (const s of series) {
        const pts = s.data.filter((p) => p[0] >= t0);
        if (pts.length < 2) continue;
        const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
        svg += `<path d="${line}L${x(pts[pts.length - 1][0]).toFixed(1)},${y(0)}L${x(pts[0][0]).toFixed(1)},${y(0)}Z" fill="${s.color}" fill-opacity=".12"/>`;
        svg += `<path d="${line}" fill="none" stroke="${s.color}" stroke-width="1.6"/>`;
      }
      if (!series.some((s) => s.data.length >= 2)) svg += `<text x="${w / 2}" y="${h / 2}" text-anchor="middle">Collecte en cours (1 point toutes les 10 s)…</text>`;
      el.innerHTML = `${svg}</svg>`;
    }
  }

  const subnetOf = () => (S.node && S.node.network ? S.node.network.ipv4 : null);
  const netLabel = (n) => (n.type === 'macvlan' ? `${n.name} — LAN sur ${n.parent} (IP de la box)` : `${n.name} — pont ${n.ipv4 || ''}${n.nat ? ' + NAT' : ''}`);

  const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

  function metricCharts(rrd) {
    const c1 = cssVar('--c1');
    const c2 = cssVar('--c2');
    const pick = (k) => rrd.map((p) => [p.t, p[k]]);
    return (
      chartHtml('Utilisation CPU', [{ label: 'CPU', color: c1, data: pick('cpu') }], fmtPct, 100) +
      chartHtml(
        'Mémoire',
        [
          { label: 'Utilisée', color: c1, data: pick('mem') },
          { label: 'Limite', color: c2, data: pick('memMax') },
        ],
        fmtBytes,
      ) +
      chartHtml(
        'Trafic réseau',
        [
          { label: 'Entrant', color: c1, data: pick('netIn') },
          { label: 'Sortant', color: c2, data: pick('netOut') },
        ],
        fmtRate,
      )
    );
  }

  function barHtml(used, total) {
    const pct = total ? Math.min(100, (used / total) * 100) : 0;
    return `<div class="bar ${pct > 90 ? 'crit' : pct > 75 ? 'hot' : ''}"><i style="width:${pct.toFixed(1)}%"></i></div>`;
  }

  /* ---------------------------------------------------------------- */
  /* Panneaux                                                         */
  /* ---------------------------------------------------------------- */
  const PANELS = { dc: {}, node: {}, ct: {} };

  PANELS.dc.summary = async (el) => {
    const n = (S.node = await api('GET', '/api/node'));
    const run = S.instances.filter((i) => i.status === 'running');
    const memAlloc = S.instances.reduce((a, i) => a + (i.memoryLimited ? i.memory : 0), 0);
    const cpuAlloc = S.instances.reduce((a, i) => a + (i.coresLimited ? i.cores : 0), 0);
    el.innerHTML = `
      <div class="stats-row">
        <div class="stat"><span>Nœuds en ligne</span><b>1 / 1</b></div>
        <div class="stat"><span>Conteneurs</span><b>${S.instances.length}</b></div>
        <div class="stat"><span>En marche</span><b>${run.length}</b></div>
        <div class="stat"><span>Cœurs alloués</span><b>${cpuAlloc} / ${n.cores}</b></div>
        <div class="stat"><span>Mémoire allouée</span><b>${fmtBytes(memAlloc)}</b></div>
      </div>
      <div class="card"><h3>Nœuds</h3><table class="grid"><thead><tr><th>Nom</th><th>Statut</th><th>CPU</th><th>Mémoire</th><th>Disponibilité</th><th>Incus</th></tr></thead>
      <tbody><tr class="click" data-sel="node"><td>${esc(n.hostname)}</td><td><span class="badge running">En ligne</span></td><td>${n.cores} cœurs</td><td>${fmtBytes(n.memUsed)} / ${fmtBytes(n.memTotal)}</td><td>${fmtDur(n.uptime)}</td><td>${esc(n.incus.version || '')}</td></tr></tbody></table></div>`;
  };

  PANELS.dc.users = async (el) => {
    const users = await api('GET', '/api/users');
    el.innerHTML = `<div class="stack">
      <div class="card"><h3>Utilisateurs<span class="right"><button class="btn sm" data-act="add-user">${icon('plus')}Ajouter</button></span></h3>
        <table class="grid"><thead><tr><th>Nom</th><th>Créé le</th><th></th></tr></thead><tbody>
        ${users.map((u) => `<tr><td>${esc(u.name)}${u.name === S.me ? ' <span class="muted">(toi)</span>' : ''}</td><td>${fmtDate(u.created)}</td><td style="text-align:right">${u.name === S.me ? '' : `<button class="btn sm danger" data-del-user="${esc(u.name)}">Supprimer</button>`}</td></tr>`).join('')}
        </tbody></table><div class="hint">Tous les comptes ont les droits administrateur complets sur les conteneurs.</div></div>
      <div class="card"><h3>Changer mon mot de passe</h3><form id="pw-form" class="form-row">
        <label>Mot de passe actuel<input type="password" name="current" autocomplete="current-password" required></label>
        <label>Nouveau (8 caractères min.)<input type="password" name="next" autocomplete="new-password" minlength="8" required></label>
        <div><button class="btn primary">Enregistrer</button></div></form></div></div>`;
    $('#pw-form', el).addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('POST', '/api/me/password', Object.fromEntries(new FormData(e.target)));
        e.target.reset();
        toast('Mot de passe changé', 'ok');
      } catch (err) {
        toast(err.message, 'err');
      }
    });
  };

  PANELS.dc.downloads = async (el) => {
    const d = await api('GET', '/api/downloads');
    el.innerHTML = `<div class="stack">
      <div class="card"><h3>Installer dans une CT (une seule commande sur l’hôte)</h3><div class="pad">
        <div class="muted" style="margin-bottom:8px">En root sur l’hôte Proxmox ou LXC (ou via <span class="mono">ssh root@hôte "…"</span>). Le script rend la CT compatible (imbrication), la redémarre si besoin et installe NextVirt dedans. La CT doit être privilégiée.</div>
        <pre class="log" id="dl-ct">${esc(d.ctCommand)}</pre>
        <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn sm" data-act="copy-ct">Copier la commande</button>
          <a class="btn sm" href="/ct.sh" download="ct.sh">ct.sh</a>
        </div></div></div>
      ${
        d.templates && d.templates.length
          ? `<div class="card"><h3>Modèle de CT NextVirt prêt à l’emploi</h3><div class="pad">
        <div class="muted" style="margin-bottom:8px">Debian avec NextVirt déjà installé : NextVirt se configure tout seul au premier démarrage de la CT (Incus, certificat, compte admin). Sur Proxmox : dépose-le dans <span class="mono">/var/lib/vz/template/cache/</span>, crée une CT <b>privilégiée</b> avec imbrication, puis lis <span class="mono">/root/nextvirt-admin.txt</span>.</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">${d.templates.map((t) => `<a class="btn sm primary" href="${esc(t.path)}" download>${esc(t.name)} (${fmtBytes(t.size)})</a>`).join('')}</div>
        <pre class="log" style="margin-top:10px">${esc(`wget --no-check-certificate -P /var/lib/vz/template/cache ${d.base}${d.templates[0].path}`)}</pre></div></div>`
          : ''
      }
      <div class="card"><h3>Installer NextVirt sur un autre serveur</h3><div class="pad">
        <div class="muted" style="margin-bottom:8px">En root sur une machine Debian 12/13 ou Ubuntu 22.04/24.04 (VM, serveur, ou CT privilégié avec imbrication) :</div>
        <pre class="log" id="dl-cmd">${esc(d.command)}</pre>
        <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn sm" data-act="copy-cmd">Copier la commande</button>
          <a class="btn sm" href="/install.sh" download="install.sh">install.sh</a>
          ${d.archive ? `<a class="btn sm primary" href="${esc(d.archive.path)}" download>Archive complète nextvirt.tar.gz (${fmtBytes(d.archive.size)})</a>` : ''}
        </div></div></div>
      <div class="card"><h3>Tous les fichiers (${d.files.length})</h3>
        <table class="grid"><thead><tr><th>Fichier</th><th>Taille</th><th></th></tr></thead><tbody>
        ${d.files.map((f) => `<tr><td class="mono">${esc(f.path)}</td><td>${fmtBytes(f.size)}</td><td style="text-align:right"><a class="btn sm" href="/files/${f.path.split('/').map(encodeURIComponent).join('/')}" download>Télécharger</a></td></tr>`).join('')}
        </tbody></table></div></div>`;
  };

  PANELS.node.summary = async (el, quiet) => {
    const [n, rrd] = await Promise.all([api('GET', '/api/node'), api('GET', '/api/node/rrd')]);
    S.node = n;
    const last = rrd.length ? rrd[rrd.length - 1] : { cpu: 0 };
    const pool = n.pool || {};
    const html = `
      <div class="cards">
        <div class="card"><h3>Statut du nœud</h3><table class="kv">
          <tr><td>Utilisation CPU</td><td>${fmtPct(last.cpu)} de ${n.cores} cœur(s)${barHtml(last.cpu, 100)}</td></tr>
          <tr><td>Charge moyenne</td><td>${n.loadavg.map((v) => v.toFixed(2)).join(' · ')}</td></tr>
          <tr><td>Mémoire</td><td>${fmtBytes(n.memUsed)} / ${fmtBytes(n.memTotal)}${barHtml(n.memUsed, n.memTotal)}</td></tr>
          <tr><td>Swap</td><td>${fmtBytes(n.swapUsed)} / ${fmtBytes(n.swapTotal)}</td></tr>
          <tr><td>Stockage « ${esc(pool.name)} » (${esc(pool.driver)})</td><td>${pool.total ? `${fmtBytes(pool.used)} / ${fmtBytes(pool.total)}${barHtml(pool.used, pool.total)}` : '—'}</td></tr>
          <tr><td>Disponibilité</td><td>${fmtDur(n.uptime)}</td></tr>
        </table></div>
        <div class="card"><h3>Informations</h3><table class="kv">
          <tr><td>Processeur</td><td>${esc(n.cpuModel)}</td></tr>
          <tr><td>Noyau</td><td>${esc(n.kernel)}</td></tr>
          <tr><td>Incus / LXC</td><td>${esc(n.incus.version || '?')} / ${esc(n.incus.lxc || '?')}</td></tr>
          <tr><td>Réseau des CT</td><td>${n.network ? `${esc(n.network.name)} — ${esc(n.network.ipv4 || 'pas d’IPv4')}` : '—'}</td></tr>
          <tr><td>Conteneurs</td><td>${n.counts.running} en marche · ${n.counts.stopped} arrêté(s)</td></tr>
          <tr><td>NextVirt</td><td>${esc(n.version)}</td></tr>
        </table></div>
      </div>
      <div class="cards">${metricCharts(rrd)}</div>`;
    el.innerHTML = html;
    drawCharts(el);
    if (!quiet) renderTree();
  };

  PANELS.node.cts = async (el) => {
    const rows = S.instances
      .map(
        (i) =>
          `<tr class="click" data-sel="ct:${esc(i.name)}"><td>${i.id || ''}</td><td>${esc(i.name)}</td><td><span class="badge ${esc(i.status)}">${esc(STATUS_FR[i.status] || i.status)}</span></td><td>${esc(i.os)}</td><td>${fmtPct(i.cpu)}</td><td>${fmtBytes(i.memUsed)} / ${fmtBytes(i.memory)}</td><td>${esc(i.ips.filter((a) => a.family === 'inet').map((a) => a.address).join(', '))}</td></tr>`,
      )
      .join('');
    el.innerHTML = `<div class="card"><h3>Conteneurs</h3><table class="grid"><thead><tr><th>ID</th><th>Nom</th><th>Statut</th><th>Système</th><th>CPU</th><th>Mémoire</th><th>IPv4</th></tr></thead><tbody>${rows || '<tr><td colspan="7" class="empty">Aucun conteneur, clique sur « Créer un CT ».</td></tr>'}</tbody></table></div>`;
  };

  PANELS.node.network = async (el) => {
    const { networks, parents } = await api('GET', '/api/networks');
    S.networks = networks;
    S.netParents = parents;
    const rows = networks
      .map((n) => {
        const kind = n.type === 'macvlan' ? `LAN (sur ${esc(n.parent)})` : `Pont${n.nat ? ' + NAT' : ''}`;
        const addr = n.type === 'macvlan' ? '<span class="muted">IP données par ta box (DHCP)</span>' : esc(n.ipv4 || '—');
        const del = n.isDefault ? '<span class="muted">par défaut</span>' : `<button class="btn sm danger" data-del-net="${esc(n.name)}" ${n.usedBy.length ? 'disabled title="Utilisé par des CT"' : ''}>Supprimer</button>`;
        return `<tr><td><b>${esc(n.name)}</b>${n.description ? `<div class="muted">${esc(n.description)}</div>` : ''}</td><td>${kind}</td><td>${addr}</td><td class="wrap">${n.usedBy.map(esc).join(', ') || '<span class="muted">aucun</span>'}</td><td style="text-align:right">${del}</td></tr>`;
      })
      .join('');
    el.innerHTML = `<div class="card"><h3>Réseaux des conteneurs<span class="right"><button class="btn sm" data-act="add-net">${icon('plus')}Créer un réseau</button></span></h3>
      <table class="grid"><thead><tr><th>Nom</th><th>Type</th><th>Adresses</th><th>CT connectés</th><th></th></tr></thead><tbody>${rows}</tbody></table>
      <div class="hint"><b>Pont</b> : réseau privé avec son propre sous-réseau (ex. 10.20.0.1/24) et DHCP ; avec NAT, les CT sortent sur Internet par l’hôte. Chaque pont donne des IP d’une plage différente.<br><b>LAN</b> : les CT sont branchés directement sur ton réseau et prennent une vraie IP de ta box (pas joignables depuis l’hôte lui-même).</div></div>`;
  };

  PANELS.node.templates = async (el) => {
    const imgs = await api('GET', '/api/images');
    const rows = imgs
      .map((i) => {
        const names = i.aliases.length ? i.aliases.map(esc).join(', ') : `<span class="muted">${esc(i.fingerprint.slice(0, 12))}</span>`;
        return `<tr><td>${names}</td><td>${esc([i.os, i.release].filter(Boolean).join(' ') || '—')}</td><td class="wrap">${esc(i.description)}</td><td>${fmtBytes(i.size)}</td><td>${fmtDate(i.created)}</td><td>${i.cached ? '<span class="muted">cache</span>' : 'importé'}</td><td style="text-align:right"><button class="btn sm danger" data-del-img="${esc(i.fingerprint)}">Supprimer</button></td></tr>`;
      })
      .join('');
    el.innerHTML = `<div class="stack">
      <div class="card"><h3>Importer un modèle</h3><form id="upl-form" class="form-row">
        <label>Archive (.tar.zst, .tar.gz, .tar.xz, .tar)<input type="file" name="file" accept=".zst,.gz,.tgz,.xz,.tar,.bz2" required></label>
        <label>Nom du modèle<input name="name" placeholder="debian12-web" pattern="[a-z0-9][a-z0-9._\\-]*" required></label>
        <label>Description<input name="description" maxlength="200"></label>
        <div><button class="btn primary" id="upl-btn">Importer</button></div>
      </form>
      <div class="pad" id="upl-progress" hidden><div class="bar"><i style="width:0%"></i></div><div class="muted" id="upl-text" style="margin-top:6px"></div></div>
      <div class="hint">Accepte les modèles de CT Proxmox (<span class="mono">debian-12-standard_12.7-1_amd64.tar.zst</span>), les sauvegardes <span class="mono">vzdump-lxc-….tar.zst</span> et tout rootfs Linux en tar. Le modèle apparaît ensuite dans « Créer un CT ».</div></div>
      <div class="card"><h3>Images présentes sur le nœud</h3><table class="grid"><thead><tr><th>Nom</th><th>Système</th><th>Description</th><th>Taille</th><th>Date</th><th>Origine</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="7" class="empty">Aucune image</td></tr>'}</tbody></table></div></div>`;
    const form = $('#upl-form', el);
    form.file.addEventListener('change', () => {
      if (form.name.value) return;
      const base = (form.file.files[0] || {}).name || '';
      form.name.value = base
        .toLowerCase()
        .replace(/\.(tar\.(zst|gz|xz|bz2)|tgz|tar)$/, '')
        .replace(/_amd64$|_arm64$/, '')
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^[^a-z0-9]+/, '')
        .slice(0, 60);
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      uploadTemplate(form);
    });
  };

  function uploadTemplate(form) {
    const file = form.file.files[0];
    if (!file) return;
    const btn = $('#upl-btn');
    const box = $('#upl-progress');
    const bar = $('#upl-progress .bar > i');
    const txt = $('#upl-text');
    btn.disabled = true;
    box.hidden = false;
    const qs = new URLSearchParams({ name: form.name.value.trim(), filename: file.name, description: form.description.value.trim() });
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/images/upload?${qs}`);
    xhr.setRequestHeader('X-PV', '1');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    const t0 = Date.now();
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const pct = (e.loaded / e.total) * 100;
      bar.style.width = `${pct.toFixed(1)}%`;
      const rate = e.loaded / Math.max(1, (Date.now() - t0) / 1000);
      txt.textContent = `Envoi : ${fmtBytes(e.loaded)} / ${fmtBytes(e.total)} (${pct.toFixed(0)} %, ${fmtRate(rate)})`;
    };
    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* ignore */
      }
      if (xhr.status !== 200 || !data || !data.task) {
        btn.disabled = false;
        txt.textContent = (data && data.error) || `Erreur ${xhr.status}`;
        toast(txt.textContent, 'err');
        return;
      }
      txt.textContent = 'Fichier envoyé, import dans Incus en cours (suivi dans Tâches)…';
      refreshTasks();
      waitTask(data.task.id).then(
        () => {
          toast('Modèle importé : disponible dans « Créer un CT »', 'ok');
          if (S.tab === 'templates') renderPanel();
        },
        (err) => {
          toast(err.message, 'err');
          btn.disabled = false;
          txt.textContent = err.message;
        },
      );
    };
    xhr.onerror = () => {
      btn.disabled = false;
      txt.textContent = 'Envoi interrompu (connexion perdue)';
      toast(txt.textContent, 'err');
    };
    xhr.send(file);
  }

  async function loadDetail() {
    S.detail = await api('GET', `/api/instances/${encodeURIComponent(ctName())}`);
    return S.detail;
  }

  PANELS.ct.summary = async (el) => {
    const name = ctName();
    const [d, rrd] = await Promise.all([loadDetail(), api('GET', `/api/instances/${encodeURIComponent(name)}/rrd`)]);
    const last = rrd.length ? rrd[rrd.length - 1] : { cpu: 0 };
    const ips = d.ips.map((a) => `${esc(a.address)} <span class="muted">(${esc(a.iface)})</span>`).join('<br>') || '—';
    const uptime = d.startedAt && d.status === 'running' ? fmtDur((Date.now() - new Date(d.startedAt)) / 1000) : '—';
    el.innerHTML = `
      <div class="cards">
        <div class="card"><h3>Statut</h3><table class="kv">
          <tr><td>Statut</td><td><span class="badge ${esc(d.status)}">${esc(STATUS_FR[d.status] || d.status)}</span></td></tr>
          <tr><td>ID / nom d’hôte</td><td>${d.id || '—'} / ${esc(d.name)}</td></tr>
          <tr><td>Système</td><td>${esc(d.os || '—')} <span class="muted">(${esc(d.architecture)})</span></td></tr>
          <tr><td>Disponibilité</td><td>${uptime}</td></tr>
          <tr><td>Utilisation CPU</td><td>${fmtPct(last.cpu)} de ${d.cores} cœur(s)${barHtml(last.cpu, 100)}</td></tr>
          <tr><td>Mémoire</td><td>${fmtBytes(d.memUsed)} / ${fmtBytes(d.memory)}${barHtml(d.memUsed, d.memory)}</td></tr>
          <tr><td>Disque racine</td><td>${d.diskUsed ? fmtBytes(d.diskUsed) : '—'}${d.disk ? ` / ${fmtBytes(d.disk)}${barHtml(d.diskUsed, d.disk)}` : ' <span class="muted">(sans limite)</span>'}</td></tr>
          <tr><td>Adresses IP</td><td>${ips}</td></tr>
          <tr><td>Processus</td><td>${d.processes > 0 ? d.processes : '—'}</td></tr>
        </table></div>
        <div class="card"><h3>Notes<span class="right"><button class="btn sm" data-goto="options">Modifier</button></span></h3><div class="notes">${d.description ? esc(d.description) : '<span class="muted">Aucune note.</span>'}</div></div>
      </div>
      <div class="cards">${metricCharts(rrd)}</div>`;
    drawCharts(el);
  };

  PANELS.ct.console = async (el) => {
    const name = ctName();
    const i = findCt(name);
    el.classList.add('flush');
    if (!i || i.status !== 'running') {
      el.innerHTML = `<div class="empty">Le conteneur doit être démarré pour ouvrir la console.<br><br><button class="btn primary" data-power="start">${icon('play')}Démarrer</button></div>`;
      return;
    }
    el.innerHTML = `<div class="console-bar"><span class="muted">Shell root dans ${esc(ctLabel(i))}</span><button class="btn sm" data-act="reconnect">Reconnecter</button></div><div class="term"></div>`;
    mountConsole($('.term', el), name);
  };

  function mountConsole(box, name) {
    if (S.console) S.console.dispose();
    const term = new window.Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: 14,
      scrollback: 5000,
      theme: { background: '#000000' },
    });
    const fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(box);
    try {
      fit.fit();
    } catch {
      /* ignore */
    }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/api/instances/${encodeURIComponent(name)}/console?cols=${term.cols}&rows=${term.rows}`);
    ws.binaryType = 'arraybuffer';
    const enc = new TextEncoder();
    ws.onopen = () => term.focus();
    ws.onmessage = (e) => {
      if (typeof e.data === 'string') {
        try {
          const j = JSON.parse(e.data);
          if (j.type === 'error') term.write(`\r\n\x1b[31m${j.message}\x1b[0m\r\n`);
        } catch {
          /* ignore */
        }
        return;
      }
      term.write(new Uint8Array(e.data));
    };
    ws.onclose = () => term.write('\r\n\x1b[33m[Session terminée — clique sur « Reconnecter »]\x1b[0m\r\n');
    term.onData((d) => {
      if (ws.readyState === 1) ws.send(enc.encode(d));
    });
    term.onResize(({ cols, rows }) => {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'resize', cols, rows }));
    });
    const ro = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        /* ignore */
      }
    });
    ro.observe(box);
    S.console = {
      dispose() {
        ro.disconnect();
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        term.dispose();
      },
    };
  }

  PANELS.ct.resources = async (el) => {
    const d = await loadDetail();
    el.innerHTML = `<div class="card"><h3>Ressources<span class="right"><button class="btn sm" data-act="edit-resources">Modifier</button></span></h3><table class="kv">
      <tr><td>Mémoire</td><td>${d.memoryLimited ? fmtBytes(d.memory) : `${fmtBytes(d.memory)} <span class="muted">(pas de limite)</span>`}</td></tr>
      <tr><td>Cœurs</td><td>${d.cores}${d.coresLimited ? '' : ' <span class="muted">(pas de limite)</span>'}</td></tr>
      <tr><td>Disque racine</td><td>${esc(d.pool.name)}:${esc(d.name)}, ${d.disk ? fmtBytes(d.disk) : 'taille non limitée'} <span class="muted">(pilote ${esc(d.pool.driver)})</span></td></tr>
      <tr><td>Profils Incus</td><td>${esc(d.profiles.join(', '))}</td></tr>
    </table><div class="hint">CPU et mémoire s’appliquent à chaud, sans redémarrage.${d.pool.supportsSize ? '' : ' Le stockage « dir » ne permet pas de limiter la taille du disque.'}</div></div>`;
  };

  PANELS.ct.network = async (el) => {
    const d = await loadDetail();
    const nic = d.devices.eth0 || {};
    const fwds = Object.entries(d.devices).filter(([k, v]) => v.type === 'proxy' && k.startsWith('fwd-'));
    const live = d.network
      .map((n) => `<tr><td>${esc(n.iface)}</td><td class="mono">${esc(n.hwaddr || '')}</td><td>${esc(n.hostName || '')}</td><td class="wrap">${n.addresses.map((a) => `${esc(a.address)}/${esc(a.netmask)}`).join('<br>') || '—'}</td><td>${fmtBytes(n.rx)} / ${fmtBytes(n.tx)}</td></tr>`)
      .join('');
    el.innerHTML = `<div class="stack">
      <div class="card"><h3>Carte réseau eth0<span class="right"><button class="btn sm" data-act="edit-network">Modifier</button></span></h3><table class="kv">
        <tr><td>Réseau</td><td>${esc(nic.network || nic.parent || '—')}</td></tr>
        <tr><td>IPv4</td><td>${nic['ipv4.address'] ? `${esc(nic['ipv4.address'])} (fixe)` : 'DHCP'}</td></tr>
      </table></div>
      <div class="card"><h3>Interfaces actives</h3><table class="grid"><thead><tr><th>Interface</th><th>MAC</th><th>Côté hôte</th><th>Adresses</th><th>Reçu / envoyé</th></tr></thead><tbody>${live || '<tr><td colspan="5" class="empty">Conteneur arrêté</td></tr>'}</tbody></table></div>
      <div class="card"><h3>Redirections de ports (hôte → CT)<span class="right"><button class="btn sm" data-act="add-forward">${icon('plus')}Ajouter</button></span></h3>
        <table class="grid"><thead><tr><th>Protocole</th><th>Port sur l’hôte</th><th>Port dans le CT</th><th></th></tr></thead><tbody>
        ${fwds.map(([k, v]) => `<tr><td>${esc(k.split('-')[1].toUpperCase())}</td><td>${esc(String(v.listen).split(':').pop())}</td><td>${esc(String(v.connect).split(':').pop())}</td><td style="text-align:right"><button class="btn sm danger" data-del-fwd="${esc(k)}">Supprimer</button></td></tr>`).join('') || '<tr><td colspan="4" class="empty">Aucune redirection</td></tr>'}
        </tbody></table><div class="hint">Expose un port du CT sur toutes les adresses de l’hôte (ex. 2222 → 22 pour le SSH).</div></div></div>`;
  };

  PANELS.ct.snapshots = async (el) => {
    const d = await loadDetail();
    el.innerHTML = `<div class="card"><h3>Snapshots<span class="right"><button class="btn sm" data-act="add-snap">${icon('plus')}Prendre un snapshot</button></span></h3>
      <table class="grid"><thead><tr><th>Nom</th><th>Date</th><th></th></tr></thead><tbody>
      ${
        [...d.snapshots]
          .reverse()
          .map((s) => `<tr><td>${esc(s.name)}</td><td>${fmtDate(s.created)}</td><td style="text-align:right"><button class="btn sm" data-restore="${esc(s.name)}">Restaurer</button> <button class="btn sm danger" data-del-snap="${esc(s.name)}">Supprimer</button></td></tr>`)
          .join('') || '<tr><td colspan="3" class="empty">Aucun snapshot</td></tr>'
      }
      </tbody></table><div class="hint">Restaurer remet le système de fichiers du CT à l’état du snapshot (les changements suivants sont perdus).</div></div>`;
  };

  PANELS.ct.options = async (el) => {
    const d = await loadDetail();
    el.innerHTML = `<div class="stack">
      <div class="card"><h3>Options</h3><form id="opt-form" style="display:grid;gap:12px;padding:12px">
        <label class="check"><input type="checkbox" name="autostart" ${d.autostart ? 'checked' : ''}>Démarrer au boot de l’hôte</label>
        <label class="check"><input type="checkbox" name="nesting" ${d.nesting ? 'checked' : ''}>Imbrication (Docker, conteneurs dans le CT) — effet au prochain démarrage</label>
        <label>Notes<textarea name="description" maxlength="2000">${esc(d.description)}</textarea></label>
        <div><button class="btn primary">Enregistrer</button></div></form></div>
      <div class="card"><h3>Mot de passe root</h3><form id="rootpw-form" class="form-row">
        <label>Nouveau mot de passe<input type="password" name="password" minlength="5" autocomplete="new-password" required></label>
        <div><button class="btn primary" ${d.status !== 'running' ? 'disabled title="Le conteneur doit être démarré"' : ''}>Changer</button></div></form></div></div>`;
    $('#opt-form', el).addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      await runTask(api('PUT', `/api/instances/${encodeURIComponent(d.name)}/options`, { autostart: f.autostart.checked, nesting: f.nesting.checked, description: f.description.value }), 'Options enregistrées').catch(() => {});
    });
    $('#rootpw-form', el).addEventListener('submit', async (e) => {
      e.preventDefault();
      const pw = e.target.password.value;
      e.target.reset();
      await runTask(api('POST', `/api/instances/${encodeURIComponent(d.name)}/password`, { password: pw }), 'Mot de passe root changé').catch(() => {});
    });
  };

  /* ---------------------------------------------------------------- */
  /* Assistant de création                                            */
  /* ---------------------------------------------------------------- */
  async function openCreateWizard() {
    let tpl;
    try {
      tpl = await api('GET', '/api/templates');
    } catch (e) {
      toast(e.message, 'err');
      return;
    }
    const used = new Set(S.instances.map((i) => i.id));
    let nextId = 100;
    while (used.has(nextId)) nextId += 1;
    const nets = tpl.networks && tpl.networks.length ? tpl.networks : [{ name: tpl.defaultNetwork || 'incusbr0', type: 'bridge', ipv4: subnetOf() }];
    const data = { id: nextId, hostname: '', password: '', password2: '', sshKey: '', template: tpl.templates[0].alias, disk: 8, cores: 1, memory: 512, network: tpl.defaultNetwork || nets[0].name, ipMode: 'dhcp', ipv4: '', installSsh: true, start: true, nesting: true, autostart: false, description: '' };
    const steps = ['Général', 'Modèle', 'Disque', 'CPU', 'Mémoire', 'Réseau', 'Confirmation'];
    let step = 0;
    const subnet = S.node && S.node.network ? S.node.network.ipv4 : null;
    const m = modal({ title: 'Créer un conteneur LXC', wide: true });
    m.body.style.padding = '0';

    const views = [
      () => `<div class="grid2"><label>ID du CT<input name="id" type="number" min="100" value="${data.id}"></label><label>Nom d’hôte<input name="hostname" value="${esc(data.hostname)}" placeholder="web-01" required></label></div>
        <div class="grid2"><label>Mot de passe root<input name="password" type="password" autocomplete="new-password" value="${esc(data.password)}"></label><label>Confirmer<input name="password2" type="password" autocomplete="new-password" value="${esc(data.password2)}"></label></div>
        <label>Clé SSH publique (facultatif)<textarea name="sshKey" placeholder="ssh-ed25519 AAAA… toi@pc">${esc(data.sshKey)}</textarea></label>
        <label>Notes<input name="description" value="${esc(data.description)}" maxlength="2000"></label>`,
      () => `<label>Modèle (image officielle images.linuxcontainers.org)<select name="template">${tpl.templates.map((t) => `<option value="${esc(t.alias)}" ${t.alias === data.template ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}</select></label>
        <div class="muted">Le premier conteneur d’une distribution télécharge l’image (≈ 100 Mo), les suivants sont instantanés.</div>`,
      () => `<label>Taille du disque (Gio)<input name="disk" type="number" min="1" value="${data.disk}" ${tpl.supportsDiskSize ? '' : 'disabled'}></label>
        <div class="muted">Stockage : pilote « ${esc(tpl.poolDriver)} ».${tpl.supportsDiskSize ? '' : ' Ce pilote n’applique pas de quota : la taille n’est pas limitée.'}</div>`,
      () => `<label>Cœurs<input name="cores" type="number" min="1" max="${S.node ? S.node.cores : 64}" value="${data.cores}"></label><div class="muted">L’hôte a ${S.node ? S.node.cores : '?'} cœur(s).</div>`,
      () => `<label>Mémoire (Mio)<input name="memory" type="number" min="64" step="64" value="${data.memory}"></label><div class="muted">Mémoire de l’hôte : ${S.node ? fmtBytes(S.node.memTotal) : '?'}</div>`,
      () => {
        const net = nets.find((n) => n.name === data.network) || {};
        const lan = net.type === 'macvlan';
        return `<label>Réseau<select name="network" data-wiz-net>${nets.map((n) => `<option value="${esc(n.name)}" ${n.name === data.network ? 'selected' : ''}>${esc(netLabel(n))}</option>`).join('')}</select></label>
        <label class="check"><input type="radio" name="ipMode" value="dhcp" ${data.ipMode === 'dhcp' || lan ? 'checked' : ''}>DHCP (adresse attribuée automatiquement${lan ? ' par ta box' : ''})</label>
        <label class="check"><input type="radio" name="ipMode" value="static" ${data.ipMode === 'static' && !lan ? 'checked' : ''} ${lan ? 'disabled' : ''}>IPv4 fixe${lan ? ' (non disponible sur le LAN)' : ''}</label>
        <label>Adresse IPv4${net.ipv4 ? ` (dans ${esc(net.ipv4)})` : ''}<input name="ipv4" value="${esc(data.ipv4)}" placeholder="${esc(net.ipv4 ? net.ipv4.replace(/\.\d+\/\d+$/, '.50') : '')}" ${lan ? 'disabled' : ''}></label>
        <label class="check"><input type="checkbox" name="installSsh" ${data.installSsh ? 'checked' : ''}>Installer et activer le serveur SSH</label>`;
      },
      () => `<table class="kv">
          <tr><td>ID / nom</td><td>${data.id} / ${esc(data.hostname)}</td></tr>
          <tr><td>Modèle</td><td>${esc((tpl.templates.find((t) => t.alias === data.template) || {}).label || data.template)}</td></tr>
          <tr><td>Ressources</td><td>${data.cores} cœur(s), ${data.memory} Mio, disque ${tpl.supportsDiskSize ? `${data.disk} Gio` : 'non limité'}</td></tr>
          <tr><td>Réseau</td><td>${esc(data.network)} — ${data.ipMode === 'static' ? esc(data.ipv4) : 'DHCP'}${data.installSsh ? ' + serveur SSH' : ''}</td></tr>
          <tr><td>Accès</td><td>${data.password ? 'mot de passe root' : 'pas de mot de passe'}${data.sshKey ? ' + clé SSH' : ''}</td></tr>
        </table>
        <label class="check"><input type="checkbox" name="nesting" ${data.nesting ? 'checked' : ''}>Imbrication (permet Docker dans le CT)</label>
        <label class="check"><input type="checkbox" name="autostart" ${data.autostart ? 'checked' : ''}>Démarrer au boot de l’hôte</label>
        <label class="check"><input type="checkbox" name="start" ${data.start ? 'checked' : ''}>Démarrer après la création</label>`,
    ];

    function collect() {
      const f = $('form', m.body);
      if (!f) return;
      for (const el of f.elements) {
        if (!el.name || el.disabled) continue;
        if (el.type === 'checkbox') data[el.name] = el.checked;
        else if (el.type === 'radio') {
          if (el.checked) data[el.name] = el.value;
        } else data[el.name] = el.type === 'number' ? Number(el.value) : el.value;
      }
      const net = nets.find((n) => n.name === data.network);
      if (net && net.type === 'macvlan') data.ipMode = 'dhcp';
    }

    function validate() {
      if (step === 0) {
        if (!/^[a-zA-Z](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(data.hostname)) return 'Nom d’hôte invalide (lettres, chiffres, tirets, commence par une lettre)';
        if (used.has(Number(data.id))) return `L’ID ${data.id} est déjà utilisé`;
        if (!(Number(data.id) >= 100)) return 'L’ID doit être ≥ 100';
        if (S.instances.some((i) => i.name === data.hostname)) return 'Ce nom existe déjà';
        if (data.password && data.password.length < 5) return 'Mot de passe : 5 caractères minimum';
        if (data.password !== data.password2) return 'Les mots de passe ne correspondent pas';
      }
      if (step === 5 && data.ipMode === 'static' && !/^\d{1,3}(\.\d{1,3}){3}$/.test(data.ipv4)) return 'Adresse IPv4 invalide';
      return '';
    }

    function draw() {
      m.body.innerHTML = `<div class="steps">${steps.map((s, i) => `<span class="${i === step ? 'on' : i < step ? 'done' : ''}">${s}</span>`).join('')}</div><form style="display:grid;gap:12px;padding:14px">${views[step]()}<div class="err-box"></div><button type="submit" hidden></button></form>`;
      $('form', m.body).addEventListener('submit', (ev) => {
        ev.preventDefault();
        const b = $('[data-next],[data-finish]', m.foot);
        if (b && !b.disabled) b.click();
      });
      m.foot.innerHTML = `<button class="btn left" data-c>Annuler</button><button class="btn" data-prev ${step === 0 ? 'disabled' : ''}>Retour</button>${step < steps.length - 1 ? '<button class="btn primary" data-next>Suivant</button>' : '<button class="btn primary" data-finish>Créer</button>'}`;
      $('[data-c]', m.foot).addEventListener('click', m.close);
      $('[data-prev]', m.foot).addEventListener('click', () => {
        collect();
        step -= 1;
        draw();
      });
      const next = $('[data-next]', m.foot);
      if (next) {
        next.addEventListener('click', () => {
          collect();
          const err = validate();
          if (err) {
            $('.err-box', m.body).textContent = err;
            return;
          }
          step += 1;
          draw();
        });
      }
      const fin = $('[data-finish]', m.foot);
      if (fin) fin.addEventListener('click', finish);
      const netSel = $('[data-wiz-net]', m.body);
      if (netSel) {
        netSel.addEventListener('change', () => {
          collect();
          draw();
        });
      }
      const firstInput = $('input:not([type=radio]):not([type=checkbox]), select', m.body);
      if (firstInput) firstInput.focus();
    }

    async function finish() {
      collect();
      const btn = $('[data-finish]', m.foot);
      btn.disabled = true;
      try {
        const r = await api('POST', '/api/instances', {
          id: data.id,
          hostname: data.hostname,
          password: data.password,
          sshKey: data.sshKey,
          template: data.template,
          disk: data.disk,
          cores: data.cores,
          memory: data.memory,
          ipv4: data.ipMode === 'static' ? data.ipv4 : '',
          network: data.network,
          installSsh: data.installSsh,
          start: data.start,
          nesting: data.nesting,
          autostart: data.autostart,
          description: data.description,
        });
        m.close();
        toast(`Création du CT ${r.id} lancée (suivi dans le panneau Tâches)`);
        const name = data.hostname;
        const from = S.sel;
        refreshAll();
        showTaskLog(r.task.id);
        waitTask(r.task.id)
          .then(() => {
            toast(`CT ${r.id} (${name}) prêt`, 'ok');
            return refreshAll().then(() => {
              if (S.sel === from && !$('.modal-wrap')) select(`ct:${name}`);
            });
          })
          .catch((e) => {
            toast(e.message, 'err');
            refreshAll();
          });
      } catch (e) {
        $('.err-box', m.body).textContent = e.message;
        btn.disabled = false;
      }
    }
    draw();
  }

  /* ---------------------------------------------------------------- */
  /* Actions                                                          */
  /* ---------------------------------------------------------------- */
  async function copyFrom(sel) {
    const el = $(sel);
    try {
      await navigator.clipboard.writeText(el.textContent);
      toast('Commande copiée', 'ok');
    } catch {
      const r = document.createRange();
      r.selectNodeContents(el);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
      toast('Sélectionnée : Ctrl+C pour copier');
    }
  }

  const ACTIONS = {
    create: openCreateWizard,
    async logout() {
      await api('POST', '/api/logout').catch(() => {});
      showLogin();
    },
    theme() {
      const cur = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = cur;
      try {
        localStorage.setItem('pv-theme', cur);
      } catch {
        /* ignore */
      }
      if (S.tab === 'summary') renderPanel(true);
    },
    'toggle-tasks'() {
      const p = $('#tasks-panel');
      p.classList.toggle('collapsed');
      $('#tasks-toggle').textContent = p.classList.contains('collapsed') ? 'Afficher' : 'Réduire';
    },
    'copy-ct'() {
      return copyFrom('#dl-ct');
    },
    'copy-cmd'() {
      return copyFrom('#dl-cmd');
    },
    reconnect() {
      renderPanel();
    },
    async 'delete-ct'() {
      const i = findCt(ctName());
      if (!i) return;
      const ok = await confirmBox({
        title: `Supprimer le CT ${ctLabel(i)}`,
        message: 'Le conteneur, son disque et tous ses snapshots seront <b>définitivement supprimés</b>.',
        confirm: 'Supprimer',
        danger: true,
        typeToConfirm: i.name,
      });
      if (!ok) return;
      await runTask(api('DELETE', `/api/instances/${encodeURIComponent(i.name)}`), `CT ${ctLabel(i)} supprimé`).catch(() => {});
      select('node');
    },
    'edit-resources'() {
      const d = S.detail;
      formModal({
        title: 'Ressources',
        fields: `<label>Cœurs<input name="cores" type="number" min="1" value="${d.cores}"></label>
          <label>Mémoire (Mio)<input name="memory" type="number" min="64" step="64" value="${Math.round(d.memory / 1048576)}"></label>
          <label>Disque (Gio)${d.pool.supportsSize ? '' : ' — non applicable (stockage dir)'}<input name="disk" type="number" min="1" value="${d.disk ? Math.round(d.disk / 1073741824) : ''}" ${d.pool.supportsSize ? '' : 'disabled'}></label>`,
        onSubmit: async (v) => {
          await runTask(api('PUT', `/api/instances/${encodeURIComponent(d.name)}/resources`, { cores: Number(v.cores), memory: Number(v.memory), disk: v.disk ? Number(v.disk) : null }), 'Ressources modifiées');
          renderPanel();
        },
      });
    },
    async 'edit-network'() {
      const d = S.detail;
      const eth = d.devices.eth0 || {};
      const cur = eth['ipv4.address'] || '';
      let nets;
      try {
        nets = (await api('GET', '/api/networks')).networks;
      } catch (e) {
        toast(e.message, 'err');
        return;
      }
      const m = formModal({
        title: 'Carte réseau eth0',
        fields: `<label>Réseau<select name="network">${nets.map((n) => `<option value="${esc(n.name)}" ${n.name === eth.network ? 'selected' : ''}>${esc(netLabel(n))}</option>`).join('')}</select></label>
          <label>IPv4 fixe (vide = DHCP)<input name="ipv4" value="${esc(cur)}" placeholder="DHCP"></label>
          <div class="muted" data-net-hint></div>
          <label class="check"><input type="checkbox" name="restart" ${d.status === 'running' ? 'checked' : 'disabled'}>Redémarrer le CT pour appliquer tout de suite</label>`,
        onSubmit: async (v, form) => {
          await runTask(api('PUT', `/api/instances/${encodeURIComponent(d.name)}/network`, { network: v.network, ipv4: (v.ipv4 || '').trim(), restart: form.restart.checked }), 'Réseau modifié');
          renderPanel();
        },
      });
      const form = $('form', m.el);
      const sync = () => {
        const n = nets.find((x) => x.name === form.network.value) || {};
        const lan = n.type === 'macvlan';
        form.ipv4.disabled = lan;
        if (lan) form.ipv4.value = '';
        $('[data-net-hint]', m.el).textContent = lan ? 'Réseau LAN : c’est le DHCP de ta box qui donne l’adresse.' : `Sous-réseau ${n.ipv4 || '?'} — l’IP fixe est réservée dans le DHCP du pont.`;
      };
      form.network.addEventListener('change', sync);
      sync();
    },
    'add-net'() {
      const parents = S.netParents || [];
      const m = formModal({
        title: 'Créer un réseau',
        submit: 'Créer',
        fields: `<label>Type<select name="type"><option value="bridge">Pont privé (sous-réseau dédié + DHCP)</option><option value="macvlan" ${parents.length ? '' : 'disabled'}>LAN (IP données par ta box)</option></select></label>
          <label>Nom (2 à 15 caractères)<input name="name" placeholder="vmbr1" required></label>
          <label data-br>Adresse du pont avec masque, ou « auto »<input name="ipv4" value="auto" placeholder="10.20.0.1/24"></label>
          <label class="check" data-br><input type="checkbox" name="nat" checked>NAT (les CT sortent sur Internet par l’hôte)</label>
          <label data-lan hidden>Interface de l’hôte<select name="parent">${parents.map((p) => `<option>${esc(p)}</option>`).join('')}</select></label>
          <label>Description<input name="description" maxlength="200"></label>`,
        onSubmit: async (v, form) => {
          await runTask(
            api('POST', '/api/networks', { name: v.name.trim(), type: v.type, ipv4: (v.ipv4 || 'auto').trim(), nat: form.nat.checked, parent: v.parent, description: v.description }),
            'Réseau créé',
          );
          renderPanel();
        },
      });
      const form = $('form', m.el);
      form.type.addEventListener('change', () => {
        const lan = form.type.value === 'macvlan';
        $$('[data-br]', m.el).forEach((x) => (x.hidden = lan));
        $$('[data-lan]', m.el).forEach((x) => (x.hidden = !lan));
      });
    },
    'add-forward'() {
      const d = S.detail;
      formModal({
        title: 'Nouvelle redirection de port',
        fields: `<label>Protocole<select name="proto"><option value="tcp">TCP</option><option value="udp">UDP</option></select></label>
          <div class="grid2"><label>Port sur l’hôte<input name="hostPort" type="number" min="1" max="65535" required></label><label>Port dans le CT<input name="ctPort" type="number" min="1" max="65535" required></label></div>`,
        submit: 'Ajouter',
        onSubmit: async (v) => {
          await runTask(api('POST', `/api/instances/${encodeURIComponent(d.name)}/forwards`, { proto: v.proto, hostPort: Number(v.hostPort), ctPort: Number(v.ctPort) }), 'Redirection ajoutée');
          renderPanel();
        },
      });
    },
    'add-snap'() {
      const d = S.detail;
      const def = `snap-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`;
      formModal({
        title: 'Prendre un snapshot',
        fields: `<label>Nom<input name="name" value="${def}" required></label>`,
        submit: 'Prendre le snapshot',
        onSubmit: async (v) => {
          await runTask(api('POST', `/api/instances/${encodeURIComponent(d.name)}/snapshots`, { name: v.name.trim() }), 'Snapshot créé');
          renderPanel();
        },
      });
    },
    'add-user'() {
      formModal({
        title: 'Ajouter un utilisateur',
        fields: '<label>Nom d’utilisateur<input name="username" required></label><label>Mot de passe (8 caractères min.)<input name="password" type="password" autocomplete="new-password" required></label>',
        submit: 'Ajouter',
        onSubmit: async (v) => {
          await api('POST', '/api/users', v);
          toast('Utilisateur ajouté', 'ok');
          renderPanel();
        },
      });
    },
  };

  async function onPower(action) {
    const i = findCt(ctName());
    if (!i) return;
    if (action === 'stop') {
      const ok = await confirmBox({ title: 'Arrêt forcé', message: `Couper ${esc(ctLabel(i))} sans arrêt propre (équivalent d’une coupure de courant) ?`, confirm: 'Arrêter', danger: true });
      if (!ok) return;
    }
    if (S.console && (action === 'stop' || action === 'shutdown')) {
      S.console.dispose();
      S.console = null;
    }
    await runTask(api('POST', `/api/instances/${encodeURIComponent(i.name)}/power`, { action })).catch(() => {});
    if (S.tab === 'console') renderPanel();
  }

  document.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-act],[data-sel],[data-tab],[data-power],[data-goto],[data-task],[data-del-user],[data-del-fwd],[data-del-snap],[data-restore],[data-del-net],[data-del-img]');
    if (!t || t.disabled) return;
    const ds = t.dataset;
    if (ds.act && ACTIONS[ds.act]) return ACTIONS[ds.act]();
    if (ds.sel) return select(ds.sel);
    if (ds.tab) {
      if (S.console) {
        S.console.dispose();
        S.console = null;
      }
      S.tab = ds.tab;
      setHash();
      $$('.subnav a').forEach((a) => a.classList.toggle('on', a.dataset.tab === S.tab));
      $('#panel').classList.remove('flush');
      return renderPanel();
    }
    if (ds.goto) return select(S.sel, ds.goto);
    if (ds.power) return onPower(ds.power);
    if (ds.task) return showTaskLog(ds.task);
    const name = ctName();
    if (ds.delUser) {
      if (await confirmBox({ title: 'Supprimer l’utilisateur', message: `Supprimer le compte <b>${esc(ds.delUser)}</b> ?`, confirm: 'Supprimer', danger: true })) {
        api('DELETE', `/api/users/${encodeURIComponent(ds.delUser)}`).then(() => renderPanel(), (err) => toast(err.message, 'err'));
      }
      return;
    }
    if (ds.delNet) {
      if (!(await confirmBox({ title: 'Supprimer le réseau', message: `Supprimer le réseau <b>${esc(ds.delNet)}</b> ?`, confirm: 'Supprimer', danger: true }))) return;
      await runTask(api('DELETE', `/api/networks/${encodeURIComponent(ds.delNet)}`), 'Réseau supprimé').catch(() => {});
      return renderPanel();
    }
    if (ds.delImg) {
      if (!(await confirmBox({ title: 'Supprimer le modèle', message: 'Supprimer cette image ? Les CT déjà créés avec ne sont pas touchés.', confirm: 'Supprimer', danger: true }))) return;
      await runTask(api('DELETE', `/api/images/${encodeURIComponent(ds.delImg)}`), 'Modèle supprimé').catch(() => {});
      return renderPanel();
    }
    if (ds.delFwd) {
      await runTask(api('DELETE', `/api/instances/${encodeURIComponent(name)}/forwards/${encodeURIComponent(ds.delFwd)}`), 'Redirection supprimée').catch(() => {});
      return renderPanel();
    }
    if (ds.delSnap) {
      if (!(await confirmBox({ title: 'Supprimer le snapshot', message: `Supprimer <b>${esc(ds.delSnap)}</b> ?`, confirm: 'Supprimer', danger: true }))) return;
      await runTask(api('DELETE', `/api/instances/${encodeURIComponent(name)}/snapshots/${encodeURIComponent(ds.delSnap)}`), 'Snapshot supprimé').catch(() => {});
      return renderPanel();
    }
    if (ds.restore) {
      if (!(await confirmBox({ title: 'Restaurer le snapshot', message: `Remettre le CT à l’état de <b>${esc(ds.restore)}</b> ? Les modifications faites depuis seront perdues.`, confirm: 'Restaurer', danger: true }))) return;
      await runTask(api('POST', `/api/instances/${encodeURIComponent(name)}/snapshots/${encodeURIComponent(ds.restore)}/restore`), 'Snapshot restauré').catch(() => {});
      return renderPanel();
    }
  });

  $('#search').addEventListener('input', (e) => {
    S.filter = e.target.value;
    renderTree();
  });

  /* ---------------------------------------------------------------- */
  /* Rafraîchissement                                                 */
  /* ---------------------------------------------------------------- */
  async function refreshTasks() {
    try {
      S.tasks = await api('GET', '/api/tasks');
      renderTasks();
    } catch {
      /* ignore */
    }
  }

  async function refreshAll() {
    try {
      const [inst, tasks] = await Promise.all([api('GET', '/api/instances'), api('GET', '/api/tasks')]);
      S.instances = inst;
      S.tasks = tasks;
      renderTree();
      renderTasks();
      renderToolbarOnly();
    } catch {
      /* ignore */
    }
  }

  async function tick() {
    if (document.hidden || $('#app').hidden) return;
    await refreshAll();
    if (S.sel.startsWith('ct:') && !findCt(ctName())) return select('node');
    if (S.tab === 'summary' && !$('.modal-wrap')) renderPanel(true);
  }

  window.addEventListener('resize', () => drawCharts($('#panel') || document));

  /* ---------------------------------------------------------------- */
  /* Démarrage                                                        */
  /* ---------------------------------------------------------------- */
  function showLogin() {
    clearInterval(S.poll);
    if (S.console) {
      S.console.dispose();
      S.console = null;
    }
    $('#app').hidden = true;
    $('#login').hidden = false;
    $('#login-form input[name=username]').focus();
  }

  async function startApp(me) {
    S.me = me.user;
    $('#who').textContent = me.user;
    $('#ver').textContent = `v${me.version}`;
    $('#login').hidden = true;
    $('#app').hidden = false;
    try {
      S.node = await api('GET', '/api/node');
    } catch (e) {
      toast(e.message, 'err');
    }
    await refreshAll();
    readHash();
    select(S.sel, S.tab);
    clearInterval(S.poll);
    S.poll = setInterval(tick, 5000);
  }

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    $('#login-err').textContent = '';
    try {
      await api('POST', '/api/login', { username: f.username.value, password: f.password.value });
      f.password.value = '';
      startApp(await api('GET', '/api/me'));
    } catch (err) {
      $('#login-err').textContent = err.message;
    }
  });

  try {
    const th = localStorage.getItem('pv-theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    document.documentElement.dataset.theme = th;
  } catch {
    /* ignore */
  }

  api('GET', '/api/me').then(startApp, () => showLogin());
})();

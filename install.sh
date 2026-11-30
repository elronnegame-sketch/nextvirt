#!/usr/bin/env bash
# =====================================================================
#  NextVirt — installeur
#  Panel web façon Proxmox qui pilote de vrais conteneurs LXC (Incus).
#
#  Utilisation :
#    bash install.sh               menu interactif
#    bash install.sh install       installation sans menu
#    bash install.sh update | passwd | uninstall | status
#
#  Variables optionnelles :
#    NEXTVIRT_SOURCE   URL d'une archive .tar.gz des sources (si le script
#                      est lancé seul, par ex. via curl | bash). Rempli
#                      automatiquement quand install.sh est téléchargé
#                      depuis un panel NextVirt (/install.sh).
#    PV_PORT           port du panel (défaut 8006)
#    PV_STORAGE        pilote de stockage Incus : dir (défaut) ou btrfs
# =====================================================================
set -Eeuo pipefail

NEXTVIRT_SOURCE="${NEXTVIRT_SOURCE:-https://github.com/elronnegame-sketch/nextvirt/archive/refs/heads/main.tar.gz}" # __NEXTVIRT_SOURCE__
NEXTVIRT_INSECURE="${NEXTVIRT_INSECURE:-0}" # __NEXTVIRT_INSECURE__

APP_DIR=/opt/nextvirt
CONF_DIR=/etc/nextvirt
SERVICE=nextvirt
SVC_USER=nextvirt
PV_PORT="${PV_PORT:-8006}"
PV_STORAGE="${PV_STORAGE:-dir}"
LOG=/var/log/nextvirt-install.log
DATA_DIR=/var/lib/nextvirt

if [ -t 1 ]; then
  B=$'\e[1m'; D=$'\e[2m'; R=$'\e[31m'; G=$'\e[32m'; Y=$'\e[33m'; C=$'\e[36m'; N=$'\e[0m'
else
  B=; D=; R=; G=; Y=; C=; N=
fi

info() { printf '%s\n' "${C}::${N} $*"; }
ok()   { printf '%s\n' "${G}✔${N} $*"; }
warn() { printf '%s\n' "${Y}!${N} $*"; }
die()  { printf '%s\n' "${R}✘ $*${N}" >&2; exit 1; }
run()  { "$@" >>"$LOG" 2>&1 || die "Échec : $* (voir $LOG)"; }

trap 'die "Erreur inattendue ligne $LINENO (voir $LOG)"' ERR

banner() {
  printf '%s\n' "${B}${C}"
  cat <<'EOF'
   _   _           _ __     ___      _
  | \ | | _____  _| |\ \   / (_)_ __| |_
  |  \| |/ _ \ \/ / __\ \ / /| | '__| __|
  | |\  |  __/>  <| |_ \ V / | | |  | |_
  |_| \_|\___/_/\_\\__| \_/  |_|_|   \__|
EOF
  printf '%s\n' "${N}${D}  Panel de virtualisation LXC façon Proxmox — propulsé par Incus${N}"
  printf '%s\n' "  ${B}Powered by PrivaHost${N} ${D}— https://privahost.fr${N}"
  echo
}

# Sous « curl | bash », BASH_SOURCE est vide : ne pas prendre le dossier courant pour les sources.
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
else
  SCRIPT_DIR=/nonexistent
fi

need_root() { [ "$(id -u)" -eq 0 ] || die "Lance ce script en root."; }

detect_os() {
  [ -r /etc/os-release ] || die "Système inconnu (pas de /etc/os-release)."
  # shellcheck disable=SC1091
  . /etc/os-release
  OS_ID="$ID"; OS_VER="${VERSION_ID:-}"; OS_CODE="${VERSION_CODENAME:-}"
  case "$OS_ID:$OS_VER" in
    debian:12|debian:13|ubuntu:22.04|ubuntu:24.04) ;;
    *) die "Système non supporté : ${PRETTY_NAME:-$OS_ID $OS_VER} (Debian 12/13 ou Ubuntu 22.04/24.04)";;
  esac
  ok "Système : ${PRETTY_NAME}"
}

check_container() {
  local virt
  virt="$(systemd-detect-virt -c 2>/dev/null || true)"
  if [ -z "$virt" ] || [ "$virt" = none ]; then
    ok "Machine physique / VM : pas de contrainte d'imbrication"
    return
  fi
  info "Exécution dans un conteneur ($virt) : vérification de l'imbrication…"
  local problems=0
  if ! grep -q '^ *0 *0 *4294967295' /proc/self/uid_map 2>/dev/null; then
    warn "Conteneur NON privilégié : Incus y fonctionne mal (plage d'UID trop petite)."
    problems=1
  fi
  if ! grep -q ' cgroup2 ' /proc/mounts; then
    warn "cgroup2 non monté dans le conteneur."
    problems=1
  fi
  if [ "$problems" = 1 ]; then
    cat <<EOF
${Y}Sur l'hôte Proxmox, configure le CT ainsi puis redémarre-le :${N}
    pct set <ID> --features nesting=1,keyctl=1
  et dans /etc/pve/lxc/<ID>.conf (CT privilégié, unprivileged: 0) :
    lxc.apparmor.profile: unconfined
    lxc.cgroup2.devices.allow: a
    lxc.cap.drop:
    lxc.mount.auto: proc:rw sys:rw cgroup:rw
EOF
    if [ "${PV_FORCE:-0}" != 1 ]; then
      if [ -t 0 ]; then
        read -r -p "Continuer quand même ? [o/N] " a || a=
        [[ "$a" =~ ^[oOyY]$ ]] || exit 1
      else
        die "Prérequis non remplis (PV_FORCE=1 pour forcer)."
      fi
    fi
  else
    ok "Conteneur privilégié avec cgroup2 : OK"
  fi
}

install_packages() {
  info "Mise à jour des paquets…"
  export DEBIAN_FRONTEND=noninteractive
  run apt-get update -q
  run apt-get install -y -q ca-certificates curl gnupg openssl tar zstd xz-utils bzip2

  if ! apt-cache show incus >/dev/null 2>&1; then
    info "Incus absent des dépôts : ajout du dépôt Zabbly (officiel du mainteneur d'Incus)"
    install -d -m 0755 /etc/apt/keyrings
    run curl -fsSL https://pkgs.zabbly.com/key.asc -o /etc/apt/keyrings/zabbly.asc
    cat >/etc/apt/sources.list.d/zabbly-incus-stable.sources <<EOF
Enabled: yes
Types: deb
URIs: https://pkgs.zabbly.com/incus/stable
Suites: ${OS_CODE}
Components: main
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/zabbly.asc
EOF
    run apt-get update -q
  fi
  info "Installation d'Incus…"
  run apt-get install -y -q incus
  ok "Incus $(incus version 2>/dev/null | awk '/Server/{print $3}' || true) installé"

  local major=0
  if apt-cache show nodejs >/dev/null 2>&1; then
    major="$(apt-cache policy nodejs | awk '/Candidate/{print $2}' | sed -E 's/^[0-9]+://; s/\..*//')"
  fi
  [[ "$major" =~ ^[0-9]+$ ]] || major=0
  if [ -f /etc/apt/sources.list.d/nodesource.list ]; then
    # NodeSource fournit npm dans son paquet nodejs (conflit avec le paquet npm de la distribution)
    run apt-get install -y -q nodejs
  elif [ "$major" -lt 18 ]; then
    info "Node.js des dépôts trop ancien : ajout du dépôt NodeSource 22.x"
    install -d -m 0755 /etc/apt/keyrings
    curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
    echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" >/etc/apt/sources.list.d/nodesource.list
    run apt-get update -q
    run apt-get install -y -q nodejs
  else
    run apt-get install -y -q nodejs npm
  fi
  ok "Node.js $(node -v)"
}

init_incus() {
  systemctl enable --now incus.socket >>"$LOG" 2>&1 || true
  systemctl start incus >>"$LOG" 2>&1 || true
  if incus storage show default >/dev/null 2>&1; then
    ok "Incus déjà initialisé (pool « default » présent)"
    return
  fi
  local virt; virt="$(systemd-detect-virt -c 2>/dev/null || true)"
  if [ "$PV_STORAGE" = btrfs ] && [ -n "$virt" ] && [ "$virt" != none ]; then
    warn "btrfs (fichier loop) impossible dans un conteneur : stockage « dir » utilisé"
    PV_STORAGE=dir
  fi
  if [ "$PV_STORAGE" = btrfs ]; then run apt-get install -y -q btrfs-progs; fi
  info "Initialisation d'Incus (stockage ${PV_STORAGE}, pont incusbr0 en NAT)…"
  local pool_cfg=""
  [ "$PV_STORAGE" = btrfs ] && pool_cfg=$'  config:\n    size: 30GiB'
  incus admin init --preseed >>"$LOG" 2>&1 <<EOF || die "Échec de l'initialisation d'Incus (voir $LOG)"
config: {}
networks:
- name: incusbr0
  type: bridge
  config:
    ipv4.address: auto
    ipv4.nat: "true"
    ipv6.address: none
storage_pools:
- name: default
  driver: ${PV_STORAGE}
${pool_cfg}
profiles:
- name: default
  devices:
    root:
      path: /
      pool: default
      type: disk
    eth0:
      name: eth0
      network: incusbr0
      type: nic
EOF
  ok "Incus initialisé"
}

fetch_sources() {
  local dest="$1"
  if [ -f "$SCRIPT_DIR/server/server.js" ] && [ -d "$SCRIPT_DIR/public" ]; then
    info "Copie des sources depuis $SCRIPT_DIR"
    mkdir -p "$dest"
    cp -a "$SCRIPT_DIR/server" "$SCRIPT_DIR/public" "$dest/"
    cp -a "$SCRIPT_DIR/install.sh" "$dest/"
    [ -f "$SCRIPT_DIR/ct.sh" ] && cp -a "$SCRIPT_DIR/ct.sh" "$dest/" || true
    [ -f "$SCRIPT_DIR/README.md" ] && cp -a "$SCRIPT_DIR/README.md" "$dest/" || true
  elif [ -n "${NEXTVIRT_SOURCE:-}" ]; then
    info "Téléchargement des sources : $NEXTVIRT_SOURCE"
    local tmp; tmp="$(mktemp -d)"
    local kflag=""
    [ "$NEXTVIRT_INSECURE" = 1 ] && kflag="-k"
    run curl -fsSL $kflag "$NEXTVIRT_SOURCE" -o "$tmp/src.tgz"
    mkdir -p "$tmp/x" && run tar -xzf "$tmp/src.tgz" -C "$tmp/x"
    local found root
    found="$(find "$tmp/x" -path '*/server/server.js' -print -quit || true)"
    [ -n "$found" ] || die "Archive invalide : server/server.js introuvable"
    root="$(dirname "$found")/.."
    [ -f "$root/server/server.js" ] || die "Archive invalide : server/server.js introuvable"
    mkdir -p "$dest"
    cp -a "$root/server" "$root/public" "$root/install.sh" "$dest/"
    [ -f "$root/ct.sh" ] && cp -a "$root/ct.sh" "$dest/" || true
    [ -f "$root/README.md" ] && cp -a "$root/README.md" "$dest/" || true
    rm -rf "$tmp"
  else
    die "Sources introuvables : lance install.sh depuis le dossier nextvirt, ou définis NEXTVIRT_SOURCE."
  fi
}

deploy_app() {
  info "Déploiement de l'application dans $APP_DIR…"
  local stage="$APP_DIR.new"
  rm -rf "$stage"
  fetch_sources "$stage"
  rm -rf "$stage/server/node_modules"
  if [ -d "$APP_DIR/server/node_modules" ]; then cp -a "$APP_DIR/server/node_modules" "$stage/server/"; fi
  info "Installation des dépendances npm (ws, xterm.js)…"
  (cd "$stage/server" && npm install --omit=dev --no-audit --no-fund --loglevel=error >>"$LOG" 2>&1) || die "npm install a échoué (voir $LOG)"
  rm -rf "$APP_DIR.old"
  [ -d "$APP_DIR" ] && mv "$APP_DIR" "$APP_DIR.old"
  mv "$stage" "$APP_DIR"
  rm -rf "$APP_DIR.old"
  build_dist
  chown -R root:root "$APP_DIR"
  chmod -R go-w "$APP_DIR"
  ok "Application déployée"
}

# Archive téléchargeable depuis le panel (/nextvirt.tar.gz) pour installer d'autres serveurs.
build_dist() {
  local tmp; tmp="$(mktemp -d)"
  mkdir -p "$tmp/nextvirt" "$APP_DIR/dist"
  cp -a "$APP_DIR/public" "$APP_DIR/install.sh" "$tmp/nextvirt/"
  [ -f "$APP_DIR/README.md" ] && cp -a "$APP_DIR/README.md" "$tmp/nextvirt/" || true
  [ -f "$APP_DIR/ct.sh" ] && cp -a "$APP_DIR/ct.sh" "$tmp/nextvirt/" || true
  mkdir -p "$tmp/nextvirt/server"
  (cd "$APP_DIR/server" && tar --exclude=node_modules -cf - .) | (cd "$tmp/nextvirt/server" && tar -xf -)
  tar -czf "$APP_DIR/dist/nextvirt.tar.gz" -C "$tmp" nextvirt
  rm -rf "$tmp"
}

setup_user() {
  if ! id "$SVC_USER" >/dev/null 2>&1; then
    run useradd --system --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$SVC_USER"
  fi
  getent group incus-admin >/dev/null || die "Groupe incus-admin absent : Incus est-il bien installé ?"
  run usermod -aG incus-admin "$SVC_USER"
  ok "Utilisateur système $SVC_USER (groupe incus-admin)"
}

setup_tls() {
  install -d -m 0750 -o "$SVC_USER" -g "$SVC_USER" "$CONF_DIR"
  install -d -m 0750 -o "$SVC_USER" -g "$SVC_USER" "$CONF_DIR/tls"
  if [ -s "$CONF_DIR/tls/cert.pem" ]; then ok "Certificat TLS existant conservé"; return; fi
  local ips san
  ips="$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9.]+$' || true)"
  san="DNS:$(hostname),DNS:localhost,IP:127.0.0.1"
  for ip in $ips; do san="$san,IP:$ip"; done
  run openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -keyout "$CONF_DIR/tls/key.pem" -out "$CONF_DIR/tls/cert.pem" \
    -subj "/CN=$(hostname)/O=NextVirt" -addext "subjectAltName=$san"
  chown "$SVC_USER:$SVC_USER" "$CONF_DIR/tls/"*.pem
  chmod 0600 "$CONF_DIR/tls/key.pem"
  ok "Certificat TLS auto-signé généré (10 ans)"
}

setup_config() {
  ADMIN_PW=""
  if [ -f "$CONF_DIR/config.json" ]; then
    ok "Configuration existante conservée ($CONF_DIR/config.json)"
    return
  fi
  ADMIN_PW="$(cd "$APP_DIR/server" && runuser -u "$SVC_USER" -- env PV_PORT="$PV_PORT" node cli.js init | sed -n 's/^ADMIN_PASSWORD=//p')"
  [ -n "$ADMIN_PW" ] || die "Création de la configuration impossible"
  ok "Compte admin créé"
}

setup_dirs() {
  install -d -m 0750 -o "$SVC_USER" -g "$SVC_USER" "$DATA_DIR"
  install -d -m 0700 -o "$SVC_USER" -g "$SVC_USER" "$DATA_DIR/uploads"
  install -d -m 0755 -o "$SVC_USER" -g "$SVC_USER" "$DATA_DIR/templates"
}

write_unit() {
  setup_dirs
  cat >/etc/systemd/system/$SERVICE.service <<EOF
[Unit]
Description=NextVirt - panel de virtualisation LXC (Incus)
After=network-online.target incus.service
Wants=network-online.target incus.service

[Service]
User=$SVC_USER
Group=$SVC_USER
SupplementaryGroups=incus-admin
WorkingDirectory=$APP_DIR/server
ExecStart=$(command -v node) server.js
Restart=on-failure
RestartSec=3
Environment=NODE_ENV=production
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=$CONF_DIR $DATA_DIR
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes

[Install]
WantedBy=multi-user.target
EOF
}

setup_service() {
  write_unit
  run systemctl daemon-reload
  run systemctl enable "$SERVICE"
  systemctl restart "$SERVICE"
  for _ in $(seq 1 20); do
    if curl -fsk -o /dev/null "https://127.0.0.1:$PV_PORT/" 2>/dev/null; then ok "Service $SERVICE démarré"; return; fi
    sleep 1
  done
  journalctl -u "$SERVICE" -n 30 --no-pager || true
  die "Le panel ne répond pas sur le port $PV_PORT"
}

print_summary() {
  local ip
  ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") {print $(i + 1); exit}}' || true)"
  [ -n "$ip" ] || ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  echo
  printf '%s\n' "${G}${B}NextVirt est prêt !${N}"
  echo "  Adresse      : https://${ip:-<ip>}:$PV_PORT"
  echo "  Utilisateur  : admin"
  if [ -n "${ADMIN_PW:-}" ]; then
    echo "  Mot de passe : ${B}${ADMIN_PW}${N}"
    echo "  ${D}(note-le : il n'est affiché qu'une fois — « bash install.sh passwd » pour le régénérer)${N}"
  else
    echo "  Mot de passe : inchangé (« bash install.sh passwd » pour en générer un nouveau)"
  fi
  echo "  ${D}Certificat auto-signé : accepte l'avertissement du navigateur la première fois.${N}"
  echo
}

do_install() {
  need_root; detect_os; check_container
  : >"$LOG"
  install_packages
  init_incus
  setup_user
  deploy_app
  setup_tls
  setup_config
  setup_service
  print_summary
}

do_update() {
  need_root
  [ -d "$APP_DIR" ] || die "NextVirt n'est pas installé."
  : >"$LOG"
  if ! command -v zstd >/dev/null 2>&1 || ! command -v xz >/dev/null 2>&1; then
    run env DEBIAN_FRONTEND=noninteractive apt-get install -y -q zstd xz-utils bzip2
  fi
  deploy_app
  setup_service
  ok "Mise à jour terminée"
}

# ---------------------------------------------------------------------
# Modèle de CT « NextVirt prêt à l'emploi » (.tar.zst façon Proxmox)
# ---------------------------------------------------------------------

# Construit le système dans la machine de construction : paquets + appli,
# mais AUCUNE identité (Incus, TLS, compte admin) : tout ça est créé au
# premier démarrage de chaque CT, pour que deux CT n'aient jamais les mêmes clés.
do_template_build() {
  need_root; detect_os
  : >"$LOG"
  install_packages
  info "Paquets pour Proxmox / LXC (ifupdown, SSH)…"
  run env DEBIAN_FRONTEND=noninteractive apt-get install -y -q ifupdown openssh-server iproute2 locales less nano
  setup_user
  deploy_app
  write_unit
  cat >/etc/systemd/system/nextvirt-firstboot.service <<EOF
[Unit]
Description=NextVirt - configuration au premier démarrage
After=network-online.target
Wants=network-online.target
Before=ssh.service
ConditionPathExists=!$CONF_DIR/config.json

[Service]
Type=oneshot
ExecStart=/bin/bash $APP_DIR/install.sh firstboot
RemainAfterExit=yes
TimeoutStartSec=900
StandardOutput=journal+console

[Install]
WantedBy=multi-user.target
EOF
  run systemctl daemon-reload
  run systemctl enable nextvirt-firstboot.service
  # Le service principal est lancé par le premier démarrage, pas avant d'avoir une config.
  systemctl disable "$SERVICE" >>"$LOG" 2>&1 || true

  info "Nettoyage pour en faire un modèle…"
  systemctl stop incus.service incus.socket >>"$LOG" 2>&1 || true
  find /var/lib/incus -mindepth 1 -delete 2>/dev/null || true
  rm -rf /var/log/incus/* 2>/dev/null || true
  # Réseau : Proxmox écrit /etc/network/interfaces ; DHCP par défaut pour LXC/Incus.
  rm -f /etc/systemd/network/eth0.network
  systemctl disable systemd-networkd.service systemd-networkd.socket >>"$LOG" 2>&1 || true
  cat >/etc/network/interfaces <<'EOF'
auto lo
iface lo inet loopback

auto eth0
iface eth0 inet dhcp
EOF
  rm -f /etc/ssh/ssh_host_*
  apt-get clean
  rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/* /root/.npm /root/nextvirt
  : >/etc/machine-id
  rm -f /var/lib/dbus/machine-id
  find /var/log -type f -exec truncate -s 0 {} + 2>/dev/null || true
  echo "nextvirt-template $(date -u +%Y-%m-%dT%H:%M:%SZ)" >/etc/nextvirt-template
  ok "Système prêt à être archivé en modèle"
}

# Lancé une seule fois par nextvirt-firstboot.service au premier démarrage de la CT.
do_firstboot() {
  : >"$LOG"
  local banner_file=/etc/issue.d/nextvirt.issue
  mkdir -p /etc/issue.d
  [ -f /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -A >>"$LOG" 2>&1 || true
  PV_FORCE=1
  if ! check_container >>"$LOG" 2>&1; then :; fi
  if ! init_incus; then
    echo "NextVirt : Incus n'a pas pu démarrer (CT privilégiée + imbrication requises, voir $LOG)" | tee "$banner_file" /root/nextvirt-ERREUR.txt
    return 1
  fi
  setup_tls
  setup_config
  setup_service
  local ip
  ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") {print $(i + 1); exit}}' || true)"
  umask 077
  {
    echo "NextVirt — accès au panel"
    echo "  Adresse      : https://${ip:-<ip-de-la-ct>}:$PV_PORT"
    echo "  Utilisateur  : admin"
    echo "  Mot de passe : $ADMIN_PW"
    echo "(bash $APP_DIR/install.sh passwd pour en générer un nouveau)"
  } >/root/nextvirt-admin.txt
  umask 022
  # Bannière de la console : adresse du panel (\4 = IPv4 courante), sans le mot de passe.
  printf 'NextVirt : https://\\4:%s  (identifiants : /root/nextvirt-admin.txt)\n\n' "$PV_PORT" >"$banner_file"
  systemctl disable nextvirt-firstboot.service >>"$LOG" 2>&1 || true
  ok "Premier démarrage terminé : identifiants dans /root/nextvirt-admin.txt"
}

do_passwd() {
  need_root
  [ -f "$CONF_DIR/config.json" ] || die "NextVirt n'est pas installé."
  local u="${1:-admin}" pw
  pw="$(cd "$APP_DIR/server" && runuser -u "$SVC_USER" -- node cli.js passwd "$u" | sed -n 's/^ADMIN_PASSWORD=//p')"
  [ -n "$pw" ] || die "Impossible de changer le mot de passe"
  systemctl restart "$SERVICE"
  ok "Nouveau mot de passe de $u : ${B}$pw${N}"
}

do_uninstall() {
  need_root
  systemctl disable --now "$SERVICE" >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/$SERVICE.service
  systemctl daemon-reload
  rm -rf "$APP_DIR"
  if [ -t 0 ]; then
    read -r -p "Supprimer aussi la configuration et les comptes ($CONF_DIR) ? [o/N] " a || a=
    [[ "$a" =~ ^[oOyY]$ ]] && rm -rf "$CONF_DIR"
  fi
  ok "NextVirt désinstallé. Incus et les conteneurs existants sont conservés (incus list)."
}

do_status() {
  systemctl --no-pager status "$SERVICE" || true
  echo
  incus list 2>/dev/null || true
}

menu() {
  banner
  echo "  ${B}1${N}) Installer NextVirt"
  echo "  ${B}2${N}) Mettre à jour"
  echo "  ${B}3${N}) Réinitialiser le mot de passe admin"
  echo "  ${B}4${N}) Statut"
  echo "  ${B}5${N}) Désinstaller"
  echo "  ${B}0${N}) Quitter"
  echo
  read -r -p "Choix : " c || c=0
  case "$c" in
    1) do_install ;;
    2) do_update ;;
    3) do_passwd admin ;;
    4) do_status ;;
    5) do_uninstall ;;
    *) exit 0 ;;
  esac
}

case "${1:-menu}" in
  install) banner; do_install ;;
  update) do_update ;;
  passwd) do_passwd "${2:-admin}" ;;
  uninstall) do_uninstall ;;
  status) do_status ;;
  template-build) do_template_build ;;
  firstboot) do_firstboot ;;
  menu) if [ -t 0 ]; then menu; else banner; do_install; fi ;;
  *) echo "Usage : $0 [install|update|passwd [utilisateur]|status|uninstall]"; exit 1 ;;
esac

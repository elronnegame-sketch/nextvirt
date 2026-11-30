#!/usr/bin/env bash
# =====================================================================
#  NextVirt — installation dans une CT, en une commande depuis l'HÔTE.
#
#  Sur un hôte Proxmox (pct) ou LXC simple (lxc-attach), en root :
#    curl -fsSLk https://<panel>:8006/ct.sh | bash -s -- <ID ou nom de la CT>
#  Depuis ton PC, en une seule commande SSH :
#    ssh root@<hôte> "curl -fsSLk https://<panel>:8006/ct.sh | bash -s -- 105"
#
#  Ce que fait le script :
#    1. vérifie que la CT est privilégiée (Incus ne marche pas bien sans)
#    2. active l'imbrication (nesting, keyctl, apparmor unconfined, cgroup)
#    3. redémarre la CT si la config a changé, attend le réseau
#    4. installe curl dans la CT puis lance install.sh de NextVirt dedans
#
#  Options (variables d'environnement) :
#    NEXTVIRT_SOURCE   URL de l'archive (remplie automatiquement par le panel)
#    NEXTVIRT_BASE     URL du panel qui sert install.sh (idem)
#    PV_NO_RESTART=1   ne pas redémarrer la CT (échoue si la config doit changer)
# =====================================================================
set -Eeuo pipefail

NEXTVIRT_BASE="${NEXTVIRT_BASE:-https://raw.githubusercontent.com/elronnegame-sketch/nextvirt/main}" # __NEXTVIRT_BASE__
NEXTVIRT_INSECURE="${NEXTVIRT_INSECURE:-0}" # __NEXTVIRT_INSECURE__

if [ -t 1 ]; then
  B=$'\e[1m'; R=$'\e[31m'; G=$'\e[32m'; Y=$'\e[33m'; C=$'\e[36m'; N=$'\e[0m'
else
  B=; R=; G=; Y=; C=; N=
fi
info() { printf '%s\n' "${C}::${N} $*"; }
ok()   { printf '%s\n' "${G}✔${N} $*"; }
warn() { printf '%s\n' "${Y}!${N} $*"; }
die()  { printf '%s\n' "${R}✘ $*${N}" >&2; exit 1; }
trap 'die "Erreur ligne $LINENO : $BASH_COMMAND"' ERR

# Tout est dans main() : sous « curl | bash », rien ne s'exécute tant que le script n'est pas lu en entier.
main() {

CT="${1:-}"
[ -n "$CT" ] || die "Usage : ct.sh <ID ou nom de la CT>"
[ "$(id -u)" -eq 0 ] || die "Lance ce script en root sur l'hôte."
[ -n "$NEXTVIRT_BASE" ] || die "NEXTVIRT_BASE non défini : télécharge ct.sh depuis un panel NextVirt (https://<panel>:8006/ct.sh)."

KFLAG=""
[ "$NEXTVIRT_INSECURE" = 1 ] && KFLAG="-k"

# ---------------------------------------------------------------------
# Détection de l'hôte
# ---------------------------------------------------------------------
if command -v pct >/dev/null 2>&1; then
  MODE=proxmox
  CONF="/etc/pve/lxc/${CT}.conf"
  [ -f "$CONF" ] || die "CT $CT introuvable sur ce Proxmox ($CONF)."
  ct_exec()    { pct exec "$CT" -- "$@" </dev/null; }
  ct_running() { pct status "$CT" | grep -q running; }
  ct_start()   { pct start "$CT" </dev/null; }
  ct_stop()    { pct shutdown "$CT" --timeout 60 || pct stop "$CT"; }
elif command -v lxc-attach >/dev/null 2>&1; then
  MODE=lxc
  CONF="$(lxc-config lxc.lxcpath 2>/dev/null || echo /var/lib/lxc)/${CT}/config"
  [ -f "$CONF" ] || die "CT $CT introuvable ($CONF)."
  ct_exec()    { lxc-attach -n "$CT" -- "$@" </dev/null; }
  ct_running() { lxc-info -n "$CT" -sH | grep -q RUNNING; }
  ct_start()   { lxc-start -n "$CT"; }
  ct_stop()    { lxc-stop -n "$CT" -t 60; }
else
  die "Ni Proxmox (pct) ni LXC (lxc-attach) sur cet hôte."
fi
ok "Hôte $MODE, CT $CT ($CONF)"

# ---------------------------------------------------------------------
# 1. CT privilégiée ?
# ---------------------------------------------------------------------
if [ "$MODE" = proxmox ]; then
  if grep -Eq '^unprivileged:\s*1' "$CONF"; then
    die "La CT $CT est NON privilégiée. Incus a besoin d'une CT privilégiée :
   sauvegarde-la puis restaure-la en privilégiée (pct restore … --unprivileged 0),
   ou crée une nouvelle CT avec « Conteneur non privilégié » décoché."
  fi
else
  if grep -Eq '^lxc\.idmap' "$CONF"; then
    die "La CT $CT a un lxc.idmap (non privilégiée) : Incus a besoin d'une CT privilégiée."
  fi
fi
ok "CT privilégiée"

# ---------------------------------------------------------------------
# 2. Imbrication
# ---------------------------------------------------------------------
changed=0
if [ "$MODE" = proxmox ]; then
  SEP=":"
  feats="$(sed -n 's/^features:\s*//p' "$CONF" | head -1)"
  want="$feats"
  for f in nesting=1 keyctl=1; do
    k="${f%%=*}"
    if echo ",$want," | grep -q ",$k=1,"; then continue; fi
    want="$(echo "$want" | sed -E "s/(^|,)$k=[01]//g; s/^,//")"
    want="${want:+$want,}$f"
  done
  if [ "$want" != "$feats" ]; then
    pct set "$CT" --features "$want"
    changed=1
  fi
else
  SEP=" ="
  if ! grep -q '^lxc.include *= */usr/share/lxc/config/nesting.conf' "$CONF"; then
    echo "lxc.include = /usr/share/lxc/config/nesting.conf" >>"$CONF"
    changed=1
  fi
fi

add_line() {
  local key="$1" val="$2"
  local esc_key="${key//./\\.}"
  # On ne regarde que la section principale (avant le premier [snapshot] / [pve:pending]).
  if sed -n '/^\[/q;p' "$CONF" | grep -Eq "^${esc_key}\s*[:=]\s*${val//\//\\/}\s*$"; then return 0; fi
  # Supprime une éventuelle valeur différente dans la section principale.
  if grep -q '^\[' "$CONF"; then
    sed -i "0,/^\[/{/^${esc_key}\s*[:=]/d}" "$CONF"
  else
    sed -i "/^${esc_key}\s*[:=]/d" "$CONF"
  fi
  if [ "$MODE" = lxc ] && [ "$key" = lxc.apparmor.profile ]; then
    sed -i '/^lxc\.apparmor\./d' "$CONF"
  fi
  if [ "$MODE" = proxmox ]; then
    # Les lignes lxc.* brutes doivent être avant la première section [snapshot]
    if grep -q '^\[' "$CONF"; then
      sed -i "0,/^\[/s//${key}${SEP} ${val//\//\\/}\n&/" "$CONF"
    else
      printf '%s%s %s\n' "$key" "$SEP" "$val" >>"$CONF"
    fi
  else
    printf '%s%s %s\n' "$key" "$SEP" "$val" >>"$CONF"
  fi
  changed=1
}
add_line lxc.apparmor.profile unconfined
add_line lxc.cgroup2.devices.allow a
add_line lxc.cap.drop ""
add_line lxc.mount.auto "proc:rw sys:rw cgroup:rw"

if [ "$changed" = 1 ]; then
  ok "Imbrication activée dans la config de la CT"
else
  ok "Imbrication déjà configurée"
fi

# ---------------------------------------------------------------------
# 3. (Re)démarrage + réseau
# ---------------------------------------------------------------------
if ct_running; then
  if [ "$changed" = 1 ]; then
    [ "${PV_NO_RESTART:-0}" = 1 ] && die "La config a changé : redémarre la CT $CT puis relance (PV_NO_RESTART=1)."
    info "Redémarrage de la CT pour appliquer la config…"
    ct_stop
    ct_start
  fi
else
  info "Démarrage de la CT…"
  ct_start
fi

info "Attente du réseau dans la CT…"
host_only="$(echo "$NEXTVIRT_BASE" | sed -E 's#^https?://##; s#[:/].*$##')"
for i in $(seq 1 45); do
  if ct_exec sh -c "ip -4 route | grep -q default" >/dev/null 2>&1; then break; fi
  sleep 2
  [ "$i" = 45 ] && die "La CT n'a pas de route par défaut (réseau/DHCP ?)"
done
if ! ct_exec sh -c "getent hosts deb.debian.org >/dev/null 2>&1 || getent hosts archive.ubuntu.com >/dev/null 2>&1"; then
  warn "DNS absent dans la CT : ajout de 1.1.1.1 / 9.9.9.9"
  ct_exec sh -c 'rm -f /etc/resolv.conf; printf "nameserver 1.1.1.1\nnameserver 9.9.9.9\n" > /etc/resolv.conf'
fi
ok "Réseau OK"

# ---------------------------------------------------------------------
# 4. Installation de NextVirt dans la CT
# ---------------------------------------------------------------------
info "Installation de curl dans la CT…"
ct_exec sh -c 'command -v curl >/dev/null 2>&1 || (DEBIAN_FRONTEND=noninteractive apt-get update -q >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -q curl ca-certificates >/dev/null)' \
  || die "Impossible d'installer curl dans la CT (Debian/Ubuntu requis)."

info "Lancement de l'installeur NextVirt dans la CT (depuis $NEXTVIRT_BASE)…"
local envs=(PV_FORCE=1) v
for v in NEXTVIRT_SOURCE NEXTVIRT_INSECURE PV_PORT PV_STORAGE; do
  if [ -n "${!v:-}" ]; then envs+=("$v=${!v}"); fi
done
ct_exec env "${envs[@]}" bash -c "curl -fsSL $KFLAG '$NEXTVIRT_BASE/install.sh' -o /root/nextvirt-install.sh && bash /root/nextvirt-install.sh install"

echo
ok "${B}NextVirt installé dans la CT $CT${N} (panel source : $host_only)"
}

main "$@"

# NextVirt

Panel web façon Proxmox qui pilote de **vrais conteneurs LXC** grâce à [Incus](https://linuxcontainers.org/incus/)
(API REST sur le socket Unix). Tout est réel : création depuis les images officielles, console shell,
graphiques CPU/RAM/réseau, snapshots, redirections de ports, IP fixe, limites appliquées à chaud.

*Powered by [PrivaHost](https://privahost.fr)*

## Installation en une commande

Sur un VPS, un serveur ou une VM (root, Debian 12/13 ou Ubuntu 22.04/24.04) :

```bash
curl -fsSL https://raw.githubusercontent.com/elronnegame-sketch/nextvirt/main/install.sh | bash
```

Dans une CT, depuis l'hôte Proxmox ou LXC (la CT doit être privilégiée, le script active l'imbrication) :

```bash
curl -fsSL https://raw.githubusercontent.com/elronnegame-sketch/nextvirt/main/ct.sh | bash -s -- <ID de la CT>
```

## Installation depuis les sources

Sur la machine cible (root, Debian 12/13 ou Ubuntu 22.04/24.04) :

```bash
bash install.sh            # menu : installer / mettre à jour / mot de passe / statut / désinstaller
bash install.sh install    # sans menu
```

Depuis un panel NextVirt déjà installé (onglet Datacenter → Téléchargements) :

```bash
curl -fsSLk https://<ip-du-panel>:8006/install.sh | bash
```

Le panel écoute ensuite sur `https://<ip>:8006` (certificat auto-signé), compte `admin`,
mot de passe affiché à la fin de l'installation (`bash install.sh passwd` pour le régénérer).

## Dans une CT LXC

Incus doit pouvoir créer des conteneurs à l'intérieur : CT **privilégiée** avec imbrication.

Proxmox, `/etc/pve/lxc/<ID>.conf` (`unprivileged: 0`, `features: nesting=1,keyctl=1`) :

```
lxc.apparmor.profile: unconfined
lxc.cgroup2.devices.allow: a
lxc.cap.drop:
lxc.mount.auto: proc:rw sys:rw cgroup:rw
```

LXC simple (`/var/lib/lxc/<nom>/config`) : mêmes lignes avec `=` à la place de `:`, plus
`lxc.include = /usr/share/lxc/config/nesting.conf`.

## Fichiers

| Chemin | Rôle |
|---|---|
| `install.sh` | installeur à menu (Incus, Node.js, service systemd, TLS, compte admin) |
| `server/server.js` | API HTTP + console WebSocket + téléchargements |
| `server/lib/incus.js` | client de l'API Incus (socket Unix, opérations, exec, websockets) |
| `server/lib/stats.js` | métriques toutes les 10 s, 1 h d'historique |
| `server/lib/tasks.js` | journal des tâches avec verrou par conteneur |
| `server/lib/auth.js` | comptes (scrypt), sessions, anti-bruteforce |
| `server/cli.js` | `init`, `passwd <user>`, `users` |
| `public/` | interface (HTML/CSS/JS sans framework, xterm.js pour la console) |

Config : `/etc/nextvirt/config.json` · Application : `/opt/nextvirt` · Service : `systemctl status nextvirt`.

## Limites connues

- Stockage `dir` (par défaut) : pas de quota de taille de disque. Utilise `PV_STORAGE=btrfs` ou un pool ZFS/LVM pour en avoir.
- Conteneurs uniquement (pas de VM) : les VM imbriquées dans une CT demandent `/dev/kvm`.
- Tous les comptes du panel sont administrateurs.

<div align="center">

# NextVirt

**Panel de virtualisation LXC façon Proxmox, propulsé par Incus**

Crée, pilote et surveille de **vrais conteneurs Linux** depuis ton navigateur :
console web, graphiques, snapshots, réseaux multiples, import de modèles Proxmox.

![Version](https://img.shields.io/badge/version-1.0.0-1f6feb)
![Incus](https://img.shields.io/badge/Incus-6.x-orange)
![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933)
![OS](https://img.shields.io/badge/Debian%2012%2F13%20·%20Ubuntu%2022.04%2F24.04-A81D33)

*Powered by [PrivaHost](https://privahost.fr)*

</div>

---

## Sommaire

- [Installation rapide](#installation-rapide)
- [Fonctionnalités](#fonctionnalités)
- [Prérequis](#prérequis)
- [Installation détaillée](#installation-détaillée)
  - [Sur un VPS, un serveur ou une VM](#1-sur-un-vps-un-serveur-ou-une-vm)
  - [Dans une CT Proxmox ou LXC](#2-dans-une-ct-proxmox-ou-lxc)
  - [Avec le modèle de CT prêt à l'emploi](#3-avec-le-modèle-de-ct-prêt-à-lemploi)
  - [Depuis les sources](#4-depuis-les-sources)
- [Premier accès](#premier-accès)
- [Utilisation](#utilisation)
- [Commandes d'administration](#commandes-dadministration)
- [Réseau](#réseau)
- [Importer des modèles (.tar.zst)](#importer-des-modèles-tarzst)
- [Fichiers et emplacements](#fichiers-et-emplacements)
- [API](#api)
- [Sécurité](#sécurité)
- [Dépannage](#dépannage)
- [FAQ](#faq)
- [Limites connues](#limites-connues)

---

## Installation rapide

En **root** sur une machine Debian 12/13 ou Ubuntu 22.04/24.04 :

```bash
curl -fsSL https://raw.githubusercontent.com/elronnegame-sketch/nextvirt/main/install.sh | bash
```

À la fin, l'installeur affiche l'adresse du panel, l'utilisateur `admin` et son mot de passe :

```
NextVirt est prêt !
  Adresse      : https://<ip>:8006
  Utilisateur  : admin
  Mot de passe : xxxxxxxxxxxxxxxx
```

> Le mot de passe n'est affiché **qu'une seule fois**. Note-le, ou régénère-le avec `bash /opt/nextvirt/install.sh passwd`.

---

## Fonctionnalités

| | |
|---|---|
| **Conteneurs LXC réels** | Création depuis les images officielles (Debian, Ubuntu, Alpine, Rocky, Alma, Arch) ou tes propres modèles importés |
| **Assistant de création** | ID, nom d'hôte, mot de passe root, clé SSH, modèle, disque, CPU, RAM, réseau, IP fixe, serveur SSH installé automatiquement |
| **Console web** | Vrai shell root dans le conteneur (xterm.js), redimensionnement, reconnexion |
| **Résumé et graphiques** | CPU, mémoire, trafic réseau sur 1 h, adresses IP, processus, disponibilité |
| **Ressources à chaud** | Changement de cœurs et de mémoire sans redémarrer |
| **Snapshots** | Prendre, restaurer, supprimer |
| **Réseaux multiples** | Ponts privés avec chacun leur sous-réseau (NAT ou non), ou réseau **LAN** (IP données par ta box) |
| **Redirections de ports** | Expose un port du conteneur sur l'hôte (ex. 2222 → 22) |
| **Import de modèles** | `.tar.zst`, `.tar.gz`, `.tar.xz`, `.tar` : modèles Proxmox officiels, sauvegardes `vzdump-lxc`, tout rootfs Linux |
| **Journal des tâches** | Façon Proxmox, avec le détail de chaque opération et un verrou par conteneur |
| **Multi-utilisateurs** | Comptes administrateurs, changement de mot de passe |
| **Téléchargements** | Le panel sert lui-même l'installeur, l'archive complète, chaque fichier source et le modèle de CT |
| **Thème clair / sombre** | Interface responsive, utilisable sur mobile |

---

## Prérequis

| Élément | Minimum |
|---|---|
| Système | Debian 12 ou 13, Ubuntu 22.04 ou 24.04 (amd64 ou arm64) |
| Accès | root |
| Mémoire | 1 Go (plus ce que tu donnes aux conteneurs) |
| Disque | 5 Go (plus les conteneurs) |
| Réseau | Accès Internet pour les paquets et les images |
| Port | **8006/tcp** ouvert vers le panel |

**Type de machine :**

| Machine | Compatible |
|---|---|
| Serveur physique | ✅ |
| VPS **KVM** / VM | ✅ |
| CT LXC **privilégiée** avec imbrication | ✅ (voir plus bas) |
| CT LXC **non privilégiée** / VPS « LXC » ou « OpenVZ » d'un hébergeur | ⚠️ généralement non : Incus ne peut pas y créer de conteneurs |

---

## Installation détaillée

### 1. Sur un VPS, un serveur ou une VM

```bash
curl -fsSL https://raw.githubusercontent.com/elronnegame-sketch/nextvirt/main/install.sh | bash
```

L'installeur :
1. installe **Incus** (dépôts officiels, ou dépôt Zabbly sur Debian 12) et **Node.js** ;
2. initialise Incus : pool de stockage `default`, pont `incusbr0` en NAT ;
3. déploie NextVirt dans `/opt/nextvirt` ;
4. crée un certificat TLS auto-signé et le compte `admin` ;
5. lance le service `nextvirt` sur le port **8006**.

Menu interactif (installer, mettre à jour, mot de passe, statut, désinstaller) :

```bash
curl -fsSL -o install.sh https://raw.githubusercontent.com/elronnegame-sketch/nextvirt/main/install.sh
bash install.sh
```

### 2. Dans une CT Proxmox ou LXC

À lancer **sur l'hôte** (Proxmox ou LXC simple), pas dans la CT, avec l'**ID** (Proxmox) ou le **nom** (LXC) de la CT :

```bash
curl -fsSL https://raw.githubusercontent.com/elronnegame-sketch/nextvirt/main/ct.sh | bash -s -- 105
```

En une seule commande depuis ton PC :

```bash
ssh root@<ip-de-l-hôte> "curl -fsSL https://raw.githubusercontent.com/elronnegame-sketch/nextvirt/main/ct.sh | bash -s -- 105"
```

`ct.sh` :
1. vérifie que la CT est **privilégiée** (sinon il s'arrête et explique quoi faire) ;
2. active l'imbrication : `nesting=1,keyctl=1` et les lignes `lxc.*` nécessaires ;
3. redémarre la CT si sa configuration a changé, attend le réseau, corrige le DNS si besoin ;
4. installe NextVirt dans la CT.

Configuration appliquée sur Proxmox (`/etc/pve/lxc/<ID>.conf`) :

```
unprivileged: 0
features: nesting=1,keyctl=1
lxc.apparmor.profile: unconfined
lxc.cgroup2.devices.allow: a
lxc.cap.drop:
lxc.mount.auto: proc:rw sys:rw cgroup:rw
```

> Une CT non privilégiée ne peut pas être convertie à chaud. Sauvegarde-la puis restaure-la avec `pct restore <ID> <sauvegarde> --unprivileged 0`, ou crée une nouvelle CT en décochant « Conteneur non privilégié ».

### 3. Avec le modèle de CT prêt à l'emploi

Un modèle Debian 13 avec NextVirt préinstallé est disponible dans le panel (**Datacenter → Téléchargements**). NextVirt s'y configure **tout seul au premier démarrage** (Incus, certificat, compte admin, propres à chaque CT).

Sur Proxmox :

```bash
wget --no-check-certificate -P /var/lib/vz/template/cache https://<panel>:8006/templates/debian-13-nextvirt_1.0.0-1_amd64.tar.zst
```

Puis crée une CT **privilégiée** depuis ce modèle, applique la configuration d'imbrication ci-dessus, démarre-la, et lis les identifiants :

```bash
pct exec <ID> -- cat /root/nextvirt-admin.txt
```

### 4. Depuis les sources

```bash
git clone https://github.com/elronnegame-sketch/nextvirt.git
cd nextvirt
bash install.sh install
```

### Variables d'installation

| Variable | Défaut | Rôle |
|---|---|---|
| `PV_PORT` | `8006` | Port du panel |
| `PV_STORAGE` | `dir` | Pilote de stockage Incus : `dir` ou `btrfs` (btrfs impossible dans une CT) |
| `PV_FORCE` | `0` | `1` pour installer même si les prérequis de conteneur ne sont pas remplis |
| `NEXTVIRT_SOURCE` | archive GitHub | URL d'une archive `.tar.gz` des sources |

Exemple :

```bash
curl -fsSL https://raw.githubusercontent.com/elronnegame-sketch/nextvirt/main/install.sh | PV_PORT=8443 bash
```

---

## Premier accès

1. Ouvre **`https://<ip>:8006`**. Le `https://` est **obligatoire**.
2. Accepte l'avertissement du certificat auto-signé (« Paramètres avancés » → « Continuer »).
3. Connecte-toi avec `admin` et le mot de passe affiché à la fin de l'installation.
4. Change le mot de passe : **Datacenter → Utilisateurs → Changer mon mot de passe**.

---

## Utilisation

### Créer un conteneur

**Créer un CT** (en haut à droite), puis suis l'assistant :

| Étape | Contenu |
|---|---|
| Général | ID (à partir de 100), nom d'hôte, mot de passe root, clé SSH publique, notes |
| Modèle | Image officielle ou modèle importé |
| Disque | Taille (appliquée avec un stockage qui gère les quotas) |
| CPU | Nombre de cœurs |
| Mémoire | En Mio |
| Réseau | Choix du réseau, DHCP ou IPv4 fixe, installation du serveur SSH |
| Confirmation | Imbrication (Docker dans le CT), démarrage au boot, démarrage immédiat |

Le premier conteneur d'une distribution télécharge l'image (≈ 100 Mo). Les suivants sont créés en quelques secondes.

### Gérer un conteneur

Clique sur le conteneur dans l'arbre de gauche :

| Onglet | Ce que tu peux faire |
|---|---|
| **Résumé** | Statut, IP, CPU, RAM, disque, graphiques sur 1 h, notes |
| **Console** | Shell root dans le conteneur |
| **Ressources** | Cœurs, mémoire, disque |
| **Réseau** | Réseau et IP de `eth0`, interfaces actives, redirections de ports |
| **Snapshots** | Prendre, restaurer, supprimer |
| **Options** | Démarrage au boot, imbrication, notes, mot de passe root |

Barre d'actions : **Démarrer**, **Éteindre** (propre), **Arrêter** (forcé), **Redémarrer**, **Pause**, **Console**, **Supprimer**.

---

## Commandes d'administration

Sur la machine où NextVirt est installé, en root :

```bash
bash /opt/nextvirt/install.sh              # menu interactif
bash /opt/nextvirt/install.sh passwd       # nouveau mot de passe admin (affiché)
bash /opt/nextvirt/install.sh passwd bob   # nouveau mot de passe pour « bob »
bash /opt/nextvirt/install.sh update       # mise à jour (garde config et comptes)
bash /opt/nextvirt/install.sh status       # état du service et des conteneurs
bash /opt/nextvirt/install.sh uninstall    # désinstallation (Incus et CT conservés)
```

Mettre à jour depuis GitHub :

```bash
curl -fsSL https://raw.githubusercontent.com/elronnegame-sketch/nextvirt/main/install.sh | bash -s -- update
```

Service :

```bash
systemctl status nextvirt
systemctl restart nextvirt
journalctl -u nextvirt -f
```

Incus en ligne de commande (les conteneurs créés par NextVirt sont de vrais conteneurs Incus) :

```bash
incus list
incus exec <nom> -- bash
incus snapshot list <nom>
```

---

## Réseau

**Nœud → Réseau** liste et crée les réseaux des conteneurs.

| Type | Adresses des CT | Usage |
|---|---|---|
| **Pont** (bridge) | Sous-réseau privé dédié (ex. `10.20.0.0/24`), DHCP, NAT optionnel | Isoler des groupes de CT, plusieurs plages d'IP |
| **LAN** (macvlan) | IP données par le DHCP de ta box / ton réseau | CT joignables directement depuis le réseau local |

- Chaque pont a sa **propre plage d'IP**. Crée-en plusieurs pour avoir des IP différentes.
- **IP fixe** : possible sur un pont. Elle est réservée dans son DHCP et doit être dans son sous-réseau.
- **Changer de réseau** : onglet Réseau du CT → Modifier, avec redémarrage automatique en option.
- Le réseau par défaut (`incusbr0`) ne peut pas être supprimé, ni un réseau encore utilisé.
- En LAN, l'hôte ne peut pas joindre ses propres CT (limite du macvlan). Les autres machines du réseau, si.

**Redirections de ports** (onglet Réseau du CT) : expose un port du CT sur toutes les adresses de l'hôte, par exemple `2222 → 22` :

```bash
ssh -p 2222 root@<ip-de-l-hôte>
```

---

## Importer des modèles (.tar.zst)

**Nœud → Modèles → Importer un modèle**.

Formats acceptés : `.tar.zst`, `.tar.gz`, `.tar.xz`, `.tar.bz2`, `.tar`, avec un rootfs Linux à la racine de l'archive.

| Source | Exemple |
|---|---|
| Modèles officiels Proxmox | `debian-12-standard_12.12-1_amd64.tar.zst` |
| Sauvegardes Proxmox de CT | `vzdump-lxc-105-2026_11_30-02_00_00.tar.zst` |
| Tout rootfs Linux en tar | `monimage.tar.gz` |

Récupérer un modèle Proxmox officiel :

```bash
wget http://download.proxmox.com/images/system/debian-12-standard_12.12-1_amd64.tar.zst
```

Le modèle importé apparaît en tête de liste dans **Créer un CT** (`local/<nom>`). Pour ces modèles, NextVirt configure automatiquement `eth0` en DHCP au premier démarrage.

---

## Fichiers et emplacements

| Chemin | Contenu |
|---|---|
| `/opt/nextvirt` | Application |
| `/etc/nextvirt/config.json` | Configuration et comptes (mots de passe hachés en scrypt) |
| `/etc/nextvirt/tls/` | Certificat et clé TLS |
| `/var/lib/nextvirt/uploads` | Envois de modèles en cours |
| `/var/lib/nextvirt/templates` | Modèles de CT proposés au téléchargement |
| `/var/log/nextvirt-install.log` | Journal de l'installeur |
| `/etc/systemd/system/nextvirt.service` | Service |

`config.json` :

```json
{
  "listen": "0.0.0.0",
  "port": 8006,
  "tls": { "cert": "/etc/nextvirt/tls/cert.pem", "key": "/etc/nextvirt/tls/key.pem" },
  "storagePool": "default",
  "network": "incusbr0",
  "imageServer": "https://images.linuxcontainers.org",
  "users": { "admin": { "hash": "scrypt$…" } }
}
```

Pour utiliser ton propre certificat, remplace `cert.pem` et `key.pem`, puis lance `systemctl restart nextvirt`.

### Structure du dépôt

```
nextvirt/
├── install.sh          installeur à menu
├── ct.sh               installation dans une CT depuis l'hôte
├── server/
│   ├── server.js       API HTTP, console WebSocket, téléchargements
│   ├── cli.js          init / passwd / users
│   └── lib/
│       ├── incus.js    client de l'API Incus (socket Unix)
│       ├── images.js   import d'archives en images Incus
│       ├── stats.js    métriques (10 s, 1 h d'historique)
│       ├── tasks.js    journal des tâches
│       ├── auth.js     comptes, sessions, anti-bruteforce
│       ├── router.js   routeur HTTP
│       └── config.js   configuration
└── public/             interface (HTML/CSS/JS sans framework, xterm.js)
```

---

## API

Toutes les routes sont sous `/api`, en JSON. Elles demandent une session (cookie `pv_session` obtenu par `POST /api/login`) et l'en-tête `X-PV: 1` pour toute requête autre que `GET`.

```bash
# Connexion
curl -k -c cookies.txt -H 'X-PV: 1' -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"…"}' https://<ip>:8006/api/login

# Liste des conteneurs
curl -k -b cookies.txt https://<ip>:8006/api/instances

# Démarrer un conteneur
curl -k -b cookies.txt -H 'X-PV: 1' -H 'Content-Type: application/json' \
  -d '{"action":"start"}' https://<ip>:8006/api/instances/web/power
```

| Méthode | Route | Rôle |
|---|---|---|
| POST | `/api/login` · `/api/logout` | Connexion / déconnexion |
| GET | `/api/me` | Utilisateur courant |
| POST | `/api/me/password` | Changer son mot de passe |
| GET · POST · DELETE | `/api/users` · `/api/users/:nom` | Comptes |
| GET | `/api/node` · `/api/node/rrd` | Infos et métriques de l'hôte |
| GET | `/api/templates` | Modèles et réseaux pour l'assistant |
| GET · DELETE | `/api/images` · `/api/images/:empreinte` | Images locales |
| PUT | `/api/images/upload?name=…&filename=…` | Envoi d'un modèle (corps brut) |
| GET · POST · DELETE | `/api/networks` · `/api/networks/:nom` | Réseaux |
| GET · POST | `/api/instances` | Liste / création |
| GET · DELETE | `/api/instances/:nom` | Détail / suppression |
| GET | `/api/instances/:nom/rrd` | Métriques (1 h) |
| POST | `/api/instances/:nom/power` | `start`, `shutdown`, `stop`, `reboot`, `freeze`, `unfreeze` |
| PUT | `/api/instances/:nom/resources` | `cores`, `memory` (Mio), `disk` (Gio) |
| PUT | `/api/instances/:nom/options` | `autostart`, `nesting`, `description` |
| PUT | `/api/instances/:nom/network` | `network`, `ipv4`, `restart` |
| POST · DELETE | `/api/instances/:nom/forwards` · `…/forwards/:id` | Redirections de ports |
| POST | `/api/instances/:nom/password` | Mot de passe root |
| POST · DELETE | `/api/instances/:nom/snapshots` · `…/:snap` | Snapshots |
| POST | `/api/instances/:nom/snapshots/:snap/restore` | Restauration |
| GET | `/api/tasks` · `/api/tasks/:id` | Journal des tâches |
| WS | `/api/instances/:nom/console?cols=&rows=` | Console |

Les actions longues renvoient `{ "task": { "id": … } }`. Suis-les avec `GET /api/tasks/:id`.

Téléchargements publics (sans session) : `/install.sh`, `/ct.sh`, `/nextvirt.tar.gz`, `/files/<chemin>`, `/templates/<fichier>`.

---

## Sécurité

- HTTPS obligatoire, cookies `HttpOnly` + `SameSite=Strict` (+ `Secure`).
- Mots de passe hachés en **scrypt**, sessions de 8 h, déconnexion des autres sessions au changement de mot de passe.
- Anti-bruteforce : 8 échecs par IP → blocage 10 minutes. Derrière Cloudflare Tunnel, l'IP réelle est lue dans `CF-Connecting-IP`.
- Protection CSRF (en-tête `X-PV` obligatoire), vérification de l'origine pour la console, CSP stricte.
- Le service tourne sous un utilisateur dédié `nextvirt` (groupe `incus-admin`), avec un système de fichiers en lecture seule hors de `/etc/nextvirt` et `/var/lib/nextvirt`.

> Les membres de `incus-admin` ont des droits équivalents à root sur l'hôte. N'expose pas le panel sur Internet sans mot de passe fort. Idéalement, place-le derrière un VPN ou un tunnel.

---

## Dépannage

**La page ne s'affiche pas**
- Tape bien `https://` : en `http://`, le serveur ne répond pas.
- Vérifie le port : `ss -ltnp | grep 8006`, et le pare-feu de l'hébergeur (port 8006/tcp).
- Regarde le journal : `journalctl -u nextvirt -n 50`.

**« Conteneur NON privilégié : Incus y fonctionne mal »**
Tu installes dans une CT non privilégiée, souvent un VPS « LXC » d'hébergeur. Selon le cas :
- CT sur ton Proxmox : passe-la en privilégiée puis utilise `ct.sh` depuis l'hôte ;
- VPS d'hébergeur : essaie avec `curl … | PV_FORCE=1 bash` ; si Incus refuse de démarrer, prends un VPS **KVM**.

**« Échec de l'initialisation d'Incus »**
L'imbrication n'est pas active dans la CT. Consulte `/var/log/nextvirt-install.log` et applique la configuration de [la section CT](#2-dans-une-ct-proxmox-ou-lxc).

**Le conteneur n'a pas d'IP**
- Pont : `incus network info incusbr0`, et vérifie que `dnsmasq` tourne.
- LAN : la box doit accepter de nouvelles adresses MAC en DHCP.
- Modèle importé : redémarre le CT. NextVirt configure `eth0` en DHCP à la création.

**Pas de DNS dans la machine hôte**

```bash
printf 'nameserver 1.1.1.1\nnameserver 9.9.9.9\n' > /etc/resolv.conf
```

**Mot de passe admin perdu**

```bash
bash /opt/nextvirt/install.sh passwd
```

---

## FAQ

**NextVirt, c'est Proxmox ?**
Non. C'est une interface dans l'esprit de Proxmox, qui pilote **Incus** (le successeur communautaire de LXD). Les conteneurs sont de vrais conteneurs LXC, gérables aussi avec la commande `incus`.

**Et les machines virtuelles (KVM) ?**
Pas encore dans l'interface. Incus sait les gérer si `/dev/kvm` est disponible.

**Puis-je installer Docker dans un conteneur ?**
Oui : coche **Imbrication** à la création, ou dans l'onglet Options.

**Comment exposer le panel sur Internet sans ouvrir de port ?**
Avec un tunnel Cloudflare : `cloudflared` sur la machine, et une route publique vers `https://localhost:8006` avec l'option « No TLS Verify ».

**Où sont stockés les conteneurs ?**
Dans le pool Incus `default` (`/var/lib/incus/storage-pools/default`).

---

## Limites connues

- Stockage `dir` par défaut : la taille du disque des CT n'est pas limitée. Un pool btrfs, ZFS ou LVM est nécessaire pour avoir des quotas.
- Conteneurs uniquement dans l'interface (pas de VM).
- Tous les comptes sont administrateurs (pas encore de rôles).
- Les métriques sont gardées en mémoire (1 h) et repartent de zéro au redémarrage du service.
- Le panel ne redirige pas `http://` vers `https://`.

---

<div align="center">

**NextVirt** · Powered by [PrivaHost](https://privahost.fr)

</div>

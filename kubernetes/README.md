# Kubernetes (Talos + Flux)

Talos nodes (`k8s_nodes` in `../ansible/inventory/group_vars/all/main.yml`: control planes
`hnk8s01`–`03` at 10.10.30.11–13, workers from `hnk8s04` at .14 on; API VIP 10.10.30.10) built by
[`../ansible`](../ansible/README.md#kubernetes-talos). Once `flux bootstrap` has run, the cluster
follows `main`: push a change here and Flux applies it (every hour, or right away with
`flux reconcile ks flux-system --with-source`).

From the repo root (`mise.toml` sets `KUBECONFIG`, `TALOSCONFIG` and the SOPS key path; the Mac
reaches 10.10.30.0/24 through the OPNsense pair's Tailscale subnet routes):

```sh
kubectl get nodes
talosctl -n 10.10.30.11 dashboard
flux get kustomizations
```

## Layout

| Path | Purpose |
|---|---|
| `talos/patches/cluster.yaml` | machine config shared by every node (no flannel/kube-proxy, control planes run workloads, Spegel containerd setting); per-node parts come from the Ansible template |
| `talos/schematic.yaml` | Image Factory extensions (QEMU guest agent) |
| `talos/secrets.sops.yaml` | cluster CA and keys, fully encrypted |
| `flux/cluster/flux-system/` | written by `flux bootstrap`; don't edit |
| `flux/cluster/apps.yaml` | `cluster-apps`: applies `apps/` with SOPS decryption and `${VAR}` substitution |
| `flux/cluster/cluster-settings.yaml` | non-secret variables (`CLOUDFLARE_TUNNEL_ID`, `ACME_EMAIL`, `R2_ENDPOINT`, `R2_BUCKET`, ...) |
| `apps/backup/cluster-secrets.sops.yaml` | secret counterpart to `cluster-settings.yaml`, same `substituteFrom` mechanism (R2 keys, shared VolSync restic password) -- lives under `apps/` (not `flux/cluster/`) so `cluster-apps`'s SOPS decryption applies to it |
| `components/volsync/` | reusable kustomize Component: restic-to-R2 `ReplicationSource` for an app's config PVC, see "Backups and restore" |
| `apps/<namespace>/<app>/ks.yaml` | one Flux Kustomization per app, with `dependsOn` ordering |
| `apps/<namespace>/<app>/app/` | the app's manifests / HelmRelease |

## What runs

| App | Role |
|---|---|
| Cilium | CNI, kube-proxy replacement, LoadBalancer IPs 10.10.30.200–250 announced over ARP |
| Envoy Gateway | Gateway API: `internal` at 10.10.30.200, `external` at 10.10.30.201 (behind the tunnel) |
| cert-manager | wildcard `*.z7x.org` from Let's Encrypt via Cloudflare DNS-01 (`z7x-org-tls`) |
| external-dns (AdGuard) | HTTPRoutes on `internal` become AdGuard rewrites, so lab and tailnet clients resolve them |
| external-dns (Cloudflare) | HTTPRoutes on `external` become proxied CNAMEs to the tunnel |
| cloudflared | tunnel `homelab`: Cloudflare → `external` gateway, no open ports at home |
| adguard-dot | `apps/network/adguard-dot`: cert-manager cert for `dns.z7x.org`/`*.dns.z7x.org` (AdGuard's own DoT/HTTPS TLS, separate from `z7x-org-tls`) plus a CronJob pushing it into both AdGuard instances -- see `fire-tv/DECISIONS.md` "DNS" |
| theme-catalog | `apps/network/theme-catalog`: public static site at `themes.z7x.org`, built from a pinned commit of the public `github.com/JacobCoffee/hearth` mirror |
| uptime-kuma | `apps/status/uptime-kuma` (namespace `status`) at `status.z7x.org`: public status page on both gateways, admin UI internal-only behind Pocket ID (`kuma.z7x.org` redirects there) -- see `fire-tv/DECISIONS.md` "Homelab services" |
| homepage | `apps/status/homepage`: start page at `start.z7x.org` (internal only): every app with an up/down dot, pod CPU/memory, Proxmox VM/LXC stats, the apps' own widgets, and news feeds. Edit `app/config/services.yaml`; changes reach the pod within a minute, no restart. Credentials are `app/secret.sops.yaml`, written by `ansible-playbook playbooks/site.yml --tags homepage` (`../ansible/roles/homepage`); after it changes, `kubectl -n status rollout restart deploy/homepage` |
| flux-web | `apps/flux-system/flux-web`: Flux web UI at `flux.z7x.org` (internal only), the Flux Operator chart's web server alone (`web.serverOnly`, operator CRDs installed, no operator). Signs in with Pocket ID itself and acts as you in Kubernetes: `lab-admins` is bound to `flux-web-admin` (read everything; reconcile/suspend/resume, restart workloads, delete pods). Upstream only supports the UI on Flux-Operator-managed clusters; this one is `flux bootstrap`. Capacitor was the first pick, but its in-cluster server won't start without a Gimlet beta license and the old free one doesn't work on Flux 2.8+ |
| airvpn-exit | `apps/vpn/airvpn-exit` (namespace `vpn`): Tailscale exit node `airvpn` (`tag:vpn-exit`). Pick it in the Tailscale menu and your internet traffic leaves through AirVPN (US). One pod: gluetun owns the network namespace and its kill switch, Tailscale (userspace, OAuth client `vault_vpn_exit_tailscale_oauth_client_*`) runs behind it, DNS is gluetun's DoT resolver. AirVPN device `vpn` (`vault_vpn_exit_wireguard_*`), separate from the torrent tunnel's key: one AirVPN key can only be connected once, so a second region running at the same time needs a second device |
| firetv-reapply | `apps/firetv/reapply` (namespace `firetv`): CronJob re-running the Fire TV debloat/tweaks after a reboot -- see `fire-tv/DECISIONS.md` |
| metrics-server, kubelet-csr-approver | `kubectl top`; approves kubelet serving certificates |
| Spegel | nodes share pulled images with each other |
| echo | smoke test at `echo.z7x.org` on the internal gateway |
| home-assistant | `home.z7x.org` on both gateways, backed by the HA VM (selector-less Service + EndpointSlice to 10.10.10.20:80) |
| media stack | Jellyfin (`media.z7x.org`), Seerr (`requests.z7x.org`), Wizarr invites (`invite.z7x.org`), Audiobookshelf (`books.z7x.org`), Jellyball live sports (`jellyball.z7x.org`), Dispatcharr live TV (`dispatcharr.z7x.org`), the *arrs, qBittorrent+gluetun, SABnzbd -- see "Media stack" below |
| Proxmox CSI plugin | `csi-proxmox`: provisions the `proxmox-vmdata` (default) and `proxmox-fast` StorageClasses -- see "Storage" below |
| VolSync, etcd-backup, opnsense-backup | `apps/backup/`: restic-to-R2 offsite backups -- see "Backups and restore" below |

## Publishing an app

Add an HTTPRoute with a `z7x.org` hostname and pick the gateway:

- `parentRefs: [{name: internal, namespace: network, sectionName: https}]` for lab/tailnet only.
- `parentRefs: [{name: external, namespace: network, sectionName: https}]` for the internet,
  through Cloudflare.
- Both (two routes, same hostname, like `home-assistant`): public through Cloudflare, while
  tailnet devices resolve the name through AdGuard (Tailscale split DNS for `z7x.org`) and go
  straight to the internal gateway.

DNS records and the certificate are handled for you.

Always set `hostnames`. A route without one inherits the listener's `*.z7x.org`, and
external-dns would publish that wildcard. In AdGuard that breaks the whole cluster: lab DHCP
hands out search domains such as `k8s.int.z7x.org`, so `github.com` is first tried as
`github.com.k8s.int.z7x.org`, matches the wildcard, and resolves to the gateway. Routes that
really have no hostname (the HTTP→HTTPS redirects) carry `dns.z7x.org/publish: "false"`,
which both external-dns instances skip.

## Secrets

Put them in `*.sops.yaml` files next to the app and list them in its `kustomization.yaml`;
`.sops.yaml` at the repo root encrypts only `data`/`stringData`:

```sh
sops -e -i apps/<ns>/<app>/app/secret.sops.yaml
```

Flux decrypts with the `flux-system/sops-age` secret (the same age key as
`~/.config/sops/age/keys.txt` and `vault_sops_age_key` in the Ansible vault). The Cloudflare
token in `cert-manager-issuers` and `external-dns-cloudflare` is the vault's
`cloudflare_api_token`; if you rotate it, update both files.

## Logins

You sign in with a passkey through Pocket ID (`https://id.z7x.org`, `apps/auth/pocket-id`):

- Grafana, Proxmox (realm `pocket-id`, Ansible `pve_oidc`), Jellyfin in the browser, Tracearr, Bindery,
  the Flux web UI and Home Assistant (hass-oidc-auth, Ansible `homeassistant`) have their own
  "Sign in with Pocket ID".
- The rest of the internal apps have no SSO of their own, so Envoy's OIDC filter sits in front of
  them (`apps/network/lab-sso`) and their own logins are off: the *arrs, Bazarr, SABnzbd,
  Cleanuparr, qBittorrent, Unpackerr, Tdarr, Dispatcharr (the route asserts the user, see "Media
  stack"), Uptime Kuma's admin UI (`status.z7x.org`), Wizarr's admin UI (`invite.z7x.org`),
  Jellyball (the route sends its login, see "Media stack") and the start page. Their pods
  only take traffic from the gateway, their own namespace, `status` and `observability`
  (CiliumNetworkPolicy `lab-sso-ingress`), so going to a pod directly can't skip the passkey.
  In-cluster callers keep using API keys; through the gateway every request needs the passkey
  session, so phone apps that call `sonarr.z7x.org/api` directly won't get through.
- The lab's own apps let in only Pocket ID's `lab-admins` group. `../scripts/pocket-id.py` owns
  the groups, the owner account, the OIDC clients and their secrets
  (`vault_pocket_id_<client>_secret`, copied into the sops Secrets that need them; commit what it
  lists). `--link` prints a one-time sign-in link (30 minutes) for adding a passkey on a new
  device or after losing one.
- Friends' groups, each listing what it opens:

  | Group | Opens |
  |---|---|
  | `media` | Jellyfin (every library, no admin) and the Requests tile; Seerr itself signs in with Jellyfin (Quick Connect for Pocket ID users, who have no Jellyfin password) |
  | `media-video` | Jellyfin (Movies, Shows, Anime, Anime Movies) and Requests. Use **instead of** `media`, since library grants add up. Set the user's rating limit and unrated blocks in Jellyfin separately. |
  | `live-tv` | Live TV in Jellyfin, on top of either media group |
  | `books` | Bindery (as a requester) and Audiobookshelf |

  `scripts/pocket-id.py --add-user leah --groups media,live-tv,books` creates the account (or
  sets an existing one's groups to exactly these) and prints a one-use sign-in link, good for 7
  days, for adding a passkey; run it again for a new link. It's the only way in: sign-ups are off
  and nobody can rename their own account (`ALLOW_USER_SIGNUPS: disabled`,
  `ALLOW_OWN_ACCOUNT_EDIT: "false"`), because Jellyfin and Audiobookshelf link a Pocket ID login
  to their existing account with the same username. Give a friend who already has a Wizarr
  account that username and both ways in reach the same account. Jellyfin's SSO plugin re-applies
  admin, libraries and Live TV from the groups on every Pocket ID login.
- Signing in at `id.z7x.org` lands on **My Apps** (`HOME_PAGE_URL: /settings/apps`): a tile for
  every client whose `launchURL` one of your groups may open. An app shows up there only once it
  has a client in `scripts/pocket-id.py` (Seerr's `seerr` client is only that tile).
- The sign-in pages carry the Homelab theme, in two parts. `apps/auth/pocket-id/branding/` holds
  the images: the animated orbit of the lab's apps (the right-hand panel), the rack logo, the
  favicon and a logo per OIDC client. `branding/build.py` builds them from `branding/icons/`, and
  `scripts/pocket-id.py` uploads any that changed. The CSS is `app/theme/lab.css` plus its fonts;
  Caddy serves it at `id.z7x.org/_lab/`, and Envoy's Lua filter (`app/envoyextensionpolicy.yaml`)
  links it into every Pocket ID page. The CSS targets Pocket ID's own class names, so open
  `/login` after each Pocket ID bump. A rule that no longer matches leaves stock Pocket ID
  styling for that element.

`../scripts/lab-logins.py` keeps the apps' own logins off (`--check` only reports), and keeps the
shared login, `admin` and `vault_lab_admin_password`, on the accounts that still have a job:
qBittorrent's (anything outside the pod network), Grafana's local admin (break-glass next to
Pocket ID, and the Git Sync job's), and the Kuma and Cleanuparr accounts the script
changes their settings with. It keeps qBittorrent's hash in `gluetun-secret`, Kuma's seed login
and Grafana's admin secret in step.

```sh
scripts/lab-logins.py        # apply; commit the files it lists
# rotate: the current password, then the new one
scripts/vault-set.py vault_lab_admin_previous_password vault_lab_admin_password && scripts/lab-logins.py
```

Not shared, on purpose: AdGuard (`admin` / `vault_adguard_password`; external-dns, the DoT cert
push, its exporter, Homepage and the Fire TV app all log in with it), OPNsense `root`
(`vault_opnsense_root_password`) and Proxmox `root@pam` (recovery accounts), and the personal
or GitHub logins of Jellyfin, Seerr (signs in with Jellyfin), Home Assistant and Cabotage, and
Audiobookshelf's admin `jacob` (`vault_audiobookshelf_password`, generated; it's a public login).

`../scripts/bw-sync.py` puts all of them, plus AdGuard and OPNsense, into Bitwarden's **Homelab**
folder (one item per app with its URLs, so the extension autofills), copied from the vault; a
re-run only rewrites items that differ. Re-run it after any password change (`bw` is in `~/.local/bin`):

```fish
bw login                               # once
set -x BW_SESSION (bw unlock --raw)    # per shell
scripts/bw-sync.py
```

## Jellyfin SSO

`apps/media/jellyfin/app` installs
[K0lin/jellyfin-plugin-sso](https://github.com/K0lin/jellyfin-plugin-sso) (the maintained fork of
the archived `9p4/jellyfin-plugin-sso`; its `>= 5.1` releases target Jellyfin `>= 12.0`, matching
the server here) and configures a `pocket-id` OpenID provider: endpoint `https://id.z7x.org`,
client id `jellyfin` (secret `vault_pocket_id_jellyfin_secret`, provisioned by
`scripts/pocket-id.py`), scopes `openid profile email groups`, RBAC on (`RoleClaim: groups`):
`lab-admins` (Jellyfin admins) and `media` get all libraries, `media-video` gets the four video
libraries, and Live TV is on only for `lab-admins` and `live-tv`. Re-run `jellyfin-sso-install`
after adding or recreating libraries to refresh the IDs. The plugin re-applies grants on every Pocket ID
login and lands it in the Jellyfin account with the same username (creating one with no usable
password otherwise); `install-sso.py` never touches its record of which login is which account
(`CanonicalLinks`). The `jellyfin-sso`
Secret and `jellyfin-sso-install` Job do the work: add the plugin repository, install the plugin,
restart Jellyfin to load it, PUT its configuration, and add a "Sign in with Pocket ID" button to
the login page (`Settings > General > Branding`'s `LoginDisclaimer`/`CustomCss`, merged in rather
than overwritten). Local accounts and Quick Connect (the only sign-in path for apps/TVs; the
plugin is web-browser only) keep working untouched: someone with only a Pocket ID login signs in
on a TV or phone app by approving its Quick Connect code from the browser, and in Seerr the same
way.

The Job needs a Jellyfin admin API key, which has no default -- create one in Jellyfin's
**Dashboard > API Keys**, then:

```sh
scripts/vault-set.py vault_jellyfin_api_key   # hidden prompt
scripts/jellyfin-sso-key.py                   # pushes it into secret.sops.yaml, commit the result
```

Flux re-applies the (otherwise immutable) Job on every script or Secret change because
`jellyfin`'s `ks.yaml` sets `force: true`. Re-run the Job manually with `kubectl -n media delete
job jellyfin-sso-install` if you change the provider config and want it reconciled sooner than the
next Flux apply.

## Jellyfin plugins and theme

The `jellyfin-plugins` Job (`apps/media/jellyfin/app/plugins.py`; it shares `jellyfin_api.py`
with the SSO Job) installs Home Subtitles and, from their repositories' Jellyfin 12 builds, Fanart,
Intro Skipper, InPlayerEpisodePreview (episode list in the player), File Transformation + Media
Bar, JavaScript Injector + Jellyfin Enhanced. TMDb ships with Jellyfin. It then restarts Jellyfin
once to load what's new. Editor's Choice is uninstalled (its banner stacked on Media Bar's;
`REMOVED_PLUGINS`). Through the JavaScript Injector it adds
KefinTweaks and jf-avatars, and at the top of the branding Custom CSS a marked block importing
ElegantFin, its Media Bar add-on and the `elegantfin-jf12` companion sheet for Jellyfin 12's
Modern layout. Every web script and stylesheet is pinned to a release tag in `plugins.py`; bump
them there. Jellyfin Enhanced shows Seerr results in Jellyfin's search and can request from
there: server-side it calls `seerr.media.svc.cluster.local:5055` with Seerr's API key
(`SEERR_API_KEY` in `app/plugins-secret.sops.yaml`, copied from Seerr's `settings.json`), and
links point at `https://requests.z7x.org`.

[Moonbase](https://github.com/Moonfin-Client/Plugin/wiki/Seerr-Setup) connects Moonfin apps to
the same internal Seerr address. Import the Jellyfin user in Seerr or sign in once at
`requests.z7x.org`, then use **Settings > Integrations > Seerr > Jellyfin** in Moonfin with
that user's login, not an admin key. Grant **Request** without **Auto-approve** for moderated
requests. Moonbase needs a TMDB v3 API key to check parental ratings; without one, users with
a rating limit see no Seerr titles. Set it in **Dashboard > Plugins > Moonbase > Integrations**
or run `scripts/vault-set.py vault_tmdb_api_key` and `scripts/media-secrets.py` and commit the
updated secret and Job. This filter applies to Moonbase, not the standalone Seerr website.

The libraries are Movies, Shows, Music, Anime and Anime
Movies. Bazarr supplies automatic English subtitles. For manual in-player downloads the
Home Subtitles plugin uses an OpenSubtitles.com consumer key, not an account password.
The anonymous quota is small (five downloads per day). Plugin updates wait for one minute
without playback, including paused streams, before restarting Jellyfin.

```sh
scripts/vault-set.py vault_opensubtitles_api_key
scripts/media-secrets.py                                                         # commit what it lists
```

Branding (`app/branding/`): the header logo (a lit 35mm film gate and HOMENET, Antonio outlined
to paths, `logo.svg`) replaces Jellyfin's mark and server name through the same Custom CSS block,
and the splash screen (`splash.webp`, the view from a projection booth, rendered from the WebGL
shader in `splash.html`) is the backdrop behind the login and server pages, in the browser and
the official TV app (Wholphin doesn't show it). Change either, run `branding/build.py`, commit;
the Job uploads a new splash when its hash differs from the one recorded in the CSS block. The
same block gives buttons an amber keyboard-focus ring (ElegantFin leaves `outline-style` unset,
so focused buttons showed nothing).

Not installed: Artisan Jelly (built against Jellyfin 10.10, doesn't load on 12). The plugins, scripts
and theme only change the web client and the mobile apps that render it; Wholphin on the Fire TV
draws its own UI.

**Hardware transcoding.** Jellyfin transcodes on hnhv01's Intel UHD 630 with QuickSync. The iGPU
(`0000:00:02.0`) is passed through to hnk8s05: `ansible/roles/pve_gpu` binds it to `vfio-pci` on
the host, the `hostpci` field on hnk8s05's `k8s_nodes` entry adds it to the VM, and the Talos
schematic carries the `i915` and `intel-ucode` extensions. Intel's GPU device plugin
(`apps/kube-system/intel-gpu-plugin`, pinned to hnk8s05 by hostname, 4 shares) advertises
`gpu.intel.com/i915`. Jellyfin requests one, which also keeps it on hnk8s05. `plugins.py` sets
QSV with VAAPI decoding (H.264, HEVC 8/10-bit, VP9, VC-1, MPEG-2), HEVC encoding and VPP HDR
tone mapping. The low-power encoders stay off because no GuC/HuC firmware loads. Measured on a
4K Dolby Vision/HDR10 episode transcoded to 720p H.264: 5.5x realtime at 0.8 CPU, against 0.8x
at 2.7 CPUs in software. `ansible-playbook playbooks/site.yml --tags gpu` applies `pve_gpu`. The
binding survives a reboot without that run: `i915` is blacklisted in the initramfs of every
installed kernel, and Proxmox hands the card to `vfio-pci` when VM 205 starts (`onboot: 1`).

## Storage

`apps/storage/`: [proxmox-csi-plugin](https://github.com/sergelogvinov/proxmox-csi-plugin)
(`csi-proxmox` namespace, chart `oci://ghcr.io/sergelogvinov/charts/proxmox-csi-plugin`)
provisions Proxmox VM disks as PersistentVolumes -- no storage daemon runs in-cluster, the data
sits on whichever Proxmox node the volume lands on.

- **StorageClasses:** `proxmox-vmdata` (default; Proxmox storage `vmdata`, each host's SATA ZFS
  mirror) and `proxmox-fast` (Proxmox storage `fast`, each host's single NVMe ZFS pool). Both are
  RWO, `WaitForFirstConsumer`, `ext4`, and both pools are local to their host: the first pod to
  use a PVC picks a node, the plugin allocates the disk on that node's host, and the PV's
  `topology.kubernetes.io/zone` node affinity pins every future pod for that PVC to nodes on the
  same Proxmox host. Moving a volume to another host means copying the data (as was done for
  Jellyfin's config).
- **`fast` is etcd's.** The control-plane VMs' system disks (etcd's WAL) are the only heavy users
  of the NVMe pools; the only other tenant is the nightly vzdump target (`fast/backups`, ~4G at
  02:30, `ansible/roles/pve_backup`). Put app volumes on `proxmox-vmdata`, and Ansible puts worker VM disks
  there too (`talos_worker_storage`). On 2026-11-04, Prometheus/Mimir/Loki compactions and a new
  worker's image pulls on `fast` pushed etcd's fdatasync on hnk8s01 to 8s and forced leader
  elections, so those volumes were moved to `vmdata` with `zfs send | zfs recv` and rebound to
  static PVs. `proxmox-fast` still exists, but nothing uses it.
- **Credentials:** `ansible/roles/pve_csi` creates a `kubernetes-csi@pve` Proxmox user, a `CSI`
  role (`VM.Audit VM.Config.Disk Datastore.Allocate Datastore.AllocateSpace Datastore.Audit`) and
  an API token, then writes the token straight into `app/secret.sops.yaml` (never printed, never
  touches the Ansible vault). If that file is ever missing, the role rotates the token (Proxmox
  only shows a token's secret once) rather than failing.
- **Topology labels:** `ansible/roles/talos`'s `machine.yaml.j2` sets
  `topology.kubernetes.io/region` (the Proxmox cluster name, `homelab`) and
  `topology.kubernetes.io/zone` (the Proxmox node each Talos VM runs on, `k8s_nodes[].host`) via
  `KubeNodeConfig`. Every node that can run CSI-backed pods needs both labels.
- **Control planes are a last resort for apps.** Talos gives hnk8s01-03 a
  `node-role.kubernetes.io/control-plane:PreferNoSchedule` taint (`machine.yaml.j2`), so new pods
  go to the workers first and only spill onto control planes when the workers are full. This
  came after 2026-11-03, when Jellyfin plus Dispatcharr ran hnk8s03 out of memory and every
  apiserver restarted. The rebalance also moved cabotage's Redis and Alertmanager to zone hnhv01
  (`kubectl_manifest.redis_zone_pin` in `terraform/cabotage`, `alertmanagerSpec.nodeSelector`).
  Still on control planes on purpose: coredns, cilium-operator, the Envoy gateways and Flux
  (spread for HA); Dispatcharr (its anti-affinity keeps it off Jellyfin's node, and its volume
  is on hnhv01); and cabotage's single Postgres. hnk8s05 is now at about 98% of its CPU
  requested, so it is the next limit.
- **VM requirements:** `VirtIO SCSI single` controller (already the Talos VM default) and disk
  hotplug, which Proxmox enables by default (`hotplug: network,disk,usb` unless overridden) --
  nothing extra to set.
- **Media is separate:** `/media` is one static SMB volume (`csi-driver-smb`, PVC `media`) on
  the Windows desktop, not a Proxmox CSI StorageClass -- see below.

### Media share (desktop)

The media tree lives on `hnwjacob01`'s 8 TB HDD (`D:\media`, share `media`), mounted by every
media app at `/media` through PVC `media` (`apps/media/media-share`: a static
`smb.csi.k8s.io` PV with `MEDIA_SMB_SOURCE` from `cluster-settings.yaml`; driver in
`apps/storage/csi-driver-smb`). The desktop is on the house LAN, so cluster traffic reaches it
through OPNsense's WAN VIP: a Windows firewall rule (`HomelabMediaSMB`) admits TCP 445 from
`192.168.1.189` only, on any profile (the Ethernet adapter stays Public). The share's only
account is a local, SMB-only `media` user hidden from sign-in; its password is in
`apps/media/media-share/app/secret.sops.yaml`.

- **Layout:** TRaSH-style single tree so downloads and the library hardlink instead of copy:
  `/media/{downloads/{torrents,usenet}/{movies,tv,music,books},library/...}`. Hardlinks and
  renames across `downloads` -> `library` work over SMB 3.1.1 (checked 2026-12-13); mounted
  `uid=1000,gid=1000,noperm,noserverino,mfsymlinks`, `soft`.
- **Throughput:** the desktop's 1 GbE link, ~104 MB/s writes.
- **Availability:** when the desktop is off, rebooting or updating, every media app loses
  `/media` (soft mount: I/O errors, not hangs) until it's back.
- **Backups:** none -- media, single disk, same as before.

## Media stack

`apps/media/`: Jellyfin, Seerr (the project formerly called Jellyseerr), Sonarr, Radarr,
Lidarr, Prowlarr, Bazarr, [Bindery](https://github.com/vavallee/bindery) (Readarr replacement),
qBittorrent+gluetun, SABnzbd, Recyclarr, Unpackerr, FlareSolverr, Cleanuparr and
[Dispatcharr](https://github.com/Dispatcharr/Dispatcharr) (live TV) and
[Jellyball](https://github.com/DarthBitBeard/Jellyball) (live sports). One shared
`app-template` OCIRepository (`apps/media/app-template`) is the chart source for every
HelmRelease here.

- **Why Bindery, not Chaptarr/Bookshelf/LazyLibrarian:** Readarr is retired. Bindery is a single
  Go binary with no single point of failure for metadata (OpenLibrary first, Google
  Books/Hardcover/DNB/Audnex/Audible behind it), imports a dead `readarr.db` directly, and ships
  frequent releases (v1.46.1 as of 2026-11-01). Chaptarr (a Readarr fork) is also active but
  still beta with its own incompatible metadata pipeline; Bookshelf needs separate instances for
  ebooks and audiobooks; LazyLibrarian's GitHub mirror is stale (the live project is on GitLab).
- **Companions kept:** Recyclarr (TRaSH Guides quality profiles synced into Sonarr/Radarr by a
  CronJob, YAML in git -- chosen over Profilarr, which is a stateful GUI app with no clean
  GitOps story), Unpackerr (extracts rar/zip downloads for Sonarr/Radarr/Lidarr), FlareSolverr
  (Cloudflare/DDoS-Guard challenge solver for Prowlarr indexers that need it -- still actively
  released, kept over Byparr), Cleanuparr (removes stalled/blocked downloads, the maintained
  successor to Decluttarr).
- **[Tdarr](https://tdarr.z7x.org)** scans Movies, TV, Anime and Anime Movies hourly and holds
  new files for an hour. One low-priority CPU worker starts jobs between 01:00 and 07:00 Chicago
  time. For each language with DTS or TrueHD but no AC3, EAC3 or AAC main track, it appends a
  Dolby Digital alternative (up to 5.1). Select the **Compatibility** track if a TV is silent.
  Video, existing audio, subtitles and chapters stay in the file. Before replacing a file, Tdarr
  keeps the original at the matching path under `/media/tdarr/originals` on the same share.
  These originals take up space after replacement and are not in the config backup. To roll back,
  pause the library in Tdarr, restore the original to `/media/library`, then rescan Jellyfin.
  Processing pauses below 250 GB free. Do not enable the stock HEVC plugin stack.
- **[Tracearr](https://tracearr.z7x.org)** shows Jellyfin playback, clients and transcode
  decisions. Choose **Pocket ID** to sign in. Both the gateway and Tracearr's own OIDC client
  require `lab-admins`. Keep the owner's Tracearr email identical to the Pocket ID email.
  For recovery behind the gateway, use `/login?all` with `jacob` and `vault_tracearr_password`
  (`Homelab: Tracearr` after `scripts/bw-sync.py`).
- **Skipped:** Profilarr (overlaps with Recyclarr, GUI-only config), Huntarr (automatic
  missing/upgrade searching -- the user drives searches manually here), Byparr/Trawl (FlareSolverr
  itself is still maintained), Swaparr (bundled with Huntarr, narrower than Cleanuparr), Ombi
  (superseded by Seerr), Organizr/Homarr-style dashboards (the lab-wide start page is Homepage,
  `apps/status/homepage`).
- **API keys:** `apps/media/arr-api-keys` holds one `arr-api-keys` Secret with pre-generated keys for
  Sonarr/Radarr/Lidarr/Prowlarr, injected via `<APP>__AUTH__APIKEY` env vars (the Servarr config
  override convention) so Recyclarr and Unpackerr already know them, plus SABnzbd's (its image
  writes `SABNZBD__API_KEY` into `sabnzbd.ini` on start). Bazarr has no such env override; its
  setup Job reads the key Bazarr generated from its PVC instead. Only the Jellyfin admin account
  is still a manual step.
- **Seerr:** Jellyfin at `jellyfin.media.svc.cluster.local:8096` (external `https://media.z7x.org`),
  Movies, Shows and the anime libraries enabled, Radarr/Sonarr as default servers with the
  2160p-first profiles and `/media/library/{movies,tv}`. Sign-in is Jellyfin only
  (`main.localLogin` off; first sign-in creates the Seerr user). Anime series go to Sonarr's
  `[Anime] Remux-1080p` profile in `/media/library/anime`; anime movies follow an Override Rule
  (genre Animation plus TMDb's "anime" keyword) to the same profile in Radarr and
  `/media/library/anime-movies`. The `seerr-setup` Job (`app/setup.py`) keeps all of that in
  step through Seerr's API, looking up profile and library ids by name. Its API key is preset
  (`API_KEY` env from the `jellyfin-plugins` secret's `SEERR_API_KEY`, which Jellyfin Enhanced
  uses too), so it's the same after a rebuild. One manual step on a fresh install: sign in once
  with Jellyfin on `requests.z7x.org` so Seerr has an owner. Until then the Job skips with a
  message, and you re-run it afterwards (`kubectl -n media delete job seerr-setup && flux
  reconcile ks seerr`).
- **Movie Collections (`collections.z7x.org`):** On the lab network or tailnet, sign in with
  a `lab-admins` passkey. Search TMDB collections, filter by genre or library status, or
  browse by the popularity of each collection’s most popular movie. The catalogue fills
  in gradually; opening a collection refreshes its availability from Seerr.
  **Request missing** submits the listed missing movies to Seerr in one click. It skips
  existing, pending and blocked titles. Search `MCU` for the Marvel Cinematic Universe
  across franchises in release order (released films tagged MCU, at least 90 minutes).
  Individual series like Iron Man remain available separately.
- **Wizarr (`invite.z7x.org`):** invite links for Jellyfin and Audiobookshelf. Create one on the
  admin page (internal gateway, Pocket ID; Wizarr's own login is off, `DISABLE_BUILTIN_AUTH`) and
  paste it into Discord or a text: `/j/<code>`, `/join` and the onboarding wizard are open on both
  gateways, nothing else of Wizarr is routed from the internet (`app/httproute.yaml`). Accepting
  creates a Jellyfin account (Movies, Shows, Music, Anime, Anime Movies) and ends on Seerr and
  Discord steps; new Jellyfin users can sign in to Seerr and request. The `wizarr-setup` Job
  (`app/setup.py`) sets everything through Wizarr's own admin forms, because its REST API is
  read-only. It completes `/setup` on a fresh install with a random, unrecorded password (the
  built-in login is off; `recovery_tool.py` resets it). It also sets the HomeNet Jellyfin server
  (`jellyfin.media.svc.cluster.local:8096`, external `https://media.z7x.org`, the `jellyfin-sso`
  Secret's API key, those five libraries), the HomeNet Books Audiobookshelf server (Audiobooks and
  Ebooks, downloads allowed so friends can listen offline; its API key is minted by the Job when
  Wizarr has none that works) and the "Automatic requests" and "Discord community" wizard steps.
  Tick both servers when creating an invite to give someone Jellyfin and Audiobookshelf with one
  username and password. "Allow downloads" is one setting per invite, not per server (the
  dialog's toggles share a field): on (the dialog's default once Audiobookshelf is ticked) makes a
  full Audiobookshelf user who can download and also lets them download from Jellyfin; off makes
  an Audiobookshelf guest, who can't change their password or see their listening history.
  Deleting someone in Wizarr's Users page removes one server's account per row (each server is
  its own row). Wizarr has no Discord bot; the Discord step is the server's widget, which
  stays blank until Server Settings > Engagement > Server Widget is enabled in Discord.
- **Books (`apps/media/bindery`, `bindery.z7x.org`):** one Bindery for ebooks and audiobooks (new
  authors default to both): roots `/media/library/books` and `/media/library/audiobooks`, SABnzbd
  and qBittorrent with category `books`, E-Book profile epub first, Audiobook profile m4b first.
  Bindery isn't a Prowlarr sync target; instead it registers Prowlarr and pulls its indexers
  itself. It's on both gateways so friends can ask for books: auth mode `enabled`, password
  logins off, and "Pocket ID" (client `bindery`) the only way in. A new account is a
  **requester** (`BINDERY_OIDC_DEFAULT_ROLE`): it can browse the library's titles, search, request
  a book or an author and follow the request, but can't grab, download, use OPDS or see settings.
  Requests wait under Requests for an admin to approve (or tick Auto-approve for that friend on
  the Users page). `lab-admins` members are made admin on every login
  (`BINDERY_OIDC_ADMIN_GROUP`). Friends in the `books` group sign in at `bindery.z7x.org`. The
  `bindery-setup` Job
  (`app/setup.py`) sets all of it, the Pocket ID provider and the auth mode included, with the
  instance API key (`vault_bindery_api_key` into the `bindery` Secret via
  `scripts/media-secrets.py`; it also seeds a fresh install). The Audiobookshelf setup Job uses the
  same key. Break-glass: `kubectl -n media port-forward svc/bindery 8787` and the API key.
- **Reading and listening (`apps/media/audiobookshelf`, `books.z7x.org`):** Audiobookshelf serves
  what Bindery downloads, on both gateways, so friends use it from anywhere: the web app, its
  Android app, and on iPhone SoundLeaf (free, offline downloads, an ebook reader), ShelfPlayer,
  Plappa or Morrow (the official iOS app is a full
  TestFlight beta). It mounts `/media` read-only and has two libraries, Audiobooks
  (`/media/library/audiobooks`, audiobooks only) and Ebooks (`/media/library/books`). Its folder
  watcher can't see files written by another NFS client, so it's off and both libraries rescan
  every 30 minutes; Bindery also triggers an Audiobooks scan right after each audiobook import
  (Bindery's Audiobookshelf integration only does that for audiobooks). Friends sign in with the
  password from their Wizarr invite, or with "Sign in with Pocket ID" if they're in the `books`
  group (client `audiobookshelf` in `../scripts/pocket-id.py`): a login is matched to the account
  with the same username (Pocket ID's `jacob` is the root user) and anyone without one gets a
  regular account. The `jacob` password (`vault_audiobookshelf_password`,
  Bitwarden "Homelab: Audiobookshelf") is the break-glass login and the setup Jobs' own. Its admin
  pages share the app's paths, so unlike Wizarr's they can't be kept off the internet. The
  `audiobookshelf-setup` Job (`app/setup.py`) creates that admin on a fresh install and keeps the
  libraries, its own nightly backup (03:00, keep 3), the Pocket ID settings and Bindery's link
  (URL, Audiobooks library, an API key it mints when Bindery has none that works) in step through
  Audiobookshelf's API. It also sets Settings > Email for Send to Kindle: Resend's SMTP relay,
  from `books@mail.z7x.org` (domain verified in Resend, its DNS records in
  `ansible/roles/cloudflare_cache_rules`), with Resend's `audiobookshelf` key (sending only, that
  domain only; `vault_resend_smtp_key`). `vault_resend_api_key` (full access) stays on the
  workstation. Kindle addresses go in by hand under E-Reader Devices, and each Kindle owner adds
  `books@mail.z7x.org` to Amazon's Approved Personal Document E-mail List.
- **Anime:** separate Jellyfin libraries (Anime, Anime Movies) on their own Sonarr/Radarr root
  folders. Recyclarr syncs TRaSH's `[Anime] Remux-1080p` profile to both apps (TRaSH has no
  2160p anime profile), and Sonarr's copy scores Anime Dual Audio +2000, more than the whole tier
  spread, so an English dub always wins but a subbed-only release still downloads when no dub
  exists. `media-config` adds the root folders; `jellyfin-plugins` adds the libraries.
- **Music quality (Lidarr):** TRaSH has no Lidarr guide (it points to the Servarr wiki) and
  Recyclarr doesn't do Lidarr, so `media-config` sets the wiki's FLAC-first setup itself. The
  profile "Lossless + High-Bitrate Fallback" allows only lossless and V0/320 lossy, with the cutoff
  at lossless, so an MP3-320 grab keeps upgrading until a FLAC release appears. It's the music root
  folder's default. Custom formats score CD +10, Lossless +10, WEB +5 and Vinyl -10000 (vinyl rips
  are effectively never taken). FLAC size limits filter out single-file CUE rips, and track
  renaming is on (Artist/Album (Year)/Track).
- **Patch (`apps/media/discord-music`):** [Elite Music](https://github.com/ThatGuyJacobee/Elite-Music/releases/tag/v1.10.2)
  joins your voice channel. `/play music:<Spotify track URL>` looks up the song, tries Jellyfin
  first, then YouTube. It doesn't stream Spotify audio or need a Spotify login. The fallback
  can miss or pick another recording. For a YouTube Mix link, `/play` queues only the
  selected video. Regular playlist links still queue the playlist.
  `/jellyfin play music:<title>` searches only your library
  (tracks, albums and playlists).
  - **Downloads:** Create one ordinary **Media Curator** role in each participating Discord
    server and assign it to trusted members. It needs no Discord permissions. Only servers
    listed in `PATCH_MEDIA_GUILDS` can use these commands. Patch checks the role again at
    confirmation. No Pocket ID, Jellyfin or download-service login is required for requests.
    Select a match in the private reply and press **Request download**.
    Each Discord user has separate rolling 30-minute limits across servers:
    `/request movie` (1 movie), `/request tv` (2 individual seasons), `/request book`
    (2 books, audiobook by default or choose ebook), and `/request song` (5 songs).
    A slot opens 30 minutes after each request. Searches, cancellations, existing titles and
    known failures don't use a slot. If the downloader doesn't respond, Patch holds the slot
    until it expires to prevent duplicate submissions.
    Seerr sends movies and shows to Radarr and Sonarr. Bindery searches for the selected book
    format. Lidarr downloads releases, so check the single or album before confirming a song.
    A request is not instant playback. After import, use `/watch`, `/jellyfin play` or
    `/audiobook play`. Read ebooks in Audiobookshelf.
  - **Audiobooks:** Join voice and use `/audiobook play title:` to pick a book by title
    or author. Media Curators can queue it alongside music. Multi-file books play in
    order; use `/pause`, `/seek` and `/stop` as for music. Playback does not cost a
    download slot or update anyone’s personal Audiobookshelf progress. Newly imported
    audiobooks appear in Patch within ten minutes.
  - **Weekend movie night (SideQuest):** In **Events**, press **Nominate a movie** to search
    the catalog, including titles outside Jellyfin. One pick per member, ten distinct picks
    per ballot. Nominations open Monday at 9 AM Central and close Tuesday at 6 PM.
    Vote for a movie and every time you can attend (Friday through Sunday, 6, 8 or 10 PM
    Central). At 6 PM Wednesday the most popular movie and time win. Ties go to the first
    listed option. Both polls need votes. Patch requests the winner through Seerr if needed.
    Mark **Interested** on the scheduled Discord event to get the reminder. At showtime
    join the voice channel and press **Watch Together**. Discord requires a click to launch.
    Patch needs **Send Polls**, **Create Events**, **Manage Channels**, and permission to
    post in Events and voice chat.
  - For YouTube, run `/watch youtube url:<link>` in your voice channel's chat. Everyone
    clicks **Watch Together** and opens their own private link within two minutes.
    Stay in voice while watching in the browser. No Jellyfin account required.
    Anyone can pause, resume, seek or add another video with the same command.
    The host can skip to the next video or end the room. If the host leaves for
    45 seconds, another viewer takes over. YouTube must allow embedded playback.

  `/watch movie` and `/watch tv` post an invite to the current channel without sending a ping.
  Pick a title from the suggestions and, for TV, enter the season and episode (season 0 for
  specials). Everyone uses the same player. Discord carries
  voice. Titles and posters are visible to everyone with access to that channel.
  - **Patch Cinema** (default in your voice channel's chat): click **Watch Together** to launch
    the Discord Activity. The invite updates in place with the current title, playback state,
    elapsed minutes and Cinema viewer count. People just sitting in voice don't count.
    A **Media Curator** presses **Start screening**. No code or Jellyfin account is needed, and
    the server owner doesn't have to be there. Patch hosts with its own restricted Jellyfin user,
    so the libraries granted to that user are the ones Curators can stream, and nothing is
    added to anyone's personal watch history. Only the servers in `PATCH_MEDIA_GUILDS` count.
    Without the role, choose **Host with Jellyfin** and approve the code in
    Jellyfin's profile menu under Quick Connect. Guests in that Activity join automatically
    without Jellyfin accounts. Anyone can press **Play** to resume from the room's paused
    position, even when guest pauses are off. Wait for an active vote to finish first.
    Only the host can seek, change episodes or end the screening.
    The movie keeps playing when the host leaves.
    Rejoin the same Activity with the same verified Discord account to regain the controls.
    If Patch is already open, choose **Join Activity** in the voice channel. If you just
    closed it, leave the new window open. Patch retries while the old session closes.
    If the host started without Discord verification, use **Resume hosting** in the sidebar
    after the original device disconnects and approve Quick Connect with the original Jellyfin
    account. When any host is away, a Media Curator can choose **Take over hosting** instead.
    **End screening** stops playback immediately. Otherwise the room closes after
    about 30 seconds without viewers. Volume and the details sidebar are local to each viewer.
    Open **Viewers & sync** to see who's watching. The host can check who is buffering,
    pause automatically when several viewers stall, or offer another viewer the host role.
    Media Curators take over right away. Anyone else needs to approve Quick Connect with an
    account that can play the title.
    Under **Watch party & queue**, search for a movie or show in the host's library.
    For a show, choose **Episodes**, pick a season and press **Suggest** beside an episode.
    Anyone can upvote a suggestion or send a reaction. The host can play a suggestion immediately, start a
    ready check or set an intermission timer. Anyone can end the break early.
    For movies, press **V** or use the vote button to pause for a 30-second vote.
    Anyone can start another round. If nobody votes, the previous pick stays queued.
    If you return as a guest, choose **Resume hosting to seek** on the timeline.
    Choose from up to three movies in the host's library. Change your pick before time runs out.
    If the movie was playing, it resumes after the vote. The winner plays when it ends.
    If nobody started a vote, Patch opens one at the end. Ties go to the first tied title
    on the ballot. Without votes, Patch leaves the next movie up to the host.
    Press **F** or double-click the video for fullscreen. If Discord blocks browser fullscreen,
    the video fills the Activity pane instead. Press **Esc** or use the same button to exit.
    If Discord can't decode the video, Patch switches that viewer to VP8/Vorbis at up to 480p.
    You can also switch **Compatibility mode** on or off in the sidebar without changing
    anyone else's stream. Hardware acceleration can stay off.
    The host can choose **Reload for everyone** to pick up a player update at the current
    position. Move the pointer or tap the video to bring back the playback controls.
    Use **CC** to choose subtitles or another audio track just for you.
    Patch remembers your English, English SDH or Off preference on this device.
    Open **Captions, sound & shortcuts** for text size, color, background and timing.
    You can boost dialogue or even out the volume. Picture-in-picture depends on your browser.
    Text subtitles load while you watch.
    Embedded text can take several minutes to appear the first time. Switching audio
    or picture-based subtitles briefly reloads only your video, not the room.
    **Recent activity** shows who paused, played or skipped and where in the video.
    Guests confirm before pausing everyone. Turn off **Let guests pause** to give
    only the host pause control. Space and K work like the playback button.
    Hosts can jump back or forward 10 seconds for everyone with the buttons beside Play
    or the left and right arrow keys. On a phone, double-tap the left or right edge.
    Patch plays the next available episode automatically. Anyone can cancel during
    the final 12 seconds. The host can turn autoplay off under **Chapters & autoplay**,
    where you can also jump to a chapter.
    Skip buttons need intro or credits markers. Timeline previews use Jellyfin Trickplay
    images when available.
    **Playback diagnostics** shows the resolution, buffer and dropped frames.
    Patch keeps the original video and audio when your device can play them.
    It converts incompatible tracks and burns in image subtitles when selected.
    If the original video is above 720p and the buffer runs out for four seconds or twice
    in 30 seconds, only that viewer switches to a lower-bitrate stream (up to 720p).
    Patch tries original quality again on the next title.
    The host can check the file, subtitles and first video segment in the sidebar.
    For room-wide issues, check [Patch Cinema in Grafana](https://grafana.z7x.org/d/patch-cinema-stream-diagnostics).
    Prometheus alerts on persistent buffering, missing reports and dropped or failed requests.
    Player deployments leave the room running. After a brief server restart the
    Activity reconnects to the saved position if a viewer returns and the host’s Jellyfin
    account still has access.
    If everyone disconnects, use the same **Watch Together** invite within six hours.
    Reconnect the host’s Jellyfin account and choose **Resume at** in the sidebar.
    Starting another title or choosing **End screening** discards the invite.
    The Jellyfin widget on `start.z7x.org` counts one stream per screening. Check
    the eye icon in Patch for the number of viewers.
    Patch shows the screening title in its bot presence across **all** its servers, or a
    count during simultaneous screenings. The Discord Activity name is still Patch.
    Voice channels show a media icon and `Streaming: <title>` for Cinema, music and
    audiobooks. Cinema takes priority in a shared channel. Grant Patch **Set Voice Channel Status** and
    **Manage Channels**. The [Patch invite](https://discord.com/oauth2/authorize?client_id=1585017970571354174&scope=bot%20applications.commands&permissions=281474979974160&integration_type=0)
    requests both server-wide. For narrower access, grant them only on screening channels.
    Discord requires the latter when the bot
    isn't connected to voice. Patch retries permission failures once a minute.
    This is a player inside Discord, not a Go Live stream. Unclaimed invites expire after
    ten minutes. In [Activity Settings](https://discord.com/developers/applications/1585017970571354174/embedded),
    enable Activities and select Web, iOS and Android under **Supported Platforms**.
    Map `/` to `cinema.z7x.org`. Enable Proxy Authentication when available. For automatic handoff
    on clients without signed requests, set `vault_discord_music_client_secret` to Patch’s
    OAuth2 client secret with `scripts/vault-set.py`, then run `scripts/media-secrets.py`.
    In Patch’s OAuth2 settings, add `https://127.0.0.1` under Redirects and save.
    Allow Discord’s `identify` scope on both devices. Patch checks the live Activity roster
    and never grants controls based on a display name.
    Members need Use Activities.
    Discord limits development builds to eligible testers until you distribute the Activity.
  - **Jellyfin Web** (default outside voice): open Jellyfin, select SyncPlay and choose the group named on
    the card. The movie or episode is queued and paused until someone presses play.
  - **Moonfin** (`player: Moonfin`): enter the code in Watch Parties. The first viewer takes over
    as host and starts playback. Moonbase can also notify viewers who opted into party alerts.
  - Web and Moonfin require individual Jellyfin accounts. Patch holds one unclaimed room per player for ten minutes, leaving when a viewer
    joins. After that the viewers own the room. Both kinds of room can be discoverable by
    other eligible users on the server; the Discord channel isn't an access control.
  1. Create a private [Discord application](https://discord.com/developers/applications) just for
     this bot. Enable Server Members and Message Content intents. Install it in your server with
     `bot` and `applications.commands`; grant View Channel, Send Messages, Embed Links, Attach
     Files, Read Message History, Connect and Speak in the channels you want it to use.
     Patch registers commands directly in each installed server at startup. Restart the deployment
     after adding another server. Members need Use Application Commands in the channel.
  2. In Jellyfin create a hidden, non-admin local `discord-music` user with a password, playback
     enabled and SyncPlay set to create and join groups. Grant Music, Movies, Shows, Anime and
     Anime Movies individually, with no live TV, downloads, deletion or control of other users.
     Keep Moonbase Watch Parties enabled. Patch never uses a server API key.
  3. From the repo root run `scripts/vault-set.py vault_discord_music_token vault_discord_music_jellyfin_password`
     (bot token, then Jellyfin password), then `scripts/media-secrets.py`. Commit the encrypted
     Secret. On rotations, restart `deploy/discord-music` in `media` after Flux syncs the Secret.
  4. Join a voice channel and try `/play` and `/jellyfin play`. `kubectl -n media logs deploy/discord-music`
     should show `Effective /play source order: jellyfin -> youtube`.
- **Subtitles (`apps/media/bazarr`):** the `bazarr-setup` Job (`app/setup.py`) connects Sonarr and
  Radarr and creates one "English" language profile. It is the default and is applied to
  everything already in the library. The minimum score is 85 for episodes and 80 for movies,
  with ffsubsync timing correction on. YIFY Subtitles, SubtitleCat and BSPlayer
  cover movies without embedded tracks. Bazarr also searches Subvault, Embedded Subtitles,
  Anime Tosho, Sous-Titres.eu and TVsubtitles. These searches run every six hours without
  using OpenSubtitles credits. Setup preserves extra providers added in the Bazarr UI.
  Every five minutes `bazarr-english-extract` checks for movies and episodes with
  embedded English text but no separate English subtitles. When nobody is playing
  video, it asks Bazarr to extract one track beside the video. It skips paused
  titles, forced-only tracks and bitmap subtitles. The next idle run refreshes
  Jellyfin for completed files. Choose **English – External** for fast playback.
  At 02:17 UTC, `bazarr-english-backfill`
  checks up to 20 remaining entries in **Wanted** for English subtitles on OpenSubtitles.
  It matches by IMDb ID and, for shows, season and episode. It skips forced-only
  and machine-translated tracks. It makes at most four download attempts per run,
  stopping when the provider reports one or fewer left so you can still request
  subtitles in Jellyfin. Both jobs read Bazarr's API key on Bazarr's node.
- **Cleanup (`apps/media/cleanuparr`):** the `cleanuparr-setup` Job (`app/setup.py`) connects
  Sonarr/Radarr/Lidarr, qBittorrent and SABnzbd. **Queue Cleaner:** 3 strikes for failed imports,
  errors, stalls, slow downloads or stuck metadata; then the download is removed, blocklisted and
  searched again. **Malware Blocker:** Cleanuparr's own Sonarr/Radarr blocklists (none exists for
  Lidarr). **Download Cleaner** (qBittorrent only): a completed torrent left with no hardlink in
  the library gets tagged `cleanuparr-unlinked` and is removed after an hour. Anything still in an
  arr's queue is skipped, and if an arr can't be reached the whole run does nothing. Torrents still
  sitting past their share limit after 24 h are removed too, as a backstop to the arrs' own
  Remove Completed. It tags rather than recategorizes, because a category change would make
  qBittorrent move the files. Both rules touch public torrents only: private-tracker ones
  (MyAnonamouse) stay available for seeding until manually removed.
- **Live sports (`apps/media/jellyball`, `jellyball.z7x.org`):**
  [Jellyball](https://github.com/DarthBitBeard/Jellyball) finds the games of the teams ticked in
  its dashboard (Channels & Streams > Sports Catalog > Apply Selected Teams; also always-live
  channels like ESPN and NFL RedZone) on several stream-aggregator sites and serves each channel
  as one continuous HLS stream, switching sources mid-game without a stall. Jellyfin reads it
  directly, as a tuner of its own next to Dispatcharr's (going through Dispatcharr would put a
  second proxy in front of that failover): the `jellyball-setup` Job (`app/setup.py`) adds the M3U
  tuner (`/playlist.m3u`) and an XMLTV guide (`/epg.xml`) limited to that tuner, and Jellyball
  asks Jellyfin for a guide refresh itself whenever its channels change. Team picks and settings
  live in its SQLite on the PVC. Its traffic leaves directly, not through gluetun: it only
  downloads. Sign-in: Jellyball only has Basic auth, which it won't turn off on a network bind,
  so behind the passkey check the route sends `admin:behind-lab-sso` (`DASHBOARD_PASSWORD`); the
  playback paths have no auth at all, and `lab-sso-ingress` keeps all but the gateway and the
  media/status/observability pods off the pod.
- **Live TV (`apps/media/dispatcharr`):** Dispatcharr (all-in-one image: its own Postgres and
  Redis on the `data` PVC) sits between the free playlists and Jellyfin. Its `dispatcharr-setup`
  Job (`app/setup.py`) loads the guides (`i.mjh.nz` for Pluto TV and Samsung TV Plus, Tubi's from
  the same generator as its playlist), then the playlists: Pluto TV US (a daily-generated
  playlist, since i.mjh.nz only publishes Pluto's guide now; groups News + Opinion, Local News,
  Sports as channels 100/200/300 up), Samsung TV Plus (News & Opinion, 400 up: ABC News Live, NBC
  News NOW, FOX Weather, AccuWeather...), Tubi (Local News 500, National News 520, Weather 540,
  Sports On Now 600) and iptv-org's English list (groups with a News or Sports category as
  1000/2000 up, geo-blocked entries and Pluto/Samsung relays filtered out; no guide, and plenty of
  its streams are dead -- hide those in Dispatcharr's UI). The services' Local News groups carry
  stations from every market; to keep only yours, put a regex for its stations (city, call
  signs) in the vault and push it: `scripts/vault-set.py vault_local_news_match`,
  `scripts/media-secrets.py`, commit. It lands in the SOPS secret (`LOCAL_NEWS_MATCH`), so the
  public repo never names the market. Dispatcharr refreshes the playlists on its own (12 h / 24 h)
  and keeps the channels in step. Networks carried by several sources (ABC News Live is on three)
  become one channel: `setup.py` keeps the best source first (Samsung TV Plus, then Pluto, Tubi,
  iptv-org) and attaches the others as fallback streams. The `dispatcharr-dedupe` CronJob re-runs
  it every 4 h, because a playlist refresh can recreate channels for streams it no longer
  sees. Streams go through
  Streamlink, which pulls one HLS rendition (the stock FFmpeg profile copies all of them). The
  Job then gives Jellyfin one M3U tuner (`/output/m3u`) and one XMLTV guide (`/output/epg`) at
  `dispatcharr.media.svc.cluster.local:9191`, with stream sharing on, and points recordings at
  `/media/recordings` (the default is the 10Gi config volume). Add or drop sources in `GUIDES` /
  `PLAYLISTS` in `setup.py`. Sign-in: the route sets `X-Lab-User: admin` behind the passkey check,
  and Dispatcharr's Reverse Proxy Auth trusts that header from the pod network
  (`DISPATCHARR_TRUSTED_PROXIES`). The `admin` account is the shared lab login
  (`app/secret.sops.yaml`, kept in step by `scripts/lab-logins.py`); its sign-in is rate limited
  to a few attempts a minute.
- **Download wiring (`apps/media/media-config`):** a Job (`app/configure.py`) puts TRaSH's SABnzbd
  settings in place (completed jobs in `/media/downloads/usenet/<category>`, in-progress in
  `.../usenet/incomplete`, categories movies/tv/music/books, the unwanted-extension blacklist
  that fails fake `.exe`/`.scr` releases) and the Newshosting server. SABnzbd defaults to 90% of
  the 1 Gbps line (900 Mbps, about 107.3 MiB/s); the queue slider is temporary. SABnzbd waits
  for downloads to finish before unpacking and pauses downloads during post-processing to avoid
  competing writes on the single HDD. A paused queue stays paused across restarts. qBittorrent's (save path
  `/media/downloads/torrents`, Automatic torrent management, the same four categories, and
  minimal seeding: stop at ratio 0.1 or 10 minutes, after which the arrs remove the torrent; it
  never queues a seeding torrent, since a queued one doesn't announce and a private tracker then
  counts no seed time). MyAnonamouse grabs override that per torrent: `bindery-setup` gives its
  indexer freeleech-only grabs and a seven-day fallback. Every minute the qBittorrent pod's
  `mam-upkeep` container removes all seed limits on private `books` torrents so they can keep
  earning upload credit and bonus points even when downloads are infrequent. The same
  container registers the VPN's exit IP with MAM's dynamic seedbox API whenever it changes; the
  VPN is pinned to AirVPN's New York servers, one network (AS11878), since the MAM session is
  locked to it. qBittorrent is held at 5.2.x because MAM doesn't allow 5.3 yet
  (`.github/renovate.json5`). In Sonarr/Radarr/Lidarr: both as download clients,
  `/media/library/<kind>` as root folder, and a Jellyfin connection that refreshes the library
  after imports. Prowlarr gets full-sync links to those three, for indexers tagged `arrs`:
  NZBFinder and Anime Tosho (`feed.animetosho.net`). MyAnonamouse (`MAM_ID`, English only, no
  VIP-only torrents) is untagged, for Bindery alone. Downloads and
  library share one filesystem, so imports never copy: usenet ones are moves, torrent ones
  hardlinks (a seeding torrent and its library file are the same blocks). It runs once per
  change of the script or of the credentials, which live in the vault:

  ```sh
  scripts/vault-set.py vault_newshosting_username vault_newshosting_password vault_nzbfinder_api_key
  scripts/media-secrets.py   # copies them into app/secret.sops.yaml, bumps the Job; commit both
  ```

- **Quality:** Recyclarr syncs 2160p-first profiles: Sonarr `WEB-2160p (Combined)`, Radarr `UHD
  Bluray + WEB` with Bluray/WEB 1080p added below the 2160p qualities as a fallback (upgraded to
  2160p when one appears), and TRaSH's Jellyfin naming for both.
- **Shared media volume:** every app that touches files mounts PVC `media` (the desktop's SMB
  share, `apps/media/media-share`, owned by Storage) at `/media`, TRaSH-style
  (`/media/downloads/...`, `/media/library/...`) so imports hardlink instead of copy.
- **qBittorrent + gluetun:** one Pod (`apps/media/gluetun-qbittorrent`), so the two containers
  share a network namespace -- gluetun owns it, firewalls it (kill switch: only the WireGuard
  tunnel, DNS, and the cluster's pod/service subnets get through) and qBittorrent rides inside
  with no network config of its own. AirVPN, static port forwarding: gluetun's
  `FIREWALL_VPN_INPUT_PORTS` and qBittorrent's `--torrenting-port` both read the same
  `FORWARDED_PORT` secret key, so they can't drift apart. The WireGuard key, preshared key,
  address and port come from `vault_vpn_*` in the Ansible vault (the forwarded port is AirVPN
  Client Area → Ports; the rest is the Config Generator's Linux/WireGuard `.conf`). Rotating them
  means updating the vault and `sops kubernetes/apps/media/gluetun-qbittorrent/app/secret.sops.yaml`.
- **Node pinning:** config PVCs use `proxmox-vmdata` (RWO, `WaitForFirstConsumer`). The first pod
  for each app picks a node, Proxmox CSI provisions the volume on that node's local ZFS pool, and
  the resulting PV's node affinity pins every future pod for that app to the same node -- there's
  no cross-node migration for these volumes.
- **Cloudflare cache bypass:** `media.z7x.org` streams video through the Cloudflare tunnel, and
  Cloudflare caches `.mp4`/`.mkv` etc. by default, which risks violating its ToS for video
  delivery. `cloudflare_api_token` was granted `Zone > Cache Rules > Edit`, and
  `ansible/roles/cloudflare_cache_rules` (`ansible-playbook playbooks/site.yml --tags cloudflare`)
  idempotently manages bypass-cache rules for `media.z7x.org` and `books.z7x.org` (Audiobookshelf's
  audio and ebook files) in the zone's `http_request_cache_settings` phase, matched by description
  so a second run changes nothing and any other rules in that phase are left alone.

## Backups and restore

Everything offsite goes to Cloudflare R2, bucket `homelab-backups` (account
`0346e28e1f2af422c32c0c37e9f7f363`), as restic repositories under one prefix per source so they
can share the bucket safely. Retention (`keep-daily 7, keep-weekly 4` everywhere) is tuned to
stay well under the 10 GB free tier. Credentials: `R2_ENDPOINT`/`R2_BUCKET` in
`cluster-settings.yaml`, `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY`/`VOLSYNC_RESTIC_PASSWORD` in
`cluster-secrets.sops.yaml` -- both substituted into every backup app's manifests via
`postBuild.substituteFrom`. Each restic repository password is generated once and stored only in
SOPS (recoverable with the age key, `vault_sops_age_key` / `~/.config/sops/age/keys.txt`); losing
it means losing that repository's data, same as any restic repo.

Local Proxmox vzdump backups (full VM/CT images, no restic) are covered in
[`../ansible/README.md#backups`](../ansible/README.md#backups) -- they're the fast path back for
whole guests; R2 is the offsite path for the things a lost node/disk would otherwise need a full
rebuild for (cluster state, firewall config, app config).

### etcd (`apps/backup/etcd-backup`)

Nightly (03:00) CronJob: an init container (`ghcr.io/siderolabs/talosctl`) takes an etcd snapshot
via the Talos API, authenticated through [Talos API access from
Kubernetes](https://docs.siderolabs.com/kubernetes-guides/advanced-guides/talos-api-access-from-k8s)
(`talos/patches/cluster.yaml`'s `KubeTalosAPIAccessConfig`, role `os:etcd:backup`, namespace
`backup` only -- the `etcd-backup-talos` `ServiceAccount` CR in the app mounts the short-lived
talosconfig), then a restic container backs the snapshot file up to
`s3:${R2_ENDPOINT}/${R2_BUCKET}/etcd`.

```sh
export RESTIC_REPOSITORY="s3:$(mise exec -- kubectl get cm cluster-settings -n flux-system -o jsonpath='{.data.R2_ENDPOINT}')/homelab-backups/etcd"
export RESTIC_PASSWORD=$(mise exec -- sops -d --extract '["stringData"]["RESTIC_PASSWORD"]' kubernetes/apps/backup/etcd-backup/app/secret.sops.yaml)
export AWS_ACCESS_KEY_ID=$(ansible-vault view ansible/inventory/group_vars/all/vault.yml | yq '.vault_r2_access_key_id')
export AWS_SECRET_ACCESS_KEY=$(ansible-vault view ansible/inventory/group_vars/all/vault.yml | yq '.vault_r2_secret_access_key')
mise exec -- restic snapshots
mise exec -- restic restore latest --target ./etcd-restore
# Verify the restored file before trusting it (does NOT touch the live cluster):
etcdutl snapshot status ./etcd-restore/<path>/db.snapshot -w table
# Disaster recovery (replaces the live cluster's etcd -- only when actually needed):
#   talosctl -n <node> etcd snapshot <restored-file>  # copy it to the node first, then
#   talosctl -n <node> bootstrap --recover-from=<path-on-node>
```

### OPNsense (`apps/backup/opnsense-backup`)

Nightly (03:00) CronJob: fetches `config.xml` from both firewalls' core backup API
(`/api/core/backup/download/this`, same `vault_opnsense_api_key`/`vault_opnsense_api_secret` as
`ansible/roles/opnsense`, at each firewall's own K8S-zone address 10.10.30.2 / 10.10.30.3), then
restic-backs them up (`config-<address>.xml`) to `s3:${R2_ENDPOINT}/${R2_BUCKET}/opnsense`.

```sh
# Same pattern as etcd above, repository .../opnsense, password from
# kubernetes/apps/backup/opnsense-backup/app/secret.sops.yaml
mise exec -- restic -r "s3:$R2_ENDPOINT/homelab-backups/opnsense" restore latest --target ./opnsense-restore
# Restore: OPNsense webGUI -> System -> Configuration -> Backups -> Restore configuration,
# upload ./opnsense-restore/backup/config-<address>.xml for that firewall (or POST it to
# /api/core/backup/restore).
```

### App config PVCs (`components/volsync`)

A reusable kustomize Component, included by an app's own `kustomization.yaml` with three vars:
`APP` (must match the PVC's name), `VOLSYNC_CAPACITY` (size of restic's metadata cache volume),
and optionally `VOLSYNC_STORAGECLASS` (defaults to `proxmox-vmdata`). It adds a `${APP}-volsync-restic`
Secret and a nightly (04:00) `ReplicationSource` backing `${APP}`'s PVC up to
`s3:${R2_ENDPOINT}/${R2_BUCKET}/volsync/${APP}` with `copyMethod: Direct` (the Proxmox CSI driver
doesn't support clone/snapshot, so the mover reads the PVC directly; safe because volumes are
node-pinned and the mover lands on the same node). The including app's `ks.yaml` must list
`cluster-settings` and `cluster-secrets` in `postBuild.substituteFrom` alongside its own vars, and
VolSync (the controller, `apps/backup/volsync`) must be installed first. Media files (NFS) are
never in scope -- only PVCs opted into this component are backed up, and nothing writes media
into one: SABnzbd and qBittorrent download to `/media/downloads`, and the transcode and stream
scratch folders of Jellyfin (`/config/transcodes`) and Audiobookshelf (`/metadata/streams`, plus
`cache` and `tmp`) are node-local volumes mounted over the PVC. The `media`, `auth` and `status`
namespaces carry `volsync.backube/privileged-movers: "true"`, so the mover can read files owned by
any uid and restores keep their owners.

Alerts (`apps/observability/extra-monitors`, ServiceMonitor `volsync` scraping the controller):
`VolSyncBackupOutOfSync` (critical) when a ReplicationSource missed its schedule,
`VolSyncMoverFailing` when a mover Job has had failed pods for an hour, and
`VolSyncMetricsMissing` when the metrics stop arriving, since then the other two can't fire.

**Backed up:** every app's own state -- Pocket ID (users, passkeys, OIDC clients), Uptime Kuma,
Jellyfin, Seerr, Wizarr, Sonarr, Radarr, Lidarr, Prowlarr, SABnzbd, qBittorrent, Bazarr,
Cleanuparr, Bindery, Audiobookshelf, Dispatcharr and Jellyball. **Not backed up on purpose:**
Prometheus, Mimir and Loki (metrics and logs; history, not configuration, and about 14 GB that
churns constantly);
Grafana (dashboards come from git, sign-in from Pocket ID); and Cabotage (its own platform with
its own Postgres). The mover copies live files, so a SQLite database can be caught mid-write.
The *arrs keep their own scheduled backup zips in `/config/Backups`, Dispatcharr writes
`/data/backups/*.zip` at 03:00 and Audiobookshelf `/metadata/backups` at 03:00; all get uploaded
with everything else, so when a restored database won't open, restore from those zips.

**Cost (measured 2026-11-05):** the app volumes hold about 0.75 GB in total. Restic compresses
and deduplicates it, and the bucket already holds 0.35 GB (etcd, OPNsense, Jellyfin). With 11
retained snapshots per app and the daily churn of SQLite files, the bucket should sit at 1-3 GB,
inside R2's free 10 GB-month. Each nightly run costs a few dozen Class A operations (PUTs and
LISTs), about 25k a month across all apps, against 1M free. Expected bill: $0. If every PVC
were included, metrics too, the bill would still be under $1 a month.

```sh
# Restore <app>'s PVC into a scratch PVC to inspect before touching the real one. <size> should
# match the live PVC's capacity (kubectl get pvc <app> -n <namespace>); storageClassName must be
# set explicitly here since this PVC isn't going through components/volsync. No
# moverSecurityContext is needed -- the namespace's volsync.backube/privileged-movers annotation
# (plus, for media, its "privileged" PodSecurity label) already covers it, same as the nightly
# ReplicationSource.
cat <<EOF | mise exec -- kubectl apply -n <namespace> -f -
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: <app>-restore-test}
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: proxmox-vmdata
  resources: {requests: {storage: <size>}}
---
apiVersion: volsync.backube/v1alpha1
kind: ReplicationDestination
metadata: {name: <app>-restore-test}
spec:
  trigger: {manual: restore-once}
  restic:
    repository: <app>-volsync-restic
    destinationPVC: <app>-restore-test
    copyMethod: Direct
EOF
# WaitForFirstConsumer: the PVC only binds once the restic mover Job's pod schedules, which
# happens automatically as soon as the ReplicationDestination is created -- no manual node pin
# needed, any proxmox-vmdata-capable node works since the data comes from R2, not the live PVC's
# node.
mise exec -- kubectl wait -n <namespace> job/volsync-dst-<app>-restore-test \
  --for=condition=complete --timeout=5m
# Mount the restored copy read-only and inspect it (adjust image/uid/path per app):
cat <<EOF | mise exec -- kubectl apply -n <namespace> -f -
apiVersion: v1
kind: Pod
metadata: {name: inspect-<app>-restore}
spec:
  restartPolicy: Never
  containers:
    - name: inspect
      image: python:3.12-alpine
      command: ["sleep", "600"]
      volumeMounts: [{name: data, mountPath: /data, readOnly: true}]
  volumes:
    - name: data
      persistentVolumeClaim: {claimName: <app>-restore-test, readOnly: true}
EOF
mise exec -- kubectl wait -n <namespace> pod/inspect-<app>-restore --for=condition=Ready --timeout=90s
mise exec -- kubectl exec -n <namespace> pod/inspect-<app>-restore -- ls -la /data   # owners should match the live PVC
mise exec -- kubectl exec -n <namespace> pod/inspect-<app>-restore -- python3 -c \
  "import sqlite3; c=sqlite3.connect('file:/data/<path-to>.sqlite3?mode=ro', uri=True); print(c.execute('PRAGMA integrity_check').fetchone())"
# Clean up once satisfied:
mise exec -- kubectl delete pod -n <namespace> inspect-<app>-restore
mise exec -- kubectl delete replicationdestination -n <namespace> <app>-restore-test
mise exec -- kubectl delete pvc -n <namespace> <app>-restore-test
```

**Restoring in place** (replaces the live PVC's contents -- only after the scratch restore above
looks right):

```sh
# 1. Stop the app so nothing writes to the PVC while it's overwritten.
mise exec -- kubectl scale -n <namespace> deploy/<app> --replicas=0
mise exec -- kubectl wait -n <namespace> pod -l app.kubernetes.io/name=<app> --for=delete --timeout=2m
# 2. Point a ReplicationDestination straight at the live PVC (no scratch PVC this time).
cat <<EOF | mise exec -- kubectl apply -n <namespace> -f -
apiVersion: volsync.backube/v1alpha1
kind: ReplicationDestination
metadata: {name: <app>-restore-inplace}
spec:
  trigger: {manual: restore-once}
  restic:
    repository: <app>-volsync-restic
    destinationPVC: <app>
    copyMethod: Direct
EOF
mise exec -- kubectl wait -n <namespace> job/volsync-dst-<app>-restore-inplace \
  --for=condition=complete --timeout=5m
# 3. Clean up the ReplicationDestination and scale the app back up.
mise exec -- kubectl delete replicationdestination -n <namespace> <app>-restore-inplace
mise exec -- kubectl scale -n <namespace> deploy/<app> --replicas=1
```

### Home Assistant

HAOS 2026.2+ ships a built-in **Cloudflare R2** backup agent (Settings -> Devices & services ->
Add Integration -> *Cloudflare R2*) -- no supervisor add-on, no network-mount detour needed. It
needs a UI step and credentials the agent running this task doesn't have (an HA login): once in
HA,

1. Settings -> Devices & services -> Add Integration -> **Cloudflare R2**.
2. Access key ID / Secret access key: reuse `vault_r2_access_key_id` /
   `vault_r2_secret_access_key` (`ansible-vault view ansible/inventory/group_vars/all/vault.yml`),
   or create a bucket-scoped token instead (Cloudflare dashboard -> R2 -> Manage API tokens ->
   Create User API token -> Object Read & Write, limited to `homelab-backups`) if you'd rather not
   reuse the account-wide one.
3. Bucket name: `homelab-backups`. Endpoint URL: `https://0346e28e1f2af422c32c0c37e9f7f363.r2.cloudflarestorage.com`.
   Folder prefix: `homeassistant`.
4. Settings -> System -> Backups -> add a schedule and pick the new Cloudflare R2 location as a
   target (in addition to local, so you still have a fast local restore path).

Restores are built in too: Settings -> System -> Backups -> pick the R2 backup -> Restore (or
from the onboarding screen on a freshly reinstalled HAOS).

## Dashboards (Grafana Git Sync)

`apps/observability/grafana-dashboards/app/dashboards/` is owned by Grafana
[Git Sync](https://grafana.com/docs/grafana/latest/as-code/git-sync/): Grafana polls `main` every
60s through the private GitHub App `grafana-z7x-git-sync` (installed on this repo only) and shows
the files under a **Homelab** folder, one subfolder per directory. Each directory's
`_folder.json` sets that folder's title and stable UID. Edit dashboards in either place: commit
JSON here, or save in the UI, which pushes a branch and opens a PR (nothing lands on `main`
without a merge). Chart-shipped dashboards (kube-prometheus-stack, the gnetId downloads in the
**Imported** folder) stay on the sidecar and file provider and are read-only.

The Kustomization's `grafana-git-sync` Job registers the Connection and Repository through
Grafana's provisioning API and fails if the first sync isn't healthy. Its secret
(`app/secret.sops.yaml`) is built from the vault keys `vault_grafana_github_app_id`,
`vault_grafana_github_app_installation_id` and `vault_grafana_github_app_private_key`, which
`../scripts/github-app.py grafana` creates. Most dashboard JSON is vendored from upstream
(grafana.com, the grafana/{mimir,loki,alloy} mixins, cilium/cilium, envoyproxy/gateway), with
datasource variables patched so it follows whichever Prometheus/Loki datasource is the default.
Never name a folder "General": that's Grafana's reserved root folder.

## Updates

Renovate ([`../.github/renovate.json5`](../.github/renovate.json5)) runs nightly over chart
versions, images, `mise.toml` tools and the annotated pins in the Ansible defaults (Talos,
Kubernetes, Cilium bootstrap). Patch, minor and digest updates under `kubernetes/`, `ansible/` and
`mise.toml` merge to main by themselves once the release is 3 days old, and Flux deploys them.
Every HelmRelease rolls back a failed upgrade (`flux/cluster/apps.yaml` patches that into all app
Kustomizations, so they mustn't set `spec.patches` themselves), and FluxResourceNotReady alerts
Discord. Majors (label `major`) and Talos/Kubernetes (label `talos`) open a PR straight away
and never merge on their own: GitHub notifies you, read the release notes, merge. The Fire TV
app's dependencies and the Cabotage module (held until a release past v1.9.3, see
`../terraform/cabotage/README.md`) come as PRs too.

The `*arr` images (`ghcr.io/home-operations/*`) are built from Servarr's **develop** branch, so a
new major is often a pre-release upstream, and its database migration can't be undone: copy
`/config/*.db` out of the pod before merging. Uptime Kuma's seed Job and `scripts/lab-logins.py`
use `uptime-kuma-api2`; the original `uptime-kuma-api` can't talk to Kuma 2.

A merged Talos or Kubernetes bump only changes config for new installs; upgrade the running
nodes one at a time, then Kubernetes:

```sh
# per node: .11, .12, .13, then the workers (.14, .15); wait for etcd and the node between them
kubectl drain hnk8s01 --ignore-daemonsets --delete-emptydir-data
talosctl -n 10.10.30.11 upgrade --image factory.talos.dev/installer/<schematic>:<version> --drain=false
talosctl -n 10.10.30.11,10.10.30.12,10.10.30.13 service etcd   # all HEALTH OK
kubectl uncordon hnk8s01
# once every node is done
talosctl -n 10.10.30.11 upgrade-k8s --to <version>
```

Drain with kubectl first and pass `--drain=false`: writing the new image stalls etcd on the
consumer NVMe, Talos then stops that node's API server, and when it holds the API VIP,
talosctl's own cordon (through the VIP) fails and the upgrade stops before rebooting. Draining
can stall etcd on every control plane at once too: expect a minute without the API while pods
move. Cabotage's single Postgres instance has a disruption budget that blocks draining its node;
put CloudNativePG in maintenance first and take it out afterwards:

```sh
kubectl -n postgres patch cluster cabotage --type merge -p '{"spec":{"nodeMaintenanceWindow":{"inProgress":true,"reusePVC":true}}}'
kubectl -n postgres patch cluster cabotage --type json -p '[{"op":"remove","path":"/spec/nodeMaintenanceWindow"}]'
```

## Cabotage PaaS

`terraform/cabotage/` (repo root, outside this `kubernetes/` tree) runs the
[Cabotage](https://github.com/cabotage/cabotage-app) PaaS via the upstream `cabotage/terraform`
module — Terraform-managed, not Flux. See
[`../terraform/cabotage/README.md`](../terraform/cabotage/README.md) for how to run it, where
secrets live, GitHub App setup, and how to deploy an app. This `kubernetes/` tree only owns the
pieces that integrate it with the rest of the cluster: the `letsencrypt` ClusterIssuer
(`apps/cert-manager/cert-manager-issuers/`), the public GitHub-webhook-only HTTPRoute
(`apps/cabotage/cabotage-ingress/`), and the read-only Cabotage Loki/Mimir Grafana datasources
(`apps/observability/kube-prometheus-stack/`). DNS for `*.apps.z7x.org` is a static AdGuard
rewrite (`../ansible/roles/adguard/`), not external-dns.


# Homelab Inventory

## Physical Host

| | |
|---|---|
| Hostname | `rt` |
| CPU | Intel i7-4790 (4c / 8t) |
| RAM | 24 GB |
| GPU | GTX 1650 (not in use) |
| OS | Proxmox VE 9.x |
| IP | `10.0.1.135` |

## Network

Single flat bridge — no VLANs.

| | |
|---|---|
| Bridge | `vmbr0` |
| Subnet | `10.0.1.0/24` |
| Gateway | `10.0.1.1` |
| Router | TP-Link Archer BE400 (replaced Linksys Velop 2026-11-28); WAN DNS uses ISP, not Pi-hole |

IP convention: containers use `10.0.1.<CT ID>` (e.g. CT 152 → `10.0.1.152`).

| Range | Managed by |
|---|---|
| `10.0.1.2 – 10.0.1.140` | Router DHCP (120 min leases; clients get Pi-hole `10.0.1.160` as DNS) |
| `10.0.1.135`, `10.0.1.150+` | Static assignments (Proxmox host, LXCs, VMs); `.135` sits inside the DHCP pool and is reserved on the router for the host MAC `d8:cb:8a:6f:da:b7` (a Hue bridge grabbed it before the reservation existed) |

### DNS Configuration

| Component | Primary | Secondary | Notes |
|---|---|---|---|
| Talos nodes | Cloudflare 1.1.1.1 | Pi-hole 10.0.1.160 | Prevents Pi-hole overload from affecting cluster |
| CoreDNS | Pi-hole 10.0.1.160 (for `lab.ryantaylor.tech`), Cloudflare 1.1.1.1 (all else) | (direct, no secondary) | 4 replicas with topology spread; `lab.ryantaylor.tech` forwarded to Pi-hole so in-cluster pods resolve internal subdomains |
| Pi-hole | — | — | Provides `*.lab.ryantaylor.tech` wildcard DNS for external access (10.0.1.210) |

**DNS resolution flow:**
- **Inside cluster pods**: CoreDNS → Pi-hole for `*.lab.ryantaylor.tech`, local for `cluster.local`, Cloudflare for everything else
- **Node system DNS**: systemd-resolved → Cloudflare primary, Pi-hole secondary
- **External (Proxmox/network)**: Pi-hole → resolves `*.lab.ryantaylor.tech` to VIP

## Storage

| Pool | Type | Used by | Notes |
|---|---|---|---|
| `data` | LVM-thin (`pve` VG) | All LXCs | ~58 GB |
| `ssd-1` | LVM-thin | Talos VM disks; Factorio LXC rootfs (CT 154) | Intel 2500 Pro SSD; ~219 GB |
| `ssd-2` | LVM-thin (not yet provisioned) | Future backups / redundancy | Intel 2500 Pro SSD; LVM VG must be created before adding as Proxmox storage |
| `old-hdd` | Directory | — | Filesystem mount only; not a Proxmox storage pool |
| photos drive (decommissioned) | Not a Proxmox storage pool | Formerly Immich photo library | WD1003FZEX 1TB HDD (`/dev/sdd`, `/dev/disk/by-id/ata-WDC_WD1003FZEX-00MK2A0_WD-WCC3FP7Y4VCR`). **Decommissioned 2026-09-09** — detached from `talos-worker-1` (`qm set 201 --delete scsi1`) after Immich was torn down; XFS partition left intact, not wiped. Free for reassignment. See Immich (Photos) section. Separate from `ssd-2` — that stays earmarked for backups/redundancy. |

## Talos Cluster (VMs)

| VM ID | Hostname | IP | Role | vCPU | RAM | Disk |
|---|---|---|---|---|---|---|
| 200 | talos-cp | `10.0.1.200` | control-plane | 2 | 6 GB (no balloon) | 40 GB on `ssd-1`, `cache=writeback` |
| 201 | talos-worker-1 | `10.0.1.201` | worker | 4 | 6 GB (no balloon) | 60 GB on `ssd-1`, `cache=writeback` |
| 202 | talos-worker-2 | `10.0.1.202` | worker | 4 | 6 GB (no balloon) | 60 GB on `ssd-1`, `cache=writeback` |

- Talos v1.13.0, Kubernetes v1.36.0
- Secrets: `kubernetes/talos/secrets.sops.yaml` (age-encrypted)
- NIC: `ens18`
- Known gotcha | Talos v1.13 `talosctl gen config` produces multi-document YAML. The second document is `kind: HostnameConfig` with `auto: stable`. To set a static hostname, change that document to `hostname: <name>` — do NOT use `machine.network.hostname` in the main document; it conflicts and causes `"static hostname is already set in v1alpha1 config"`. JSON6902 patches are unsupported on multi-document configs; use strategic-merge patches for the main doc and edit the HostnameConfig document directly in the generated file. After applying, a reboot is required for the kubelet to re-register under the new name. Delete the old stale node object with `kubectl delete node <old-name>` after the node rejoins.
- Known gotcha | **Proxmox host kernel slab leak (io_uring / CVE-2026-23259)**: Confirmed 2026-08-07. `SUnreclaim` grows linearly at ~270–400 MB/h, unreclaimable, does not self-heal. Root cause is the kernel io_uring iovec cleanup leak ([CVE-2026-23259](https://nvd.nist.gov/vuln/detail/cve-2026-23259)) — `io_req_rw_cleanup()` can exit with an allocated iovec that fails insertion into `rw_cache` and is never freed. Fired by QEMU's `aio=io_uring` on the Talos VM disks; each leaked allocation is 16 KB via `iovec_from_user` → `__io_import_iovec` → `io_submit_sqes`. **Fix: `aio = "threads"` on all VM disks** (in `terraform/talos-vms.tf`; `aio=native` is not an option because the disks use `cache=writeback`, which needs O_DIRECT). Takes effect only on VM stop/start. The upstream fix landed ~kernel 6.18, but this host is pinned to `6.14.11-9-pve` for the NVIDIA driver (see GPU passthrough section), so the kernel cannot simply be upgraded.
  - Diagnosis technique: the leak is **invisible in `/proc/slabinfo`** (only ~1.2 GB of 8.5 GB accounted) because allocations >8 KB bypass slab caches via `__kmalloc_large_node` and go to the page allocator, still charged to `SUnreclaim`. Identify the caller with ftrace: enable `events/kmem/kmalloc` with filter `bytes_req > 8192` plus `options/stacktrace`.
  - Note: an earlier (2026-05) diagnosis attributed this to Flannel/kube-proxy restart churn. That was **not** the driver — the leak grows at a constant rate with zero pod restarts.
  - Symptom: `free -h` shows near-zero available memory despite low RSS in `ps`. OOM killer fires on KVM processes once swap saturates. Recovery for already-leaked memory: reboot the host (nothing else reclaims it). Detection: PrometheusRule `ProxmoxHostSlabLeakWarning` fires at 4 GB SUnreclaim; `ProxmoxHostSlabLeakCritical` at 10 GB.
- Known gotcha | **Worker unreachable taints**: After a host reboot or network disruption, workers may accumulate `node.kubernetes.io/unreachable:NoSchedule` and `node.kubernetes.io/unreachable:NoExecute` taints that prevent pod scheduling even after the nodes are Ready. Clear manually: `kubectl taint node <name> node.kubernetes.io/unreachable:NoSchedule- node.kubernetes.io/unreachable:NoExecute-`

## LXC Containers

| CT ID | Hostname | IP | Purpose | Notes |
|---|---|---|---|---|
| 151 | corekeeper | `10.0.1.151` | Corekeeper game server | Internet-exposed (port TBD) |
| 152 | minecraft | `10.0.1.152` | Minecraft server | Internet-exposed TCP 25565 |
| 153 | terraria | `10.0.1.153` | Terraria server | Internet-exposed TCP 7777 |
| 154 | factorio | `10.0.1.154` | Factorio server (Space Age) | Internet-exposed UDP 34197; LinuxGSM `fctrserver`; rootfs on `ssd-1`; 2 cores / 4 GB |
| 160 | pi-hole | `10.0.1.160` | DNS + ad-blocking | Host networking on :53 |
| 161 | network | `10.0.1.161` | Tailscale subnet router | Privileged LXC; advertises `10.0.1.0/24` |
| 170 | ollama | `10.0.1.170` | Local LLM (Ollama, GPU) | Unprivileged; GTX 1650 bind-mounted from host (`/etc/pve/lxc/170.conf`, not in Terraform); `start_on_boot = false`; API on `:11434` (restricted via in-container `nftables` to k8s pod CIDR + node IPs + Tailscale + Aider desktop IP — see `ollama` Ansible role), models: `qwen2.5:3b`, `llama3.2:3b`, `nomic-embed-text`, `qwen2.5-coder:3b` |

### GPU passthrough (host → CT 170)

Host NVIDIA driver: `nvidia-open-kernel-dkms` 550.163.01 (Debian `contrib` +
`non-free`), kernel module built only against `6.14.11-9-pve` — **host is
pinned to that kernel** (`GRUB_DEFAULT=saved` + `grub-set-default`,
`apt-mark hold` on that kernel's packages) because the driver doesn't build
against newer Proxmox kernels yet. `nvidia-persistenced` keeps the base GPU
device initialized; a custom `nvidia-uvm-init.service` recreates
`/dev/nvidia-uvm*` at boot (no udev rule does this automatically on this
system). Device passthrough into CT 170 is set directly in
`/etc/pve/lxc/170.conf` (`lxc.cgroup2.devices.allow` + `lxc.mount.entry`) —
outside Terraform state, must be re-added by hand if the container is ever
recreated. See the [LXC-Ollama wiki page](https://github.com/ryyyyan-taylor/homelab/wiki/LXC-Ollama) for full gotchas.

---

## Kubernetes Platform Services

All services below are deployed via ArgoCD (app-of-apps pattern). Source of truth: `kubernetes/apps/platform/`. Sync is automated with self-heal and prune enabled.

### Cluster-wide

| Item | Detail |
|---|---|
| Ingress entrypoint | Traefik at `10.0.1.210` (MetalLB VIP) |
| TLS | Let's Encrypt prod wildcard `*.lab.ryantaylor.tech` via cert-manager + Cloudflare DNS-01 |
| DNS | Pi-hole wildcard: `address=/.lab.ryantaylor.tech/10.0.1.210` → all subdomains resolve automatically |
| Secrets encryption | SOPS + age. Public key: `age1pht0t0fr9gr8tf2vqm5y4s8lrg6g2xtql5m2xgzm4lv38mhaqfsslekwsa` |
| Secret decryption in-cluster | KSOPS sidecar on ArgoCD repo-server; age private key in `argocd/ksops-age-key` Secret |
| Default StorageClass | `local-path` (local-path-provisioner) |

### ArgoCD

| | |
|---|---|
| Namespace | `argocd` |
| URL | `https://argocd.lab.ryantaylor.tech` |
| Bootstrap | `kubectl apply -f kubernetes/bootstrap/` |
| App config | `kubernetes/apps/` (app-of-apps via `root-app.yaml`) |
| SSO | Authentik OIDC — local `admin` account disabled; `lxc-admins` group → `role:admin` |
| OIDC config | `argocd-config/argocd-cm-oidc.yaml`; client secret in `argocd-config/argocd-oidc-secret.sops.yaml` |

### Sync Wave Order

| Wave | App | Namespace | Purpose |
|---|---|---|---|
| 0 | cert-manager | `cert-manager` | TLS certificate controller |
| 1 | cert-manager-config | `cert-manager` | ClusterIssuers + Cloudflare token |
| 2 | metallb | `metallb-system` | Layer-2 load balancer |
| 3 | metallb-config | `metallb-system` | IP pool `10.0.1.210/32` + L2Advertisement |
| 4 | traefik | `traefik` | Ingress controller |
| 5 | traefik-config | `traefik` | Wildcard cert + TLSStore + dashboard IngressRoute |
| 6 | local-path-provisioner | `local-path-storage` | Default StorageClass for PVCs |
| 7 | authentik-config | `authentik` | SOPS secrets + Authentik IngressRoute |
| 8 | authentik | `authentik` | SSO provider (Helm) |
| 9 | argocd-config | `argocd` | ArgoCD OIDC config + RBAC (manages `argocd-cm`, `argocd-rbac-cm`, OIDC client secret) |
| 9 | whoami | `whoami` | SSO smoke-test app |
| 10 | ntfy | `ntfy` | Push notifications (Alertmanager target) |
| 10 | pihole-proxy | `traefik` | Traefik IngressRoute + Service/Endpoints for Pi-hole SSO proxy |
| 11 | metrics-server | `kube-system` | metrics.k8s.io API — enables kubectl top + Homepage kubernetes widget |
| 11 | monitoring-config | `monitoring` | SOPS secrets + IngressRoutes for monitoring stack |
| 12 | monitoring | `monitoring` | kube-prometheus-stack (Prometheus + Grafana + Alertmanager) |
| 13 | loki-config | `loki` | Namespace (privileged PSA) + IngressRoute |
| 14 | loki | `loki` | Loki log aggregation (single-binary mode) |
| 15 | promtail | `loki` | Promtail DaemonSet — cluster pod logs → Loki |
| 16 | uptime-kuma | `uptime-kuma` | Synthetic uptime checks for all services |
| 17 | homepage | `homepage` | Dashboard landing page at `lab.ryantaylor.tech` |
| 1 | argocd-image-updater | `argocd` | Watches image registries and auto-updates app image tags |
| 2 | argocd-image-updater-config | `argocd` | `ImageUpdater` CR wiring `music-bot`/`dash`/`spotify-tool` annotations into the wave-1 controller |
| 18 | dash-config | `dash` | SOPS secrets (Proxmox + Semaphore API tokens) for homelab-dash |
| 19 | dash | `dash` | Custom homelab dashboard (Go + Svelte) at `dash.lab.ryantaylor.tech` |
| 21 | semaphore-config | `semaphore` | SOPS secrets + IngressRoute for Semaphore |
| 22 | semaphore | `semaphore` | Semaphore UI task runner (Helm) |
| 24 | music-bot-config | `music-bot` | SOPS secrets (Lavalink password, Spotify creds, Discord bot token/guild ID) |
| 25 | music-bot | `music-bot` | Lavalink (LavaSrc + YouTube plugin); bot Deployment added in Phase D |
| 26 | descheduler | `kube-system` | Rebalances pods across nodes on a schedule (Helm) |
| 27 | spotify-tool-config | `spotify-tool` | SOPS secrets (Spotify creds, session secret) |
| 28 | spotify-tool | `spotify-tool` | Spotify playlist/library manager (web + downloader) at `spotify.lab.ryantaylor.tech` |
| 29 | filebrowser | `filebrowser` | Quick file upload/download web UI, LAN-only, no auth |
| 30 | smokeping | `smokeping` | Continuous fine-grained LAN/WAN loss & latency monitoring |

### cert-manager

| | |
|---|---|
| Version | v1.16.1 |
| Namespace | `cert-manager` |
| Helm repo | `https://charts.jetstack.io` |
| ClusterIssuers | `letsencrypt-staging`, `letsencrypt-prod` |
| Challenge type | DNS-01 via Cloudflare API token |
| Cloudflare token secret | `cert-manager/cloudflare-api-token` (SOPS: `cert-manager-config/cloudflare-token.sops.yaml`) |
| Wildcard cert | `*.lab.ryantaylor.tech` — Secret `traefik/wildcard-lab-ryantaylor-tech-tls` |
| Known gotcha | cert-manager v1.16 Cloudflare bug: if cert has two SANs sharing the same `_acme-challenge` name, the DELETE call fails with empty zone ID. Fix: wildcard cert covers only `*.lab.ryantaylor.tech` (no apex). If renewal gets stuck: `kubectl -n traefik delete certificaterequest <name>` |

### MetalLB

| | |
|---|---|
| Version | v0.14.8 |
| Namespace | `metallb-system` |
| Helm repo | `https://metallb.github.io/metallb` |
| Mode | L2 |
| VIP | `10.0.1.210/32` |
| Known gotcha | Talos requires `pod-security.kubernetes.io/enforce: privileged` label on `metallb-system` namespace for the speaker pod |

### Traefik

| | |
|---|---|
| Version | v34.4.0 (chart) |
| Namespace | `traefik` |
| Helm repo | `https://traefik.github.io/charts` |
| External IP | `10.0.1.210` (MetalLB VIP) |
| Dashboard | `https://traefik.lab.ryantaylor.tech` |
| Entrypoints | `web` (:80, redirects to HTTPS), `websecure` (:443), `ldap` (:389 TCP → Authentik LDAP outpost) |
| TLS | Default TLSStore set to wildcard cert — all IngressRoutes use `tls: {}` |
| Cross-namespace IngressRoutes | Enabled (`allowCrossNamespace: true`) |
| Known gotcha | Chart v34 removed `ports.web.redirectTo` — use `ports.web.redirections.entryPoint` instead |

### local-path-provisioner

| | |
|---|---|
| Version | v0.0.35 |
| Namespace | `local-path-storage` |
| Source | `https://raw.githubusercontent.com/rancher/local-path-provisioner/v0.0.35/deploy/local-path-storage.yaml` |
| StorageClass | `local-path` (default) |
| Storage path | `/opt/local-path-provisioner` on each node |
| Notes | Patched via Kustomize to set `storageclass.kubernetes.io/is-default-class: "true"` |
| Known gotcha | Talos requires `pod-security.kubernetes.io/enforce: privileged` label on `local-path-storage` namespace — the helper pod uses hostPath volumes which `baseline` policy forbids |
| Known gotcha | Memory limit was originally `32Mi` — too tight, caused chronic OOMKilling (2436 restarts over 64 days) that silently blocked new PVCs from binding cluster-wide. Raised to `64Mi` limit / `32Mi` request (CPU `10m`/`200m`). |

### Authentik

| | |
|---|---|
| Version | 2026.2.2 (chart + app) |
| Namespace | `authentik` |
| Helm repo | `https://charts.goauthentik.io` |
| URL | `https://authentik.lab.ryantaylor.tech` |
| Database | Bundled PostgreSQL (bitnami subchart), 8 Gi PVC on `local-path` |
| Cache | Bundled Redis (no persistence) |
| Secrets | `authentik/authentik-secrets` (SOPS: `authentik-config/authentik-secrets.sops.yaml`) |
| Secret keys | `secret-key`, `postgresql-password`, `postgresql-postgres-password` |
| Secret injection | `global.env` with `valueFrom.secretKeyRef`; postgres subchart uses `postgresql.auth.existingSecret` |
| IngressRoute | `authentik-config/ingressroute.yaml` — deployed at wave 7 before Helm pods start |
| Forward auth | Embedded outpost (`authentik Embedded Outpost`) — Go router on port 9000 inside server pod |
| LDAP outpost | Embedded outpost also serves LDAP on pod port 3389; exposed via `authentik-ldap` Service + Traefik TCP IngressRouteTCP at `10.0.1.210:389` |
| LDAP bind account | Authentik user `ldap-bind` — password in `ansible/group_vars/all/secrets.sops.yaml` |
| LDAP admin group | `lxc-admins` Authentik group — members get passwordless sudo on all LXCs via SSSD |
| Known gotcha | Authentik 2026.x changed the Traefik forward-auth path from `/auth/tr` → `/auth/traefik`. Middleware address must end in `/outpost.goauthentik.io/auth/traefik` |
| Known gotcha | ArgoCD v2.14.x schema doesn't include `terminatingReplicas` (added in k8s 1.36) — add `ignoreDifferences` with `jqPathExpressions: [.status.terminatingReplicas]` on Deployment and StatefulSet |

### kube-prometheus-stack

| | |
|---|---|
| Version | 84.5.0 (chart) |
| Namespace | `monitoring` |
| Helm repo | `https://prometheus-community.github.io/helm-charts` |
| Grafana URL | `https://grafana.lab.ryantaylor.tech` |
| Prometheus URL | `https://prometheus.lab.ryantaylor.tech` |
| Alertmanager URL | `https://alertmanager.lab.ryantaylor.tech` |
| Grafana auth | Authentik forward-auth + Grafana auth.proxy (auto-login via X-Authentik-Username header) |
| Grafana admin password | `monitoring/monitoring-secrets` Secret, key `grafana-admin-password` (SOPS: `monitoring-config/monitoring-secrets.sops.yaml`) |
| Grafana dashboards | Node Exporter Full (ID 1860) auto-provisioned via `grafana.dashboards` in Helm values — shows CPU/RAM/disk/network for all LXCs + Proxmox host |
| Grafana dashboards | Game Servers — custom ConfigMap (`monitoring-config/game-servers-dashboard.yaml`, label `grafana_dashboard: "1"`) — CPU%, RAM%, network, disk gauges, and live Loki log panels for Minecraft/Terraria/Corekeeper |
| Prometheus retention | 30d, 20Gi PVC on `local-path` |
| Alertmanager config | `monitoring/alertmanager-config` Secret (SOPS: `monitoring-config/alertmanager-config.sops.yaml`) |
| Alertmanager destination | ntfy at `http://ntfy.ntfy.svc.cluster.local/homelab-alerts`, topic `homelab-alerts` |
| Proxmox host scrape | `10.0.1.135:9100` — job `proxmox-host-node-exporter` |
| LXC scrape targets | 10.0.1.151–153, 160–161 on port 9100 — job `lxc-node-exporter` |
| Disabled monitors | kubeScheduler, kubeControllerManager, kubeEtcd, kubeProxy (Talos doesn't expose these) |
| LXC alert rules | `monitoring-config/lxc-alerts.yaml` — fires on: node_exporter unreachable >5m, disk >90%, memory >90% |
| Known gotcha | `ServerSideApply=true` required — chart installs many CRDs that would conflict with ArgoCD's default 3-way merge |
| Known gotcha | `monitoring` namespace must have `pod-security.kubernetes.io/enforce: privileged` for node-exporter (hostNetwork/hostPID/hostPath) |
| Known gotcha | local-path PVCs + subPath bind mounts: kubelet's fsGroup chown does NOT propagate through the subPath. Init container must mount with the same `subPath` and `mountPath` as the main container, then chown there |
| Known gotcha | No Talos VM should balloon — ballooned memory sits pinned at the `dedicated` floor in practice (Talos doesn't run a guest agent to report real usage back to Proxmox), so the guest never actually gets the `floating` ceiling. Control plane hit this first (kube-apiserver OOM crash loop under kube-prometheus-stack load, fixed by dropping `floating`); both workers hit the same failure 2026-08-05/06 (pinned at 4 GB, <150 MB free, cascading pod OOMs). All 3 VMs now use a fixed `dedicated` value with no `floating` in Terraform |
| Known gotcha | Grafana init-chown-data drops all caps except CHOWN; after Grafana writes 0700 dirs to the PVC, rolling updates fail traversing them. Fix: add `DAC_OVERRIDE` via `grafana.initChownData.securityContext.capabilities.add` |
| Known gotcha | `prometheusAdapter.enabled: true` does not render resources when `fullnameOverride: monitoring` is set — use standalone metrics-server instead |
| Known gotcha | Grafana 13 App Platform (grafana-apiserver) uses a separate `resource-db` SQLite file for unified storage. 3 concurrent job drivers contend on `resource_version` table at startup — enable `database.wal: true` in grafana.ini to enable WAL mode and eliminate SQLITE_BUSY errors |
| Known gotcha | Grafana 13 plugin loading (grafana-exploretraces, lokiexplore, metricsdrilldown, pyroscope) takes 1.5–2 min with network timeouts; total startup is ~3.5 min. Liveness probe must have `initialDelaySeconds: 180` + `failureThreshold: 10` (280s total) to survive. Default 60s delay kills Grafana before HTTP server opens |
| Known gotcha | `grafana-sc-dashboard` and `grafana-sc-datasources` sidecars have no default resource limits — set `sidecar.resources.limits.memory: 128Mi` or node OOM killer will target them during pressure |

### metrics-server

| | |
|---|---|
| Version | 3.12.2 (chart) |
| Namespace | `kube-system` |
| Helm repo | `https://kubernetes-sigs.github.io/metrics-server/` |
| Purpose | Serves `metrics.k8s.io/v1beta1` — enables `kubectl top nodes/pods` and Homepage kubernetes widget CPU/memory display |
| Known gotcha | Talos kubelet TLS certs are signed by the Talos CA. metrics-server must use `--kubelet-insecure-tls` to skip cert verification when scraping kubelet |

### descheduler

| | |
|---|---|
| Version | 0.36.0 (chart) |
| Namespace | `kube-system` |
| Helm repo | `https://kubernetes-sigs.github.io/descheduler/` |
| Mode | `CronJob`, every 10 min (chart default is every 2 min — too chatty for a 3-node cluster) |
| Purpose | Rebalances pods across worker nodes when one gets skewed — added after the 2026-08-05/06 incident where ArgoCD had packed 38 pods (90% mem requests) onto `talos-qif-ocq` while `talos-2q4-izc` sat at 13 pods (48%), starving the busy node |
| Policy | `LowNodeUtilization` (evict from nodes >50% cpu/mem/pods to nodes <20%) + `RemovePodsHavingTooManyRestarts` (>100 restarts) + duplicate/affinity/taint/topology-spread cleanup. `nodeFit: true` so it never evicts a pod with nowhere to go. Capped at 3 evictions/node, 5/namespace per run |
| Known gotcha | `PodsWithPVC` eviction protection is intentionally left enabled (chart default) — this cluster's `local-path` PVCs are node-pinned, so evicting those pods (postgres, prometheus, grafana, loki, ntfy, semaphore, uptime-kuma, open-webui) would just bounce them back to the same node for nothing |

### ntfy

| | |
|---|---|
| Version | v2.11.0 |
| Namespace | `ntfy` |
| Image | `binwiederhier/ntfy:v2.11.0` |
| URL | `https://ntfy.lab.ryantaylor.tech` |
| Auth | ntfy built-in (`auth-default-access: deny-all`) — no Authentik forward-auth |
| Storage | 2Gi PVC on `local-path` at `/var/lib/ntfy` (auth DB + cache DB + attachments) |
| Post-deploy setup | See "ntfy user setup" below |
| Notes | Intentionally NOT behind Authentik — Alertmanager and phone app use ntfy tokens directly |

**ntfy user setup (run once after first deploy):**
```bash
# Create admin user (for web UI)
kubectl exec -n ntfy deploy/ntfy -- ntfy user add --role=admin <username>

# Create publisher token for Alertmanager
kubectl exec -n ntfy deploy/ntfy -- ntfy token add <username>

# Grant subscriber access to a topic (phone app)
kubectl exec -n ntfy deploy/ntfy -- ntfy access <username> homelab-alerts read-write
```

### Loki

| | |
|---|---|
| Version | 6.29.0 (chart), Loki 3.x |
| Namespace | `loki` |
| Helm repo | `https://grafana.github.io/helm-charts` |
| URL | `https://loki.lab.ryantaylor.tech` |
| Mode | Single-binary (1 replica) |
| Storage | Filesystem, 10Gi PVC on `local-path` at `/var/loki` |
| Auth | Disabled (`auth_enabled: false`) — internal-only, behind Pi-hole wildcard DNS |
| Schema | v13 (tsdb + filesystem, from 2024-04-01) |
| Grafana datasource | `http://loki.loki.svc.cluster.local:3100` — added via `additionalDataSources` in kube-prometheus-stack values |
| Push endpoint | `http://loki.loki.svc.cluster.local:3100/loki/api/v1/push` (cluster Promtail) |
| Push endpoint (LXC) | `http://loki.lab.ryantaylor.tech/loki/api/v1/push` (LXC Promtail via Traefik) |
| Known gotcha | Loki 6.x chart omits `spec.updateStrategy.type` and `spec.persistentVolumeClaimRetentionPolicy` in the rendered StatefulSet; k8s 1.36 defaults both, causing a permanent OutOfSync. Fix: add global `resource.customizations.ignoreDifferences.apps_StatefulSet` to `argocd-cm` (in bootstrap). App-level `ignoreDifferences.jqPathExpressions` alone is insufficient when global argocd-cm customizations are not set. |

### Promtail (cluster)

| | |
|---|---|
| Version | 6.16.6 (chart) |
| Namespace | `loki` |
| Helm repo | `https://grafana.github.io/helm-charts` |
| Type | DaemonSet — ships cluster pod logs to Loki |
| Loki target | `http://loki.loki.svc.cluster.local:3100/loki/api/v1/push` |
| Scrapes | `/var/log/pods/` on each node (standard kubelet log path) |
| Resources | requests: 25m cpu / 24Mi mem, limits: 200m cpu / 160Mi mem |
| Known gotcha | Intermittent `context deadline exceeded` pushing to Loki (Loki is CPU-constrained at 50m request) causes promtail to buffer retries in memory; at the old 96Mi limit this slowly OOMKilled the pod every ~3 days. Bumped to 160Mi (2026-10-01) |

### Promtail (LXC)

| | |
|---|---|
| Version | 3.0.0 (binary) |
| Managed by | Ansible `base` role |
| Installed on | All LXCs: CT 151–154, 160–161, 170 |
| Config | `/etc/promtail/config.yml` (template: `ansible/roles/base/templates/promtail-config.yml.j2`) |
| Loki target | `http://loki.lab.ryantaylor.tech/loki/api/v1/push` |
| Labels | `job: lxc`, `host: <hostname>` (system logs); `job: game_server`, `host: <hostname>` (game logs) |
| Log paths (all LXCs) | `/var/log/*.log`, `/var/log/syslog` |
| Log paths (game servers) | `/home/*/log/*.log` (LGSM console logs), `/home/*/serverfiles/logs/*.log` (Minecraft game logs), `/home/*/serverfiles/factorio-current.log` (Factorio game log) — set via `group_vars/game_servers/vars.yml` |

### Homepage

| | |
|---|---|
| Version | v0.10.9 |
| Namespace | `homepage` |
| Image | `ghcr.io/gethomepage/homepage:v0.10.9` |
| URL | `https://lab.ryantaylor.tech` (apex) |
| TLS cert | `homepage/apex-lab-tls` — separate Certificate resource (apex not covered by wildcard) |
| Auth | None — dashboard is internal-only via Tailscale |
| Config | ConfigMap `homepage-config` — settings, services, widgets, kubernetes config |
| Kubernetes integration | ClusterRole `homepage` via in-cluster ServiceAccount — reads nodes/pods/deployments |
| Minecraft widget | `type: minecraft, url: udp://10.0.1.152:25565` — shows server status and player count when CT 152 is running |
| Known gotcha | cert-manager v1.16 Cloudflare bug prevents apex + wildcard sharing SANs. Apex cert is its own Certificate resource in the `homepage` namespace; IngressRoute references it via `tls.secretName: apex-lab-tls` |

### Uptime Kuma

| | |
|---|---|
| Version | 1.23.16 |
| Namespace | `uptime-kuma` |
| Image | `louislam/uptime-kuma:1.23.16` |
| URL | `https://uptime.lab.ryantaylor.tech` |
| Auth | Built-in (set admin account on first visit) |
| Storage | 2Gi PVC on `local-path` at `/app/data` (SQLite) |
| Notes | Auth is Uptime Kuma's own login — no Authentik forward-auth. Status pages are publicly accessible. |

### Smokeping

| | |
|---|---|
| Version | 2.9.0-r0-ls186 |
| Namespace | `smokeping` |
| Image | `lscr.io/linuxserver/smokeping:2.9.0-r0-ls186` |
| URL | `https://smokeping.lab.ryantaylor.tech` |
| Auth | None — LAN-only. Authentik is currently scaled to 0 cluster-wide (internal-only network, not gatekeeping anything; see `authentik/application.yaml`), so this doesn't reference `authentik-forwardauth` like the admin UIs nominally do |
| Storage | 256Mi PVC at `/config` (config files), 1Gi PVC at `/data` (RRD + graphs) |
| Sidecar | `rrd-api` container (same image, perl server on `:8081`, `/data` mounted read-only, exposed on the `smokeping` Service as `rrd-api`) — `GET /?hours=N` returns `rrdtool xport --json` for every `/data/<group>/<target>.rrd` with loss converted to % and RTT to ms; consumed by homelab-dash. Script lives in the `smokeping-rrd-api` ConfigMap (`smokeping/sidecar.yaml`) |
| RRD gotcha | Smokeping refuses to start if an existing RRD has a different `step` or `pings` than the config — delete the RRDs (or back them up first) when changing either. The `loss` DS is packets lost per round (max = `pings`), not a percentage |
| Targets | Router/gateway `10.0.1.1`, ISP first pingable hop `96.216.99.217` (hop 3; hop 2 `10.27.22.35` ignores echo), Cloudflare `1.1.1.1`, Google `8.8.8.8` — via `smokeping-config` ConfigMap, subPath-mounted over `/config/Targets` and `/config/Probes` |
| Probe config | FPing probe, `step = 10`s / `pings = 10` at `hostinterval = 0.5` (2 pings/sec/target, ~5s per round) instead of the 300s default — built to catch short (~10s) frequent drops that coarser periodic health checks miss |
| Purpose | Why this exists alongside Uptime Kuma: Uptime Kuma polls per-minute at best, too coarse for frequent sub-15s drops (e.g. Discord call dropouts). Smokeping's continuous fine-grained fping + per-target breakdown (LAN gateway vs. external) localizes whether a drop is local-network or upstream/ISP. |
| Next step (not yet built) | ntfy alert on sustained loss — deferred; currently log/graph only via the web UI |

### ArgoCD Image Updater

| | |
|---|---|
| Version | 1.1.5 (chart), v1.1.1 (app) |
| Namespace | `argocd` |
| Helm repo | `https://argoproj.github.io/argo-helm` |
| Purpose | Watches ghcr.io for new image tags and writes the new tag back to git (ArgoCD then syncs the commit as usual) |
| Registry | `ghcr.io` — credentials from `argocd/ghcr-credentials` Secret (not in repo — create manually after rebuild) |
| Credentials secret | Opaque secret, 3 keys: `username` + `password` (GitHub PAT, needs `repo` scope — doubles as git write-back creds) and `.dockerconfigjson` (registry pull auth; v1.1.x requires the standard docker-registry field, plain `username`/`password` alone 404s with "does not have a field '.dockerconfigjson'"). Recreate: `kubectl -n argocd create secret generic ghcr-credentials --from-literal=username=ryyyyan-taylor --from-literal=password=<github-pat>`, then patch in `.dockerconfigjson` built from those same two values (`{"auths":{"ghcr.io":{"username":...,"password":...,"auth":"<base64 user:pass>"}}}`, base64-encoded as the secret value) |
| Config | `platform/argocd-image-updater-config` app deploys an `ImageUpdater` CR (`annotation-based`) with `applicationRefs: [{namePattern: music-bot, useAnnotations: true}, {namePattern: dash, useAnnotations: true}, {namePattern: spotify-tool, useAnnotations: true}]` — v1.1.x is a controller-runtime rewrite that only reconciles apps referenced by an `ImageUpdater` CR; the legacy `argocd-image-updater.argoproj.io/*` Application annotations are inert without one |
| Notes | Per-app annotations set `write-back-method: git:secret:argocd/ghcr-credentials` (not bare `git`, which defaults to ArgoCD's own repo creds — this repo has none, since it's added as a public/anonymous read-only source). `update-strategy: digest` with `image-list: alias=image:latest` (explicit tag needed — no constraint errors otherwise). Writes back to a per-app `.argocd-source-<app>.yaml` (ArgoCD's own parameter-override convention, auto-picked-up alongside the Kustomize path) pinning `image:latest@sha256:...` — not a change to the Deployment manifest itself |

### whoami (SSO smoke test)

| | |
|---|---|
| Namespace | `whoami` |
| URL | `https://whoami.lab.ryantaylor.tech` |
| Image | `traefik/whoami:latest` |
| Purpose | Verifies end-to-end SSO: Traefik → Authentik forward-auth → authenticated response with `X-Authentik-*` headers |
| Middleware | `authentik-forwardauth` (Traefik namespace, cross-namespace reference) |

### Open WebUI

| | |
|---|---|
| Namespace | `open-webui` |
| URL | `https://chat.lab.ryantaylor.tech` |
| Image | `ghcr.io/open-webui/open-webui:0.11.0` |
| Backend | Ollama on CT 170 (`OLLAMA_BASE_URL=http://10.0.1.170:11434`) |
| Auth | `authentik-forwardauth` middleware + `WEBUI_AUTH_TRUSTED_EMAIL_HEADER`/`WEBUI_AUTH_TRUSTED_NAME_HEADER` env vars, so Open WebUI auto-logs in from the forwarded headers instead of showing its own separate login screen |
| Storage | 5Gi PVC on `local-path` at `/app/backend/data` |
| Resources | req `cpu 200m / mem 1Gi`, lim `cpu 2 / mem 2Gi` — revised up from an initial `100m/512Mi`/`1/1Gi` guess after an OOMKill loading the default embedding model (`sentence-transformers`/PyTorch) on first boot |
| Secrets | `WEBUI_SECRET_KEY` via KSOPS (`kubernetes/apps/platform/open-webui/webui-secrets.sops.yaml`) |
| Cluster RBAC | Dedicated `open-webui-cluster-reader` ServiceAccount + ClusterRole, read-only (`get`/`list`/`watch` on pods/pods-log/events/nodes/namespaces/services/deployments/replicasets/statefulsets/daemonsets; no `secrets`, no write/exec/port-forward) — `rbac.yaml`. Backs a Kubernetes read-only "Tool" (`tools/k8s-readonly.py`) for log/status inspection from chat. Requires the `qwen2.5:3b` model, not `qwen2.5-coder:3b` — the coder variant doesn't reliably emit Ollama's structured `tool_calls` format despite `ollama show` listing "tools" as a capability. |

### Discord Music Bot

| | |
|---|---|
| Namespace | `music-bot` |
| Status | Phases A-D complete (Lavalink + bot deployed) |
| Discord server | Testing server (guild ID TBD to swap to production server before launch) |
| Lavalink | `ghcr.io/lavalink-devs/lavalink:4`, ClusterIP Service `lavalink.music-bot.svc.cluster.local:2333`, no IngressRoute — never leaves the cluster network |
| Lavalink plugins | LavaSrc `4.8.3` — Spotify source (single-track link resolution, client-credentials flow), Deezer source (primary audio, see below), and `ytdlp` source (fallback audio via yt-dlp binary). `dev.lavalink.youtube` (youtube-plugin) removed 2026-08-19 — every client (WEB, TV/OAuth, MWEB, ANDROID, IOS, etc.) failed for every track (bot detection / SABR-only formats / an open upstream bug) |
| Lavalink plugin cache | `lavalink-plugins` PVC (`local-path`, 200Mi) mounted at `/opt/Lavalink/plugins`; `fetch-plugins` initContainer seeds it from the plugins' GitHub release assets (idempotent, skips files that already exist) instead of relying on `maven.lavalink.dev` at every pod restart |
| yt-dlp binary | Fetched fresh into an `emptyDir` on every Lavalink pod start (`fetch-ytdlp` initContainer) — must be the standalone `yt-dlp_linux` (PyInstaller) build, not the plain `yt-dlp` zipapp; `ghcr.io/lavalink-devs/lavalink:4` is a JRE image with no `python3`, so the zipapp can't execute |
| Known gotcha | 2026-08-08 host reboot: lavalink crash-looped because it had no volume for `/opt/Lavalink/plugins`, so it re-downloaded both plugin jars from `maven.lavalink.dev` on every restart — that host was down, and the liveness probe killed the pod mid-download before it could bind port 2333. Fixed by adding the PVC + GitHub-sourced `fetch-plugins` initContainer above. Separately, plugin classloading itself stalled for 2+ minutes on one worker node in the first few minutes after the cluster-wide reboot (reproduced with a debug pod; ruled out disk speed — the same PVC read at 2GB/s once isolated — most likely scheduler/JIT contention from every pod on the node restarting at once) and cleared on its own; the relaxed liveness `initialDelaySeconds`/`failureThreshold` above gives it enough room to ride that out instead of getting killed mid-boot |
| Audio source | Deezer primary (`dzisrc:%ISRC%` → `dzsearch:%QUERY%`), YouTube (`ytdlp` search) as fallback when Deezer has no match. Deezer fixed the "wrong song" problem — ISRC-matched studio track instead of a YouTube search result that could land on a music video/lyric video/cover. Reverse-engineered, not officially supported by Deezer or distributed by LavaSrc: needs a `masterDecryptionKey` (not published anywhere in this repo or by LavaSrc — sourced externally) and an `arl` session cookie tied to an actual Deezer account, entered manually via `sops edit music-bot-secret.sops.yaml` (`deezer-master-decryption-key`, `deezer-arl` keys) — never committed in plaintext. Deliberately capped at `formats: [MP3_128, MP3_64]` (free-tier quality) so a free/burner account works — no Premium subscription tied to the account that ends up flagged. Use a burner account, not a personal one: the `arl` is a real login session and can be banned for automated/bot-like use; there is no way to make this fully safe, only lower the cost of losing the account. `arl` cookies also expire (observed ~90 days) and need periodic replacement |
| Bot app | `apps/music-bot/` — discord.py + Wavelink, image `ghcr.io/ryyyyan-taylor/homelab-music-bot`, built/pushed by `.github/workflows/music-bot.yaml`, auto-deployed via ArgoCD Image Updater (see "ArgoCD Image Updater" above) — pinned digest lives in the bot-managed `kubernetes/apps/platform/music-bot/.argocd-source-music-bot.yaml`, not in `bot-deployment.yaml` |
| Playlist/album resolution | Bot-side `SpotifyClient` (Authorization Code OAuth, own token — not LavaSrc) fetches the track list fast, then lazily resolves each track to audio as it enters a 5-track lookahead window. Needed because Spotify now blocks playlist/album reads for client-credentials (app-only) tokens — LavaSrc's only workaround does a slow extra HTTP call per track. This bot-side title/artist search is separate from LavaSrc's own `providers` chain (which only resolves Spotify/Apple/Deezer *links*), so it redoes the Deezer-then-YouTube fallback itself: playlist tracks carry an ISRC from Spotify (`external_ids`, free — same API call, no extra request) and resolve via exact-match `dzisrc:` first; album tracks (Spotify's simplified track objects have no `external_ids`) and any ISRC miss fall through to `dzsearch:`/`ytsearch:` text search, scanning the first 5 candidates and skipping ones that look like a remix/cover/karaoke/live version (title regex + normalized title/artist match) before falling back to YouTube, then to the first raw result if nothing looks clean. Single-track links still go straight through LavaSrc as before, so they only get the configmap's `dzisrc:%ISRC%`/`dzsearch:%QUERY%` provider chain, not this filtering. Search calls pass `source=None` to `wavelink.Playable.search()` — the query already carries its search prefix, and wavelink prepends its own default prefix (`ytmsearch:`) on top of any non-URL query otherwise, producing an unresolvable double-prefixed identifier. |
| Secrets | `music-bot/music-bot-secret` (SOPS: `music-bot-config/music-bot-secret.sops.yaml`) — `lavalink-password`, `spotify-client-id`, `spotify-client-secret`, `spotify-refresh-token`, `discord-bot-token`, `discord-guild-id`, `deezer-arl`, `deezer-master-decryption-key` |
| Spotify app | Reuses the user's existing pre-2024 Spotify app (also used by `~/Code/spotipy`), not a newly-registered one — new apps get a stricter Development Mode that 403s on `GET /playlists/{id}/tracks` even with a valid user token; this older app is grandfathered with full access. Used for both Lavalink's client-credentials config and the bot's OAuth. |
| Spotify OAuth setup | One-time interactive login via `scripts/spotify-oauth-setup.py` (run locally, not in-cluster) — mints a refresh token with scopes `playlist-read-private playlist-read-collaborative`; needs redirect URI `http://127.0.0.1:8888/callback` registered on the Spotify app |
| Resources (Lavalink) | req `cpu 200m / mem 384Mi`, lim `cpu 1 / mem 768Mi` — provisional, revise after observing steady-state (JVM app) |
| Resources (bot) | req `cpu 50m / mem 96Mi`, lim `cpu 250m / mem 256Mi` — provisional |
| Known gotcha | If playback fails with "Sign in to confirm you're not a bot", enable `oauth.enabled: true` under `plugins.youtube` in the ConfigMap — the plugin logs a device-code URL to pod logs to link an account |
| Known gotcha | Lavalink 4.2.x's `/version` endpoint requires the `Authorization` header — liveness/readiness probes use `tcpSocket`, not `httpGet`, since probe headers can't source a secret |

### Spotify Tool

| | |
|---|---|
| Namespace | `spotify-tool` |
| URL | `https://spotify.lab.ryantaylor.tech` |
| Source | `apps/spotify-tool/` — moved in from the standalone `~/Code/spotify-tool` repo (kept, unmodified, as a historical mirror) |
| Purpose | Custom Spotify library manager: artist-playlist ↔ liked-songs two-way sync, a combined-playlist builder, library browsing, MP3 playlist downloads, copy/paste track lists (paste matches `Title - Artist` lines to exact Spotify versions via `POST /api/search/match`: field-scoped search, artist must match, exact normalized title, version tags like remix/live/remaster must agree with the line, explicit preferred; inexact matches flagged for review with up to 5 alternatives; tracks already in the playlist or duplicated in the paste are skipped) |
| Architecture | Two Deployments, one ArgoCD app (same split as `music-bot`'s bot+Lavalink): `web` (Node/Express API + built React frontend, single container/image) and `downloader` (Python/spotdl/ffmpeg, internal-only), so the ffmpeg/spotdl dependency chain doesn't bloat the always-on web image |
| `web` | Image `ghcr.io/ryyyyan-taylor/homelab-spotify-tool-web`, built by `.github/workflows/spotify-tool.yaml`. Serves the built frontend and the `/api/*` Express routes from one process/pod. SQLite (session/token storage only — playlists are not cached locally) on a 512Mi `local-path` PVC at `/app/data` |
| `downloader` | Image `ghcr.io/ryyyyan-taylor/homelab-spotify-tool-downloader`, same workflow. Internal ClusterIP Service only (`downloader.spotify-tool.svc.cluster.local:8000`, no IngressRoute). Never calls Spotify: `web` fetches the playlist's track list with the user's token and POSTs it as a job; the downloader matches each track on YouTube Music (`ytmusicapi`, top 5 songs then videos, artist must match and duration within ±10s, otherwise listed in the zip's `failed.txt`), downloads with `yt-dlp` (Deno bundled as its JS runtime), converts to 320k MP3 with ffmpeg (turned down so the peak sits at -1dBFS: YouTube serves ~125kbps Opus whose decode overshoots 0dBFS on loud masters, audible as clipping), tags with `mutagen` (ID3v2.3 + v1: title, artist, album, album artist, date, track/disc number, ISRC and 640px Spotify cover art, all passed in from `web`), and zips (`ZIP_STORED`, each MP3 deleted as it's added). One job at a time (in-process queue), 4 tracks in parallel within a job (`TRACK_CONCURRENCY`; ~3s/track vs ~23s serial); job state is `job.json` per job so it survives restarts (in-flight jobs become `error: Interrupted by restart`). Storage: 15Gi `local-path` PVC `spotify-tool-downloads` at `/downloads`, `Recreate` strategy. local-path doesn't enforce PVC size, so the app does: refuses new jobs if used + ~10MB/track would exceed `MAX_STORAGE_GB` (15) or leave less than `MIN_FREE_GB` (5) free on the node disk. Finished/failed jobs are deleted after `RETENTION_DAYS` (3), checked hourly. `ephemeral-storage` limit 1Gi covers `$HOME=/tmp` caches |
| Secrets | `spotify-tool/spotify-tool-secret` (SOPS: `spotify-tool-config/spotify-tool-secret.sops.yaml`) — `spotify-client-id`, `spotify-client-secret`, `session-secret` |
| Spotify app | Its own Spotify app (not music-bot's grandfathered one), so it's subject to the Feb 2026 Web API changes: playlist `tracks`→`items`, `/playlists/{id}/items`, `/me/library` for save/remove/contains, search `limit` ≤ 10. `SpotifyService` normalizes responses back to the old shape. Redirect URI `https://spotify.lab.ryantaylor.tech/api/auth/callback` registered in the Developer Dashboard |
| Resources (web) | req `cpu 25m / mem 64Mi`, lim `cpu 300m / mem 256Mi` — provisional |
| Resources (downloader) | req `cpu 100m / mem 128Mi`, lim `cpu 3 / mem 1536Mi` — 4 concurrent tracks peak ~750Mi. yt-dlp spawns a ~300MB Deno process per video for YouTube JS challenges; 4 at once OOMKilled a 1Gi limit, so URL extraction is capped at `EXTRACT_CONCURRENCY` (2). Capping Deno's V8 heap instead crashes the solver (403s) |

### Filebrowser

| | |
|---|---|
| Namespace | `filebrowser` |
| Image | `ghcr.io/gtsteffaniak/filebrowser:2.0.0-stable` (FileBrowser Quantum — the maintained fork; the original `filebrowser/filebrowser` was archived 2026-09-01, no further releases/security patches) |
| URL | `https://files.lab.ryantaylor.tech` |
| Purpose | Quick drag-and-drop file upload/download with folder support — moving photos/videos between devices on the LAN |
| Auth | `noauth` mode (no login) — intentionally LAN/Tailscale-only, no Authentik forward-auth, no internet exposure |
| Storage | 5Gi PVC on `local-path`, mounted at `/home/filebrowser/data`. Files live under `data/files`, SQLite DB and cache alongside it |
| Config | `filebrowser-config` ConfigMap holds `config.yaml`; an initContainer copies it into the PVC (`/home/filebrowser/data/config.yaml`) and creates the `files`/`tmp` subdirectories on each pod start, since Quantum requires the source path to already exist and reads its config from a fixed path inside the data volume |
| Gotcha | The configured source **name** is `home`, not `files` — naming it `files` collides with the app's fixed `/files` route prefix, so the single-source auto-redirect lands on an unchanged URL, the router treats it as a no-op, and `state.req.source` never populates client-side, breaking uploads with "no source provided". A ConfigMap-only change (like this rename) doesn't change the Deployment's pod template, so `kubectl delete pod -n filebrowser -l app=filebrowser` is needed after editing `config.yaml` for it to take effect |

### Immich (Photos) — Decommissioned 2026-09-09

Torn down due to lack of use; the 1TB drive backing its library was freed for
other purposes. Kept below as a historical record of how it was built —
namespace, chart, Postgres, ArgoCD apps, secrets, and the `photos` IngressRoute
have all been removed from the cluster; the Talos `UserVolumeConfig` was
removed from `talos-worker-1` and the drive detached (`scsi1`) from VM 201 on
Proxmox. Drive itself was left with its XFS partition intact, not wiped.

| | |
|---|---|
| Namespace | `photos` (deleted) |
| Status | Phases A (Immich backend) + B (storage cutover) complete 2026-08-08. Decommissioned 2026-09-09. |
| URL | `photos.lab.ryantaylor.tech`, Authentik forward-auth (own login required past that — Immich has no trusted-header auto-login) |
| Chart | `immich-charts` 0.12.0 (repo `https://immich-app.github.io/immich-charts`), app `v2.6.3` — components `immich-server`, `immich-machine-learning`, `immich-valkey` (Deployments), release name `immich` |
| Postgres | Self-managed StatefulSet (`immich-postgres`, `photos-config`) — the chart doesn't bundle one. Image `ghcr.io/immich-app/postgres:14-vectorchord0.4.3-pgvectors0.2.0` (pinned to the same tag+digest as Immich's own `docker-compose.yml` for `v2.6.3`), needed for the VectorChord/pgvector extension CLIP search relies on. 10Gi on `local-path` (fast SSD) — not the photos drive. |
| Photo library storage | `immich-library` PVC → `photos-library-pv` (900Gi, `local-photos` StorageClass) → `/var/mnt/photos` on the dedicated 1TB drive on `talos-worker-1`. See Storage table and Talos Cluster section. |
| ML model cache | `local-path` PVC (10Gi), avoids re-downloading CLIP/facial-recognition models on every pod restart |
| Redis/queue | Chart's bundled `valkey` subchart, `emptyDir` — job queue only, fine to lose on restart |
| Secrets | `photos/photos-secrets` (SOPS: `photos-config/photos-secret.sops.yaml`) — `db-username`, `db-password`. No JWT/app secret needed (Immich's auth is its own first-run admin setup, not env-configured) |
| Resources | server req `cpu 500m / mem 1Gi`, lim `cpu 2 / mem 2Gi`; ML req `cpu 500m / mem 1Gi`, lim `cpu 2 / mem 3Gi`; postgres req `cpu 250m / mem 512Mi`, lim `cpu 1 / mem 1Gi`; valkey req `cpu 25m / mem 32Mi`, lim `cpu 250m / mem 128Mi` — all provisional, revise after observing steady-state |
| Known gotcha | The drive's ATA serial isn't forwarded through QEMU's raw block-device passthrough (shows as generic "QEMU HARDDISK" in Talos) — the `UserVolumeConfig` disk selector matches by size instead (`disk.size > 900u * 1024u * 1024u * 1024u`), since the only other disk on that node is the 64GB Talos install disk |
| Known gotcha | `talosctl apply-config` in this Talos version requires a full `v1alpha1 Config` document — adding a standalone document like `UserVolumeConfig` on its own needs `talosctl patch machineconfig --patch-file ...` instead |
| Known gotcha | The photo library PV/PVC is a plain k8s `local` volume with `nodeAffinity` (`local-photos` StorageClass, `kubernetes.io/no-provisioner`), not a second `local-path-provisioner` instance or a node-scoped path entry on the existing one — the latter would apply to *any* PVC landing on that node, not just Immich's. The scheduler places `immich-server` on `talos-2q4-izc` automatically via the bound PV's `nodeAffinity`; no explicit `nodeSelector` needed. |

### Semaphore

| | |
|---|---|
| Version | 16.2.2 (chart) / v2.18.3 (app) |
| Namespace | `semaphore` |
| Helm repo | `https://semaphoreui.github.io/charts` |
| URL | `https://semaphore.lab.ryantaylor.tech` |
| Database | SQLite at `/var/lib/semaphore/database.sqlite` (2Gi PVC `semaphore-data`) |
| Working dirs | 5Gi PVC on `local-path` (Helm-managed, task clone dirs at `/tmp/semaphore/`) |
| Auth | Authentik OIDC (primary) + local `semaphore-admin` break-glass account |
| OIDC provider | `authentik` — discovery via `https://authentik.lab.ryantaylor.tech/application/o/semaphore/` |
| OIDC redirect | `https://semaphore.lab.ryantaylor.tech/api/auth/oidc/authentik/redirect` |
| Secrets | `semaphore/semaphore-secrets` (SOPS: `semaphore-config/semaphore-secrets.sops.yaml`) |
| Secret keys | `admin-username`, `admin-password`, `admin-email`, `admin-fullname`, `oidc-providers` |
| IngressRoute | `semaphore-config/ingressroute.yaml` — deployed at wave 21 before Helm pods start |
| **Semaphore project** | `homelab` (project ID 1) — sources `https://github.com/ryyyyan-taylor/homelab.git` |
| **Environment** | `homelab` (env ID 1) — provides `SOPS_AGE_KEY`, `TF_VAR_proxmox_*`, `ANSIBLE_HOST_KEY_CHECKING` |
| **Inventory** | `proxmox-lxcs` — file-based `ansible/inventory/` (static + Proxmox dynamic) |
| **Task templates** | "Update all LXCs", "Update game servers", "Configure Proxmox host" |
| **Wrapper scripts** | `scripts/semaphore/*.sh` — handle sops install + exit code mapping |
| **Known quirk** | CLI (`semaphore user add`) defaults to `$HOME/<interface>` DB, not the SQLite PVC. If break-glass user is lost after PVC deletion, re-insert via Python: `kubectl exec ... -- python3 -c "import sqlite3; ...INSERT INTO user..."` |

### Homelab Dash

| | |
|---|---|
| Namespace | `dash` |
| Image | `ghcr.io/ryyyyan-taylor/homelab-dash:latest` (built by CI on push to `main`), auto-deployed via ArgoCD Image Updater (see "ArgoCD Image Updater" above) — pinned digest lives in the bot-managed `kubernetes/apps/platform/dash/.argocd-source-dash.yaml` |
| URL | `https://dash.lab.ryantaylor.tech` |
| Auth | None — internal only via Tailscale |
| Source | `apps/dash/` — Go backend + Svelte 5 frontend, single static binary with embedded dist |
| ArgoCD apps | `dash-config` (wave 18) — SOPS secrets; `dash` (wave 19) — Deployment + Service + IngressRoute |
| **Backend routes** | `GET /api/proxmox` — Proxmox node/VM summary |
| | `GET /api/k8s` — Kubernetes nodes + workload summary |
| | `GET /api/smokeping?hours=24&min_loss=2` — grouped loss events from the smokeping `rrd-api` sidecar |
| | `GET /api/semaphore` — Semaphore task templates with last-run status |
| | `POST /api/semaphore/run/{templateID}` — trigger a Semaphore task, returns `{"task_id": N}` |
| | `GET /api/semaphore/tasks/{taskID}` — poll task status |
| | `GET /api/semaphore/tasks/{taskID}/output` — fetch task log lines |
| | `GET /api/shell/ws` (WebSocket) — SSH terminal for `type=node` or `type=lxc`; PTY size from `cols`/`rows` query params |
| | `GET /api/shell/vncproxy` — calls Proxmox vncproxy, returns `{ticket, port}` |
| | `GET /api/shell/vnc` (WebSocket) — transparent proxy to Proxmox vncwebsocket; `binary` subprotocol |
| **Env vars** | `PROXMOX_URL` (default `https://10.0.1.135:8006`), `PROXMOX_TOKEN` (from `dash-proxmox` secret) |
| | `SMOKEPING_URL` (default `http://smokeping.smokeping.svc.cluster.local:8081`) |
| | `SEMAPHORE_URL` (default `http://semaphore.semaphore.svc.cluster.local:3000`), `SEMAPHORE_TOKEN` (from `dash-semaphore` secret), `SEMAPHORE_PROJECT_ID` (default `1`) |
| | `SHELL_SSH_KEY` (from `dash-ssh` secret, optional) — SSH private key for terminal connections |
| **Secrets** | `dash/dash-proxmox` — key `token` (Proxmox API token); SOPS: `dash-config/proxmox-secret.sops.yaml` |
| | `dash/dash-semaphore` — key `token` (Semaphore Bearer token); SOPS: `dash-config/semaphore-secret.sops.yaml` |
| | `dash/dash-ssh` — key `private_key` (SSH private key PEM); not in repo — `kubectl create secret generic dash-ssh -n dash --from-file=private_key=$HOME/.ssh/id_ed25519`; `optional: true` so pod starts without it |
| **Tabs** | Proxmox (nodes + VMs), Kubernetes (nodes + workloads), Semaphore (template cards with Run buttons + live log), Network (smokeping loss events), Shell (SSH terminal + VNC console) |
| **Network tab** | Table of loss events (start/end/duration, severity (by worst round: minor < 20%, degraded >= 20%, outage >= 50%), peak average loss %, worst-round loss % (worst single 10s round in a bucket, from the MAX RRA — 100% means a full 10s drop), peak RTT, upstream-vs-LAN scope) over 6h/24h/3d/7d (mixed resolution: the last 2h comes from the 10s RRA for 10s event precision, older data from the 2 min RRA since the 10s tier only holds ~2.8h; the Go client stitches the two and merges events across the boundary, and events from coarse buckets show a "±2m" marker). Events are lossy smokeping buckets (>= 2% loss) merged across targets; "LAN" if the router target is affected, otherwise "Upstream / ISP". Loads on tab open, on range change, and every 60 s. |
| **Mobile layout** | Responsive below 768px: header wraps with a scrollable tab nav; Proxmox, Kubernetes and Network tables become stacked cards; Kubernetes/Semaphore/Shell panes stack vertically (list capped at 30dvh, output/terminal at 50–55dvh); terminal font drops to 12px |
| **Semaphore tab** | Template cards show last-run status badge + timestamp. Run button triggers task, polls every 2 s, streams output in collapsible log panel. |
| **Shell tab** | Left sidebar: Proxmox host + LXC containers (SSH terminal) + QEMU VMs (VNC console), each with CPU/RAM bars. Stopped items grayed out. SSH sessions dial the host directly over the LAN; VNC proxied through Go backend via Proxmox vncwebsocket. |

---

## LXC Service Details

### Pi-hole (CT 160)

| | |
|---|---|
| Version | v6 |
| IP | `10.0.1.160` |
| DNS port | :53 (host networking) |
| Web UI | `https://pihole.lab.ryantaylor.tech/admin` |
| Auth | Authentik forward-auth (`pihole-proxy` app) — built-in admin password disabled |
| Wildcard DNS | `address=/.lab.ryantaylor.tech/10.0.1.210` |
| DNS config method | Pi-hole v6 FTL CLI — `/etc/dnsmasq.d/` is ignored in v6 |
| Query DB retention | `database.maxDBdays = 7` (was 91 — see gotcha below) |
| Rate limiting | Disabled (`dns.rateLimit.count = 0`) — originally because the old Velop router proxied all LAN DNS as `10.0.1.1`, so a per-client limit throttled the whole house during its IQUERY floods. Since the 2026-11-28 router swap clients query Pi-hole directly, so a per-client limit could be re-enabled |

To update DNS entries (run on Proxmox host):
```bash
pct exec 160 -- /usr/bin/pihole-FTL --config misc.dnsmasq_lines '["address=/.lab.ryantaylor.tech/10.0.1.210"]'
pct exec 160 -- /usr/local/bin/pihole reloaddns
```

**Known gotcha — per-minute DNS stall (fixed 2026-11-10):** with 91-day retention `pihole-FTL.db` grew to ~930 MB. On this 512 MB / 1-core LXC it couldn't stay in page cache, so FTL's once-a-minute DB job re-read it from disk (~35–40 MB/s, 100% CPU) and stopped answering DNS for ~7s at :01–:08 every minute — sites were slow on first load network-wide. Fixed by cutting retention to 7 days and recreating the DB. If it recurs, check `ls -la /etc/pihole/pihole-FTL.db` size first.

### Tailscale Subnet Router (CT 161)

| | |
|---|---|
| IP | `10.0.1.161` |
| Advertises | `10.0.1.0/24` |
| Type | Privileged LXC |

### Game Servers

| CT | Game | Port | Notes |
|---|---|---|---|
| 151 | Corekeeper | TBD | Internet-exposed |
| 152 | Minecraft | TCP 25565 | Internet-exposed |
| 153 | Terraria | TCP 7777 | Internet-exposed |
| 154 | Factorio | UDP 34197 | Internet-exposed; first UDP forward on the router |

All four run **LinuxGSM**. The Ansible roles for 151–153 only template config
(`Verify LGSM is installed` guard) — LinuxGSM was bootstrapped by hand there. The
`factorio` role performs the install itself and is fully idempotent.

| | |
|---|---|
| LGSM title | `fctrserver` |
| LGSM user | `fctrserver` (`/home/fctrserver`) |
| Instance config | `/home/fctrserver/lgsm/config-lgsm/fctrserver/fctrserver.cfg` |
| Server settings | `/home/fctrserver/serverfiles/data/fctrserver.json` |
| Mod list | `/home/fctrserver/serverfiles/mods/mod-list.json` — no third-party mods. Tried EMOF/Doodle/Todo-List 2026-10-01, reverted same day: any non-DLC mod flips Factorio's achievement tracking to `achievements-modded.dat`, which never syncs to Steam, and Steam achievements matter to the player |
| Save | `/home/fctrserver/serverfiles/save1.zip` — currently the `10-2026_start` world, uploaded from `ryan-desktop` 2026-10-01. The filename is fixed by LGSM's `startparameters`, so the world's own name is not recoverable from the path; the install-generated throwaway world is kept alongside as `save1.zip.generated-20261001`. |
| RCON | `34198` (password in `group_vars/game_servers/secrets.sops.yaml`) |
| Expansion | Space Age (`space-age`, `quality`, `elevated-rails`) |
| Visibility | `public: false` — unlisted, password-gated |
| Start/stop | `su - fctrserver -c './fctrserver start'` (no systemd unit, `start_on_boot = false`) |

- Known gotcha | **`servercfg="${selfname}.json"`.** LinuxGSM's `fctrserver/_default.cfg` passes `--server-settings ${serverfiles}/data/${selfname}.json`, so settings must live in `data/fctrserver.json`. Editing the shipped `server-settings.json` has **no effect**.
- Note | **`fctrserver auto-install` does create the map**, contrary to what LinuxGSM's `_default.cfg` implies. LGSM v26.2.0 runs `factorio --create ${serverfiles}/save1` during install, so `save1.zip` exists before Ansible gets there. The role still carries a `creates`-guarded create-map task as insurance for a future LGSM version that drops this; on a normal build it is always skipped.
- Note | **The Space Age mods ship in `serverfiles/data/`, not `serverfiles/mods/`.** `data/` holds `base`, `core`, `space-age`, `quality`, `elevated-rails` as part of the headless tarball, and they are enabled by default — the binary identifies itself as `2.0.77 (build 84539, linux64, headless, space-age)`. `mods/` starts empty and is only for third-party mods. This is why the install-time save is a full Space Age world even though Ansible templates `mod-list.json` afterwards. Verify with `grep "Loading mod" serverfiles/factorio-current.log` — a correct world loads `elevated-rails`, `quality`, and `space-age`.
- Known gotcha | **`jq` and `bc` are hard requirements.** LGSM parses `fctrserver.json` with `jq` to resolve the server name and ports; without it `./fctrserver details` reports every field as `NOT SET` and the server starts unnamed. Neither is in the Debian 13 standard template, so the role installs both explicitly.
- Known gotcha | **LGSM reports `lib32gcc-s1`, `lib32stdc++6`, and `netcat-openbsd` as missing dependencies on every start. This is cosmetic.** The lib32 packages are for 32-bit steamcmd titles and are irrelevant to Factorio's native 64-bit headless build — installing them would enable i386 multiarch for nothing. `netcat-openbsd` is a false positive: it *is* installed (`nc` resolves), LGSM's dep check just misreads it on trixie.
- Known gotcha | **Space Age ownership is checked per-player on join.** Everyone connecting must own the DLC, and `require_user_verification: true` is what lets Factorio's auth service perform that check. "Unlisted" does **not** mean "no internet dependency" — friends connect by IP but still authenticate against factorio.com.
- Known gotcha | **LinuxGSM's `stoponbackup` defaults to `on`.** A LinuxGSM backup cron would stop the running server mid-game, so none is configured; Factorio's own `autosave_interval` (5 min) / `autosave_slots` (10) cover in-session loss.
- Known gotcha | **No game server has backups at any layer** — no `vzdump`, no PBS job, no snapshot schedule. World data lives only on the LXC rootfs. Tracked as PLAN.md Phase 4.
- Known gotcha | **Mod portal downloads require an authenticated factorio.com account.** `mods.factorio.com`'s metadata API (`/api/mods/<name>`) is public, but actual file downloads 403 without a logged-in session/token. If mods are added again, download by hand (checking the release's `sha1` from the API against the downloaded file) and check the zip into `ansible/roles/factorio/files/mods/` — not fetched at provision time. Also note the current stable headless build is `2.0.77` — `2.1.x` is the **experimental** branch (`factorio.com/api/latest-releases`), so pick mod releases whose `info_json.factorio_version` is `2.0`, not whatever the portal's default/latest tab shows.
- Known gotcha | **Any non-DLC mod disables Steam achievement sync.** Factorio tracks achievements in two files — `achievements.dat` (vanilla) and `achievements-modded.dat` (modded) — and only the former reports to Steam. Space Age, Quality, and Elevated Rails are official content and don't count as "modded"; any mod from the portal does, even a small QoL one. In-game progress (research, rockets, etc.) is unaffected either way — only the Steam achievement popup/profile sync stops. This is why the server stays mod-free.
- Known gotcha | **`-e base_manage_rt_user=false` is required on _every_ run, not just the first.** `roles/base` runs before `sssd` and its "Ensure rt home directory exists" task fails with `chown failed: failed to look up user rt`. On CT 154 there is no local `rt` user and the Authentik LDAP outpost that would supply one is broken (see `docs/known-issues.md`), so the task fails on every pass and the `factorio` play never runs. Confirmed 2026-09-30: a run without the flag fails at `base` with `failed=1`, and the Factorio tasks are never reached.
- Known gotcha | **`fctrserver update` extracts the new tarball over the old `data/` tree and leaves stale files behind.** Updating 2.0.77 → 2.1.23 (2026-10-24; 2.1 is now stable) failed to start with `Failed to load mod "quality": ... default_icon_size (a nil value)` because 2.0 `quality/data-updates.lua` and `prototypes/recycling.lua` survived while 2.1 moved recycling into the new `recycler` mod. Fix: replace the stock mod dirs (`base core elevated-rails quality recycler space-age`) under `serverfiles/data/` with fresh copies from the tarball, keeping `fctrserver.json`. Save first with RCON `/server-save`.

---

## Secrets & Keys

| Secret | Location | Notes |
|---|---|---|
| Age private key (local) | `~/.config/sops/age/keys.txt` | Used to encrypt/decrypt all SOPS files |
| Age public key | `age1pht0t0fr9gr8tf2vqm5y4s8lrg6g2xtql5m2xgzm4lv38mhaqfsslekwsa` | In `.sops.yaml` |
| Age private key (in-cluster) | `argocd/ksops-age-key` Secret | Mounted into ArgoCD repo-server sidecar |
| Cloudflare API token | `cert-manager-config/cloudflare-token.sops.yaml` | DNS-01 challenge for cert-manager |
| Talos secrets | `kubernetes/talos/secrets.sops.yaml` | Cluster bootstrap secrets |
| Authentik secrets | `authentik-config/authentik-secrets.sops.yaml` | secret-key + postgres passwords |
| ghcr-credentials | `argocd/ghcr-credentials` Secret (not in repo — create manually) | GitHub PAT (`repo` + `read:packages` scope) — pulls from ghcr.io and doubles as ArgoCD Image Updater's git write-back credentials |
| Semaphore secrets | `semaphore-config/semaphore-secrets.sops.yaml` | Admin credentials + Authentik OIDC client ID/secret |
| Dash secrets | `dash-config/proxmox-secret.sops.yaml` | Proxmox API token for `dash-proxmox` secret in `dash` namespace |
| | `dash-config/semaphore-secret.sops.yaml` | Semaphore Bearer API token for `dash-semaphore` secret in `dash` namespace |
| Dash SSH key | `dash/dash-ssh` Secret (not in repo — create manually) | SSH private key for Shell tab terminal connections; optional — pod starts without it |

## Cluster Rebuild

See `MIGRATION.md` in the repo root for the full step-by-step rebuild guide. High-level order:

1. Terraform destroy + apply Talos VMs (use `-target` for the 3 VM resources)
2. Generate fresh Talos secrets + machine configs, SOPS-encrypt, commit
3. `talosctl apply-config --insecure` to each node, then `talosctl bootstrap`
4. `kubectl apply -k kubernetes/bootstrap/argocd/` — install ArgoCD with KSOPS CMP
5. `kubectl -n argocd create secret generic ksops-age-key --from-file=keys.txt=~/.config/sops/age/keys.txt`
6. `kubectl apply -f kubernetes/bootstrap/root-app.yaml` — ArgoCD syncs all apps in wave order
7. Reconfigure Authentik (postgres PV is lost on rebuild — ~10 min of UI work)

// dshforge configuration: environment overrides over sane defaults.
import fs from 'node:fs';
import path from 'node:path';

function int(v, dflt) { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : dflt; }
function intOrZero(v, dflt) { const n = Number(v); return Number.isInteger(n) && n >= 0 ? n : dflt; }

export const CFG = {
  hubHost: process.env.HUB_HOST ?? '0.0.0.0',
  hubPort: int(process.env.HUB_PORT, 3080),

  dataDir: process.env.DSHFORGE_DATA ?? '/var/lib/dshforge/data',
  baseDir: process.env.DSHFORGE_BASE ?? '/var/lib/dshforge/base',
  tenantDir: process.env.DSHFORGE_TENANTS ?? '/var/lib/dshforge/tenants',

  // Tenant address pool on br-hub (gateway is .1; machines take .10+).
  subnet: '10.66.0',
  ipFrom: int(process.env.DSHFORGE_IP_FROM, 10),
  ipTo: int(process.env.DSHFORGE_IP_TO, 250),

  // Port INSIDE the container: dsh listens on loopback here, socat relays
  // <ip>:RELAY_PORT -> 127.0.0.1:DSH_PORT.
  dshPort: int(process.env.DSHFORGE_DSH_PORT, 8080),
  relayPort: int(process.env.DSHFORGE_RELAY_PORT, 8081),

  // Per-machine cgroup limits (systemd properties).
  // Leave headroom above guest RAM for QEMU and kernel accounting.
  memoryMax: process.env.DSHFORGE_MEMORY_MAX ?? '4G',
  cpuQuota: process.env.DSHFORGE_CPU_QUOTA ?? '200%',
  tasksMax: int(process.env.DSHFORGE_TASKS_MAX, 256),

  rootStrategy: (process.env.DSHFORGE_ROOT_STRATEGY ?? 'auto'), // auto|overlay|copy (nspawn backend)

  // Virtualization backend: 'kvm' (micro-VM per tenant, current default) or
  // 'nspawn' (containers). Service unit sets DSHFORGE_BACKEND=kvm explicitly;
  // keep CLI invocations on the same backend.
  backend: process.env.DSHFORGE_BACKEND ?? 'kvm',
  vmDir: process.env.DSHFORGE_VM_DIR ?? '/var/lib/dshforge/vm',
  // Existing tenant overlays retain their original backing image. Deploy a
  // patched image here before switching new provisions, avoiding any mutation
  // of an image currently backing a running tenant.
  // NOTE: keep in sync with the systemd unit env (DSHFORGE_VM_BASE_IMAGE);
  // CLI invocations don't inherit unit env, so this fallback must point at
  // the SAME image the hub provisions from.
  vmBaseImage: process.env.DSHFORGE_VM_BASE_IMAGE ?? '/var/lib/dshforge/vm/base-v2.qcow2',
  vmMem: process.env.DSHFORGE_VM_MEM ?? '3584M',
  vmSmp: int(process.env.DSHFORGE_VM_SMP, 4),
  vmDataSize: process.env.DSHFORGE_VM_DATA_SIZE ?? '10G',

  idleCullMs: intOrZero(process.env.IDLE_CULL_MS, 4 * 3600 * 1000),
  sessionTtlMs: int(process.env.SESSION_TTL_MS, 7 * 24 * 3600 * 1000),
  spawnTimeoutMs: int(process.env.SPAWN_TIMEOUT_MS, 90_000),
  cookieName: 'dshforge_session',
};

export function ensureDirs() {
  for (const d of [CFG.dataDir, path.join(CFG.dataDir, 'logs')]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

export function machineName(tenant) {
  return `dsh-${tenant}`;
}

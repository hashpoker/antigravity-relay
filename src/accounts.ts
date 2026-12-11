import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, readdirSync, statSync, chmodSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fetchJson } from './net.ts';
import { ROOT, log, now, sleep, type Config } from './util.ts';

export type Account = {
  id: string;
  email?: string;
  refresh_token: string;
  access_token?: string;
  expiry?: number;
  project_id?: string;
  client_id?: string;
  client_secret?: string;
  enabled: boolean;
  weight: number;
  maxConcurrency?: number;
  userAgent?: string;
  proxy?: string;
  /** runtime state */
  inFlight: number;
  cooldownUntil: number;
  modelCooldown: Record<string, number>;
  consecutiveErrors: number;
  lastUsed: number;
  quotaRemaining?: number;
  availableModels?: string[];
  tier?: string;
  lastError?: string;
  refreshing?: Promise<string>;
  /** consecutive invalid_grant refresh failures; >= 3 marks the token revoked */
  refreshFailures?: number;
  /** refresh token proven revoked: skip token refreshes until reload */
  refreshRevoked?: boolean;
  /** per-(model,kind) timestamps for concurrent failure deduplication */
  lastFailWindow?: Record<string, number>;
  /** file this account was loaded from (undefined for AGY_ACCOUNTS_JSON); used by persistTokens */
  source?: string;
};

function normalize(raw: any, index: number, cfg: Config): Account {
  const a: Account = {
    id: String(raw.id || raw.email || `acct-${index + 1}`),
    email: raw.email,
    refresh_token: String(raw.refresh_token || raw.refreshToken || ''),
    access_token: raw.access_token || raw.accessToken,
    expiry: raw.expiry || raw.expiry_date || raw.expires_at,
    project_id: raw.project_id || raw.projectId || raw.project,
    client_id: raw.client_id || raw.clientId || cfg.upstream.clientId,
    client_secret: raw.client_secret || raw.clientSecret || cfg.upstream.clientSecret,
    enabled: raw.enabled !== false,
    weight: Number(raw.weight ?? 1),
    maxConcurrency: raw.maxConcurrency ?? raw.max_concurrency,
    userAgent: raw.userAgent || raw.user_agent || cfg.upstream.userAgent,
    proxy: raw.proxy || undefined,
    inFlight: 0,
    cooldownUntil: 0,
    modelCooldown: {},
    consecutiveErrors: 0,
    lastUsed: 0,
    refreshFailures: 0,
    refreshRevoked: false,
  };
  if (!a.refresh_token && !a.access_token) log('warn', `account ${a.id} has no credentials`);
  return a;
}

export function loadAccounts(cfg: Config): Account[] {
  let raw: any[] = [];
  const sources: (string | undefined)[] = [];
  const envJson = process.env.AGY_ACCOUNTS_JSON;
  if (envJson) {
    const parsed = JSON.parse(envJson);
    raw = Array.isArray(parsed) ? parsed : (parsed.accounts || []);
  } else {
    const path = resolve(ROOT, cfg.accountsFile || 'config/accounts.json');
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      for (const e of Array.isArray(parsed) ? parsed : (parsed.accounts || [])) { raw.push(e); sources[raw.length - 1] = path; }
    }
    const dir = resolve(ROOT, cfg.accountsDir || 'config/accounts');
    if (existsSync(dir) && statSync(dir).isDirectory()) {
      for (const name of readdirSync(dir).sort()) {
        if (!name.endsWith('.json')) continue;
        const fp = join(dir, name);
        try {
          const parsed = JSON.parse(readFileSync(fp, 'utf8'));
          const stem = basename(name, '.json');
          const entries = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.accounts) ? parsed.accounts : [parsed]);
          for (const e of entries) {
            if (e && typeof e === 'object') { raw.push({ id: e.id || e.email || stem, ...e }); sources[raw.length - 1] = fp; }
          }
        } catch (e: any) {
          log('warn', `skipping unreadable account file ${name}: ${e.message}`);
        }
      }
    }
  }
  const seen = new Set<string>();
  const out: Account[] = [];
  for (let i = 0; i < raw.length; i++) {
    const a = normalize(raw[i], i, cfg);
    if ((!a.refresh_token && !a.access_token) || seen.has(a.id)) continue;
    seen.add(a.id);
    a.source = sources[i];
    out.push(a);
  }
  return out;
}

function statePath(cfg: Pick<Config, 'stateFile'>): string {
  return resolve(ROOT, cfg.stateFile || 'config/runtime-state.json');
}

function loadRuntimeStateFromPath(path: string, accounts: Account[]): void {
  if (!existsSync(path)) return;
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    const t = now();
    for (const a of accounts) {
      const saved = doc?.[a.id];
      if (!saved || typeof saved !== 'object') continue;
      if (!a.project_id && typeof saved.project_id === 'string' && saved.project_id) a.project_id = saved.project_id;
      if (Number(saved.cooldownUntil) > t) a.cooldownUntil = Math.max(a.cooldownUntil, Number(saved.cooldownUntil));
      if (saved.modelCooldown && typeof saved.modelCooldown === 'object') {
        for (const [m, until] of Object.entries(saved.modelCooldown)) {
          if (Number(until) > t) a.modelCooldown[m] = Math.max(a.modelCooldown[m] || 0, Number(until));
        }
      }
    }
  } catch (e: any) {
    log('warn', `runtime state unreadable, starting fresh: ${e.message}`);
  }
}

function serializeState(accounts: Account[]): string {
  const t = now();
  const out: Record<string, any> = {};
  for (const a of accounts) {
    const activeModels: Record<string, number> = {};
    for (const [m, until] of Object.entries(a.modelCooldown || {})) {
      if (until > t) activeModels[m] = until;
    }
    if (a.project_id || a.cooldownUntil > t || Object.keys(activeModels).length) {
      out[a.id] = {
        ...(a.project_id ? { project_id: a.project_id } : {}),
        ...(a.cooldownUntil > t ? { cooldownUntil: a.cooldownUntil } : {}),
        ...(Object.keys(activeModels).length ? { modelCooldown: activeModels } : {}),
      };
    }
  }
  return JSON.stringify(out, null, 2);
}

function writeRuntimeStateToPath(path: string, accounts: Account[]): void {
  const tmp = `${path}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(tmp, serializeState(accounts));
  renameSync(tmp, path);
}

/** Restore non-secret runtime state (project_id + active cooldowns) across restarts. */
export function loadRuntimeState(cfg: Pick<Config, 'stateFile'>, accounts: Account[]): void {
  loadRuntimeStateFromPath(statePath(cfg), accounts);
}

export function flushRuntimeState(cfg: Pick<Config, 'stateFile'>, accounts: Account[]): void {
  writeRuntimeStateToPath(statePath(cfg), accounts);
}

/** Instance-scoped runtime state persistence (isolated across tests and multi-instance runs). */
export class RuntimeStateStore {
  private path: string;
  private timer?: NodeJS.Timeout;
  private saving = false;
  private dirty = false;
  private lastAccounts?: Account[];

  constructor(cfg: Pick<Config, 'stateFile'>) {
    this.path = statePath(cfg);
  }

  reload(cfg: Pick<Config, 'stateFile'>): void {
    this.path = statePath(cfg);
  }

  load(accounts: Account[]): void {
    loadRuntimeStateFromPath(this.path, accounts);
  }

  scheduleSave(accounts: Account[]): void {
    this.lastAccounts = accounts;
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.saveAsync(); }, 1000);
    this.timer.unref?.();
  }

  private async saveAsync(): Promise<void> {
    if (this.saving || !this.lastAccounts) return;
    this.saving = true;
    try {
      while (this.dirty && this.lastAccounts) {
        this.dirty = false;
        const path = this.path;
        const tmp = `${path}.tmp`;
        await mkdir(dirname(path), { recursive: true });
        await writeFile(tmp, serializeState(this.lastAccounts));
        await rename(tmp, path);
      }
    } catch (e: any) {
      log('warn', `async runtime state save failed: ${e.message}`);
    } finally {
      this.saving = false;
    }
  }

  flush(accounts = this.lastAccounts): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.dirty = false;
    if (!accounts) return;
    writeRuntimeStateToPath(this.path, accounts);
  }
}

/** Atomic write of a credentials file, owner-only (0600) even if the tmp file already existed. */
function writeSecretFile(path: string, text: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** Write refreshed credentials back to each account's own source file (accountsFile or accountsDir/*.json). */
// shortcut: runs after each metadata refresh, so a rotated refresh_token waits up to quotaRefreshMs; call it from ensureAccessToken if that gap matters
export function persistTokens(_cfg: Config, accounts: Account[]): void {
  if (process.env.AGY_PERSIST_TOKENS !== '1') return;
  const bySource = new Map<string, Account[]>();
  for (const a of accounts) if (a.source) bySource.set(a.source, [...(bySource.get(a.source) || []), a]);
  for (const [path, list] of bySource) {
    try {
      const original = JSON.parse(readFileSync(path, 'utf8'));
      const entries: any[] = Array.isArray(original) ? original : (Array.isArray(original?.accounts) ? original.accounts : [original]);
      const stem = basename(path, '.json');
      for (const a of list) {
        const slot = entries.find((x: any) => x && String(x.id || x.email || stem) === a.id);
        if (!slot) continue;
        slot.access_token = a.access_token;
        slot.expiry = a.expiry;
        slot.project_id = a.project_id;
        if (a.refresh_token) slot.refresh_token = a.refresh_token;
      }
      writeSecretFile(path, JSON.stringify(original, null, 2));
    } catch (e: any) {
      log('warn', `token persist skipped for ${basename(path)}: ${e.message}`);
    }
  }
}

/** Single-flight OAuth refresh. Never logs token material. */
export async function ensureAccessToken(a: Account, cfg: Config, force = false): Promise<string> {
  const skew = 90_000;
  if (!force && a.access_token && (!a.expiry || a.expiry - now() > skew)) return a.access_token;
  if (a.refreshRevoked) {
    const err: any = new Error(`token_refresh_revoked: ${a.id} refresh token was revoked; re-authorize with 'npm run login' and reload the relay`);
    err.status = 401;
    err.kind = '401';
    throw err;
  }
  if (a.refreshing) return a.refreshing;
  a.refreshing = (async () => {
    if (!a.refresh_token) {
      if (a.access_token) return a.access_token;
      throw new Error('account has neither refresh_token nor access_token');
    }
    const body = new URLSearchParams({
      client_id: a.client_id || cfg.upstream.clientId,
      client_secret: a.client_secret || cfg.upstream.clientSecret,
      refresh_token: a.refresh_token,
      grant_type: 'refresh_token',
    }).toString();
    const res = await fetchJson(cfg.upstream.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      timeoutMs: 30000,
      proxy: a.proxy,
    });
    if (res.status !== 200 || !res.data?.access_token) {
      const detail = String(res.data?.error_description || res.data?.error || res.raw || '').slice(0, 200);
      log('error', `token refresh failed for ${a.id}: ${res.status} ${detail}`);
      if (res.status === 400 && String(res.data?.error || '') === 'invalid_grant') {
        a.refreshFailures = (a.refreshFailures || 0) + 1;
        if (a.refreshFailures >= 3 && !a.refreshRevoked) {
          a.refreshRevoked = true;
          a.cooldownUntil = Math.max(a.cooldownUntil, now() + 24 * 3600 * 1000);
          log('warn', `refresh token for ${a.id} looks revoked (invalid_grant x${a.refreshFailures}); re-authorize with 'npm run login' and reload the relay`);
        }
      }
      const err: any = new Error(`token_refresh_failed: ${res.status} ${detail}`);
      err.status = res.status;
      err.kind = res.status === 400 || res.status === 401 ? '401' : '5xx';
      throw err;
    }
    a.access_token = res.data.access_token;
    a.expiry = now() + Number(res.data.expires_in || 3600) * 1000;
    a.refreshFailures = 0;
    if (res.data.refresh_token && res.data.refresh_token !== a.refresh_token) a.refresh_token = res.data.refresh_token;
    log('debug', `refreshed access token for ${a.id}`);
    return a.access_token as string;
  })();
  try { return await a.refreshing; }
  finally { a.refreshing = undefined; }
}

/** Project discovery is cached per account: it is a per-account fingerprint field, not a per-request one. */
export async function ensureProjectId(a: Account, cfg: Config, token: string): Promise<string | undefined> {
  if (a.project_id) return a.project_id;
  const base = cfg.upstream.baseUrls[0];
  // One retry: a transient failure here degrades every later request (no
  // project field), so a second attempt is worth the extra second.
  let res: any;
  let lastErr: any;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetchJson(`${base}/${cfg.upstream.apiVersion}:loadCodeAssist`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'authorization': `Bearer ${token}`, 'user-agent': a.userAgent || cfg.upstream.userAgent },
        body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY', ...cfg.upstream.metadata } }),
        timeoutMs: 30000,
        proxy: a.proxy,
      });
      if (res.status < 500) break;
      lastErr = new Error(`loadCodeAssist ${res.status}`);
      res = undefined;
    } catch (e: any) {
      lastErr = e;
      res = undefined;
    }
    if (attempt === 0) await sleep(1000);
  }
  if (!res) {
    log('warn', `project discovery failed for ${a.id}: ${lastErr?.message || 'unknown error'}`);
    return undefined;
  }
  const project = res.data?.cloudaicompanionProject;
  if (typeof project === 'string' && project) { a.project_id = project; return project; }
  const tier = res.data?.allowedTiers?.find?.((t: any) => t.isDefault)?.id;
  if (tier) a.tier = tier;
  log('warn', `project discovery returned no id for ${a.id}, continuing without project field`);
  return undefined;
}

/** Low-frequency metadata refresh; never on the request hot path. */
export async function refreshMetadata(a: Account, cfg: Config, token: string): Promise<void> {
  const base = cfg.upstream.baseUrls[0];
  const headers = { 'content-type': 'application/json', 'authorization': `Bearer ${token}`, 'user-agent': a.userAgent || cfg.upstream.userAgent };
  try {
    const r = await fetchJson(`${base}/${cfg.upstream.apiVersion}:fetchAvailableModels`, {
      method: 'POST', headers, body: JSON.stringify(a.project_id ? { project: a.project_id } : {}), timeoutMs: 20000, proxy: a.proxy,
    });
    if (r.data?.models && typeof r.data.models === 'object') a.availableModels = Object.keys(r.data.models);
  } catch { /* metadata is best-effort */ }
  try {
    const q = await fetchJson(`${base}/${cfg.upstream.apiVersion}:retrieveUserQuotaSummary`, {
      method: 'POST', headers, body: JSON.stringify(a.project_id ? { project: a.project_id } : {}), timeoutMs: 20000, proxy: a.proxy,
    });
    const pct = extractQuota(q.data);
    if (pct !== undefined) a.quotaRemaining = pct;
  } catch { /* quota is best-effort */ }
}

/** Remaining quota as a 0-100 percentage. Keys named *fraction* / *ratio* are 0-1 and get scaled. */
export function extractQuota(data: any): number | undefined {
  if (!data || typeof data !== 'object') return undefined;
  for (const [key, v] of Object.entries(data)) {
    if (typeof v === 'number' && v >= 0 && v <= 1 && /fraction|ratio/i.test(key)) return v * 100;
    if (typeof v === 'number' && v >= 0 && v <= 100 && /remaining|percent/i.test(key) && !/fraction|ratio/i.test(key)) return v;
    if (v && typeof v === 'object') {
      const nested = extractQuota(v);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

export function coolDown(a: Account, kind: string, cfg: Config, model?: string, reason?: string, retryAfterMs?: number): void {
  const table = cfg.scheduler?.cooldownMs || {};
  const t = now();
  if (kind === '429' && reason === 'capacity') {
    const ms = Math.max(retryAfterMs || 0, Number(table.capacity ?? 8000));
    const until = t + ms;
    if (model) a.modelCooldown[model] = Math.max(a.modelCooldown[model] || 0, until);
    else a.cooldownUntil = Math.max(a.cooldownUntil, until);
    a.lastError = '429:capacity';
    log('warn', `cooldown ${a.id} kind=429:capacity ${ms}ms model=${model || '-'}`);
    return;
  }
  if (kind === '429' && reason === 'quota') {
    const ms = Math.max(retryAfterMs || 0, Number(table.quota ?? 900_000));
    const until = t + ms;
    if (model) a.modelCooldown[model] = Math.max(a.modelCooldown[model] || 0, until);
    else a.cooldownUntil = Math.max(a.cooldownUntil, until);
    a.lastError = '429:quota';
    log('warn', `cooldown ${a.id} kind=429:quota ${ms}ms model=${model || '-'}`);
    return;
  }
  const ms = Number(table[kind] ?? table['5xx'] ?? 15000);
  const factor = Math.min(8, 1 + a.consecutiveErrors);
  const dur = Math.max(retryAfterMs || 0, Math.round(ms * factor));
  const until = t + dur;
  a.cooldownUntil = Math.max(a.cooldownUntil, until);
  if (model && (kind === '429' || kind === '403')) a.modelCooldown[model] = Math.max(a.modelCooldown[model] || 0, until);
  a.lastError = reason ? `${kind}:${reason}` : kind;
  log('warn', `cooldown ${a.id} kind=${a.lastError} ${dur}ms model=${model || '-'}`);
}

export function accountSnapshot(accounts: Account[]): any[] {
  return accounts.map((a) => ({
    id: a.id,
    email: a.email ? a.email.replace(/^(.).*(@.*)$/, '$1***$2') : undefined,
    enabled: a.enabled,
    inFlight: a.inFlight,
    cooldownMs: Math.max(0, a.cooldownUntil - now()),
    quotaRemaining: a.quotaRemaining,
    tier: a.tier,
    projectId: a.project_id ? `${String(a.project_id).slice(0, 6)}...` : undefined,
    consecutiveErrors: a.consecutiveErrors,
    lastUsed: a.lastUsed ? new Date(a.lastUsed).toISOString() : undefined,
    lastError: a.lastError,
    refreshRevoked: a.refreshRevoked || undefined,
    models: a.availableModels?.length,
  }));
}

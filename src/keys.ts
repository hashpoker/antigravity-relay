import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { ROOT, log, now, sha256Hex, type Config } from './util.ts';

export type ApiKey = {
  key: string;
  name: string;
  enabled: boolean;
  admin: boolean;
  /** requests per minute, 0 = unlimited */
  rpm: number;
  /** parallel requests, 0 = unlimited */
  concurrent: number;
  /** prompt + completion tokens per UTC day, 0 = unlimited */
  dailyTokens: number;
};

export type KeyState = {
  day: string;
  dayTokens: number;
  dayRequests: number;
  totalTokens: number;
  totalRequests: number;
  inFlight: number;
  windowStart: number;
  windowCount: number;
  lastUsed: number;
};

export type Denial = { status: number; message: string; retryAfterMs?: number };

const MINUTE = 60_000;
const ANONYMOUS: ApiKey = { key: '', name: 'anonymous', enabled: true, admin: true, rpm: 0, concurrent: 0, dailyTokens: 0 };

function normalizeKey(raw: any, index: number): ApiKey | null {
  if (typeof raw === 'string') return { key: raw, name: `key-${index + 1}`, enabled: true, admin: false, rpm: 0, concurrent: 0, dailyTokens: 0 };
  if (!raw || typeof raw !== 'object' || !raw.key) return null;
  return {
    key: String(raw.key),
    name: String(raw.name || `key-${index + 1}`),
    enabled: raw.enabled !== false,
    admin: raw.admin === true,
    rpm: Math.max(0, Number(raw.rpm) || 0),
    concurrent: Math.max(0, Number(raw.concurrent) || 0),
    dailyTokens: Math.max(0, Number(raw.dailyTokens) || 0),
  };
}

/**
 * Per-key auth, rate limiting and token accounting.
 * With no apiKeys configured every request is anonymous and unlimited (local dev only;
 * the server refuses to start that way on a public interface).
 */
export class KeyStore {
  keys: ApiKey[];
  private states = new Map<string, KeyState>();
  private file: string;
  private timer?: NodeJS.Timeout;
  private saving = false;
  private dirty = false;

  constructor(cfg: Pick<Config, 'apiKeys' | 'usageFile'>) {
    this.keys = ((Array.isArray(cfg.apiKeys) ? cfg.apiKeys : []) as any[])
      .map(normalizeKey)
      .filter((k): k is ApiKey => !!k);
    this.file = resolve(ROOT, cfg.usageFile || 'config/usage.json');
    this.load();
  }

  /** Replace active keys in place while preserving usage and rate-limit state. */
  reload(cfg: Pick<Config, 'apiKeys'>): number {
    this.keys = ((Array.isArray(cfg.apiKeys) ? cfg.apiKeys : []) as any[])
      .map(normalizeKey)
      .filter((k): k is ApiKey => !!k);
    return this.keys.length;
  }

  private id(key: ApiKey): string {
    return sha256Hex(key.key).slice(0, 16);
  }

  authenticate(req: Pick<IncomingMessage, 'headers' | 'url'>): ApiKey | null {
    if (!this.keys.length) return ANONYMOUS;
    const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    let queryKey = '';
    if (!auth && !req.headers['x-api-key'] && !req.headers['x-goog-api-key'] && req.url?.includes('key=')) {
      try { queryKey = new URL(req.url, 'http://localhost').searchParams.get('key') || ''; } catch { /* ignore malformed url */ }
    }
    const supplied = auth || String(req.headers['x-api-key'] || req.headers['x-goog-api-key'] || queryKey || '');
    if (!supplied) return null;
    return this.keys.find((k) => k.key === supplied) || null;
  }

  private state(key: ApiKey): KeyState {
    const id = this.id(key);
    let s = this.states.get(id);
    if (!s) {
      s = { day: '', dayTokens: 0, dayRequests: 0, totalTokens: 0, totalRequests: 0, inFlight: 0, windowStart: 0, windowCount: 0, lastUsed: 0 };
      this.states.set(id, s);
    }
    return s;
  }

  /** Returns a rejection, or null when the request may proceed (and is counted). */
  enter(key: ApiKey): Denial | null {
    if (!key.enabled) return { status: 403, message: `api key "${key.name}" is disabled` };
    const t = now();
    const s = this.state(key);
    const day = new Date(t).toISOString().slice(0, 10);
    if (s.day !== day) { s.day = day; s.dayTokens = 0; s.dayRequests = 0; }
    if (s.windowStart + MINUTE <= t) { s.windowStart = t; s.windowCount = 0; }
    if (key.rpm > 0 && s.windowCount >= key.rpm) {
      return { status: 429, message: `rate limit reached for "${key.name}"`, retryAfterMs: s.windowStart + MINUTE - t };
    }
    if (key.concurrent > 0 && s.inFlight >= key.concurrent) {
      return { status: 429, message: `concurrency limit reached for "${key.name}"` };
    }
    // shortcut: a burst can overshoot dailyTokens because tokens are counted on completion, upgrade to a token-bucket reservation when keys are sold
    if (key.dailyTokens > 0 && s.dayTokens >= key.dailyTokens) {
      return { status: 429, message: `daily token quota exhausted for "${key.name}"`, retryAfterMs: 86_400_000 - (t % 86_400_000) };
    }
    s.windowCount++;
    s.dayRequests++;
    s.totalRequests++;
    s.inFlight++;
    s.lastUsed = t;
    this.scheduleSave();
    return null;
  }

  leave(key: ApiKey, tokens = 0): void {
    const s = this.state(key);
    s.inFlight = Math.max(0, s.inFlight - 1);
    if (tokens > 0) { s.dayTokens += tokens; s.totalTokens += tokens; }
    this.scheduleSave();
  }

  /** Usage per key for /metrics; the key itself is never returned. */
  snapshot(): any[] {
    if (!this.keys.length) return [];
    return this.keys.map((k) => {
      const s = this.states.get(this.id(k));
      return {
        name: k.name,
        key: k.key.length > 8 ? `${k.key.slice(0, 6)}...` : '***',
        enabled: k.enabled,
        limits: { rpm: k.rpm, concurrent: k.concurrent, dailyTokens: k.dailyTokens },
        requests: s?.totalRequests || 0,
        tokens: s?.totalTokens || 0,
        todayRequests: s?.dayRequests || 0,
        todayTokens: s?.dayTokens || 0,
        inFlight: s?.inFlight || 0,
        lastUsed: s?.lastUsed ? new Date(s.lastUsed).toISOString() : undefined,
      };
    });
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const raw: Record<string, any> = JSON.parse(readFileSync(this.file, 'utf8'));
      for (const [id, v] of Object.entries(raw || {})) {
        if (!v || typeof v !== 'object') continue;
        this.states.set(id, {
          day: String(v.day || ''), dayTokens: Number(v.dayTokens) || 0, dayRequests: Number(v.dayRequests) || 0,
          totalTokens: Number(v.totalTokens) || 0, totalRequests: Number(v.totalRequests) || 0,
          inFlight: 0, windowStart: 0, windowCount: 0, lastUsed: Number(v.lastUsed) || 0,
        });
      }
    } catch (e: any) { log('warn', `usage file unreadable, starting fresh: ${e.message}`); }
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.saveAsync(); }, 1000);
    this.timer.unref?.();
  }

  private serialize(): string {
    const out: Record<string, any> = {};
    for (const [id, s] of this.states) {
      out[id] = { day: s.day, dayTokens: s.dayTokens, dayRequests: s.dayRequests, totalTokens: s.totalTokens, totalRequests: s.totalRequests, lastUsed: s.lastUsed };
    }
    return JSON.stringify(out, null, 2);
  }

  private async saveAsync(): Promise<void> {
    if (this.saving) return;
    this.saving = true;
    try {
      while (this.dirty) {
        this.dirty = false;
        const tmp = `${this.file}.tmp`;
        await mkdir(dirname(this.file), { recursive: true });
        await writeFile(tmp, this.serialize());
        await rename(tmp, this.file);
      }
    } catch (e: any) {
      log('warn', `async usage save failed: ${e.message}`);
    } finally {
      this.saving = false;
    }
  }

  save(): void {
    const tmp = `${this.file}.tmp`;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(tmp, this.serialize());
    renameSync(tmp, this.file);
  }

  flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.dirty = false;
    this.save();
  }
}

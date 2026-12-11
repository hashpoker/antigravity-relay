import { hashUnit, log, now, type Config } from './util.ts';
import type { Account } from './accounts.ts';

export type SelectContext = {
  sessionKey: string;
  prefixKey: string;
  model: string;
  exclude?: Set<string>;
};

type Sticky = { accountId: string; until: number };
type PrefixOwner = { accountId: string; lastSeen: number };
type LockEntry = { tail: Promise<void> };

export type SchedulerStats = {
  selections: number;
  stickyHits: number;
  prefixHits: number;
  serializedWaits: number;
  retries: number;
  accountSwitches: number;
  upstreamCachedTokens: number;
  upstreamPromptTokens: number;
  byAccount: Record<string, { requests: number; failures: number; inFlight: number }>;
};

/**
 * Rendezvous (highest-random-weight) selection.
 * A session always resolves to the same account while that account is healthy,
 * which keeps the upstream implicit prompt-cache prefix byte-identical.
 */
export class Scheduler {
  private sticky = new Map<string, Sticky>();
  private prefix = new Map<string, PrefixOwner>();
  private locks = new Map<string, LockEntry>();
  private stickyTtlMs: number;
  private accounts: Account[];
  private config: Config;
  public stats: SchedulerStats = {
    selections: 0, stickyHits: 0, prefixHits: 0, serializedWaits: 0, retries: 0,
    accountSwitches: 0, upstreamCachedTokens: 0, upstreamPromptTokens: 0, byAccount: {},
  };

  constructor(accounts: Account[], config: Config) {
    this.accounts = accounts;
    this.config = config;
    this.stickyTtlMs = config?.cache?.stickyTtlMs ?? 1800000;
    for (const a of accounts) this.stats.byAccount[a.id] = { requests: 0, failures: 0, inFlight: 0 };
  }

  setConfig(config: Config): void {
    this.config = config;
    this.stickyTtlMs = config?.cache?.stickyTtlMs ?? 1800000;
  }

  setAccounts(accounts: Account[]): void {
    this.accounts = accounts;
    for (const a of accounts) this.stats.byAccount[a.id] ||= { requests: 0, failures: 0, inFlight: a.inFlight };
  }

  private eligible(a: Account, ctx: SelectContext): boolean {
    if (!a.enabled || a.refreshRevoked) return false;
    if (ctx.exclude?.has(a.id)) return false;
    if (a.cooldownUntil > now()) return false;
    const cap = a.maxConcurrency ?? this.config?.scheduler?.maxConcurrencyPerAccount ?? 2;
    if (a.inFlight >= cap) return false;
    if (a.modelCooldown?.[ctx.model] > now()) return false;
    const floor = this.config?.scheduler?.quotaFloorPct ?? 5;
    if (floor > 0 && a.quotaRemaining !== undefined && a.quotaRemaining <= floor) return false;
    return true;
  }

  /** Side-effect-free: is any account selectable right now without relaxing limits? */
  hasEligible(ctx: SelectContext): boolean {
    return this.accounts.some((a) => this.eligible(a, ctx));
  }

  pick(ctx: SelectContext): Account | null {
    const candidates = this.accounts.filter((a) => this.eligible(a, ctx));
    if (!candidates.length) return null;
    const sticky = this.sticky.get(ctx.sessionKey);
    const owner = this.prefix.get(ctx.prefixKey);
    let best: Account | null = null;
    let bestScore = -Infinity;
    for (const a of candidates) {
      const cap = a.maxConcurrency ?? this.config?.scheduler?.maxConcurrencyPerAccount ?? 2;
      // deterministic rendezvous base: same session + same account set -> same account
      // no account count in the key: adding/removing one account only moves ~1/N sessions
      let score = hashUnit(`${ctx.sessionKey}|${a.id}`);
      // affinity bonuses dominate lightly-loaded noise but never break the base ordering blindly
      if (sticky && sticky.until > now() && sticky.accountId === a.id) score += 0.45;
      if (owner && owner.lastSeen + this.stickyTtlMs > now() && owner.accountId === a.id) score += 0.35;
      score -= (a.inFlight / Math.max(1, cap)) * 0.4;
      score += (a.quotaRemaining ?? 100) / 1000;
      score += ((a.weight ?? 1) - 1) * 0.05;
      score -= a.consecutiveErrors * 0.08;
      if (score > bestScore) { bestScore = score; best = a; }
    }
    this.stats.selections++;
    if (sticky && sticky.until > now() && sticky.accountId === best?.id) this.stats.stickyHits++;
    if (owner && owner.accountId === best?.id) this.stats.prefixHits++;
    return best;
  }

  /** Relax concurrency/quota-floor filters when every account is busy; caller applies a short wait. */
  pickRelaxed(ctx: SelectContext): Account | null {
    const normal = this.pick(ctx);
    if (normal) return normal;
    const t = now();
    const relaxed = this.accounts.filter((a) => a.enabled && !a.refreshRevoked && !ctx.exclude?.has(a.id) && a.cooldownUntil <= t && (a.modelCooldown?.[ctx.model] || 0) <= t);
    if (!relaxed.length) return null;
    relaxed.sort((x, y) => x.inFlight - y.inFlight || (y.quotaRemaining ?? 100) - (x.quotaRemaining ?? 100) || x.consecutiveErrors - y.consecutiveErrors);
    return relaxed[0];
  }

  bind(account: Account, ctx: SelectContext): void {
    const t = now();
    if (this.sticky.size > 4096) {
      for (const [k, v] of this.sticky) if (v.until <= t) this.sticky.delete(k);
      if (this.sticky.size > 4096) this.sticky.delete(this.sticky.keys().next().value!);
    }
    if (this.prefix.size > 4096) {
      for (const [k, v] of this.prefix) if (v.lastSeen + this.stickyTtlMs <= t) this.prefix.delete(k);
      if (this.prefix.size > 4096) this.prefix.delete(this.prefix.keys().next().value!);
    }
    this.sticky.set(ctx.sessionKey, { accountId: account.id, until: t + this.stickyTtlMs });
    this.prefix.set(ctx.prefixKey, { accountId: account.id, lastSeen: t });
    const s = this.stats.byAccount[account.id] ||= { requests: 0, failures: 0, inFlight: 0 };
    s.requests++;
    account.inFlight++;
    s.inFlight = account.inFlight;
    account.lastUsed = t;
  }

  release(account: Account): void {
    account.inFlight = Math.max(0, account.inFlight - 1);
    const s = this.stats.byAccount[account.id];
    if (s) s.inFlight = account.inFlight;
  }

  noteFailure(account: Account): void {
    const s = this.stats.byAccount[account.id] ||= { requests: 0, failures: 0, inFlight: 0 };
    s.failures++;
    account.consecutiveErrors++;
  }

  noteSuccess(account: Account): void {
    account.consecutiveErrors = 0;
  }

  noteUsage(cachedTokens: number, promptTokens: number): void {
    this.stats.upstreamCachedTokens += cachedTokens;
    this.stats.upstreamPromptTokens += promptTokens;
  }

  /** Serialize requests of one conversation so a parallel burst cannot scramble cache prefixes.
   *  Bounded by sessionLockTimeoutMs (default 60s) and client abort so a hung request never blocks a session indefinitely. */
  async withSessionLock<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const prevEntry = this.locks.get(key);
    if (prevEntry) this.stats.serializedWaits++;
    const prev: Promise<void> = prevEntry?.tail ?? Promise.resolve();
    let done!: () => void;
    const myDone = new Promise<void>((r) => { done = r; });
    this.locks.set(key, { tail: myDone });
    const clearTail = () => { if (this.locks.get(key)?.tail === myDone) this.locks.delete(key); };

    if (prevEntry) {
      const timeoutMs = this.config?.scheduler?.sessionLockTimeoutMs ?? 60_000;
      const outcome = await new Promise<'ready' | 'timeout' | 'aborted'>((resolve) => {
        if (signal?.aborted) { resolve('aborted'); return; }
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (status: 'ready' | 'timeout' | 'aborted') => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve(status);
        };
        const onAbort = () => finish('aborted');
        signal?.addEventListener('abort', onAbort, { once: true });
        if (timeoutMs > 0) {
          timer = setTimeout(() => finish('timeout'), timeoutMs);
        }
        prev.then(() => finish('ready'), () => finish('ready'));
      });
      if (outcome === 'aborted') {
        // Keep followers serialized behind the active holder rather than releasing early.
        prev.then(() => { done(); clearTail(); }, () => { done(); clearTail(); });
        const err = new Error('session lock wait aborted');
        err.name = 'AbortError';
        throw err;
      }
      if (outcome === 'timeout') {
        log('warn', `session lock wait timed out after ${timeoutMs}ms, proceeding`);
      }
    }

    try { return await fn(); }
    finally {
      done();
      clearTail();
    }
  }

  /** Symmetric best-affinity account set for diagnostics. */
  affinity(ctx: SelectContext): Array<{ id: string; score: number; inFlight: number; cooldownMs: number }> {
    return this.accounts.map((a) => ({
      id: a.id,
      score: Number(hashUnit(`${ctx.sessionKey}|${a.id}`).toFixed(4)),
      inFlight: a.inFlight,
      cooldownMs: Math.max(0, a.cooldownUntil - now()),
    })).sort((x, y) => y.score - x.score);
  }
}

import type { ServerResponse } from 'node:http';
import { ensureAccessToken, ensureProjectId, refreshMetadata, coolDown, persistTokens, RuntimeStateStore } from './accounts.ts';
import type { Account } from './accounts.ts';
import { Scheduler } from './selector.ts';
import {
  callUpstream, computePrefixKey, computeSessionKey, computeRequestId,
  upstreamEvents, parseUpstream, classify, isSSEHeaders, usageOf,
} from './upstream.ts';
import { deterministicId, jitter, log, now, sleep, sendJson, stableStringify, type Config } from './util.ts';

export type Frontend = {
  protocol: 'openai' | 'responses' | 'claude' | 'gemini' | 'raw';
  stream: boolean;
  model: string;
  reqId: string;
  /** write response headers + first bytes, called only after the first valid upstream chunk */
  begin(res: ServerResponse): void;
  /** convert and write one upstream chunk */
  emit(res: ServerResponse, chunk: any): void;
  /** complete a streamed response */
  finish(res: ServerResponse, chunks: any[]): void;
  /** build the single JSON payload for a non-streamed response */
  finalize(chunks: any[]): any;
  errorBody(err: any): { status: number; body: any };
  streamError(res: ServerResponse, err: any): void;
};

export type DispatchInput = {
  frontend: Frontend;
  request: any;
  rawEnvelope?: any;
  /** pre-serialized request JSON (set by handle), reused by callUpstream */
  requestJson?: string;
  /** optional ordered fallback models tried only if all accounts fail on the primary model before output */
  fallbackModels?: string[];
  sessionHeader?: string;
  upstreamMethod?: string;
  res: ServerResponse;
  signal?: AbortSignal;
};

type Attempt = { account: Account; status: number; kind: string; message: string };

export class Dispatcher {
  private metadataTimer?: NodeJS.Timeout;
  private accounts: Account[];
  private scheduler: Scheduler;
  private cfg: Config;
  private startedAt: number;
  private onModels?: (ids: string[]) => void;
  private stateStore: RuntimeStateStore;

  constructor(
    accounts: Account[],
    scheduler: Scheduler,
    cfg: Config,
    startedAt = now(),
    onModels?: (ids: string[]) => void,
    stateStore = new RuntimeStateStore(cfg),
  ) {
    this.accounts = accounts;
    this.scheduler = scheduler;
    this.cfg = cfg;
    this.startedAt = startedAt;
    this.onModels = onModels;
    this.stateStore = stateStore;
    if (cfg.cache?.quotaRefreshMs > 0 && accounts.length) {
      this.metadataTimer = setInterval(() => { void this.refreshAllMetadata(); }, cfg.cache.quotaRefreshMs);
      this.metadataTimer.unref?.();
      void this.refreshAllMetadata();
    }
  }

  reloadAccounts(next: Account[], nextCfg?: Config): Account[] {
    if (nextCfg) {
      this.cfg = nextCfg;
      this.scheduler.setConfig(nextCfg);
      this.stateStore.reload(nextCfg);
    }
    const prevById = new Map(this.accounts.map((a) => [a.id, a]));
    const merged = next.map((a) => {
      const old = prevById.get(a.id);
      if (!old) return a;
      // preserve runtime state and refreshed tokens when credentials did not change
      const sameCred = old.refresh_token === a.refresh_token;
      return {
        ...a,
        access_token: sameCred ? (old.access_token || a.access_token) : a.access_token,
        expiry: sameCred ? (old.expiry || a.expiry) : a.expiry,
        project_id: a.project_id || (sameCred ? old.project_id : undefined),
        inFlight: old.inFlight,
        cooldownUntil: sameCred ? old.cooldownUntil : 0,
        modelCooldown: sameCred ? old.modelCooldown : {},
        consecutiveErrors: sameCred ? old.consecutiveErrors : 0,
        refreshFailures: sameCred ? old.refreshFailures : 0,
        refreshRevoked: sameCred ? old.refreshRevoked : false,
        lastUsed: old.lastUsed,
        quotaRemaining: old.quotaRemaining,
        availableModels: old.availableModels,
        tier: old.tier,
      };
    });
    this.accounts = merged;
    this.scheduler.setAccounts(merged);
    return merged;
  }

  private async refreshAllMetadata(): Promise<void> {
    const concurrency = Math.max(1, this.cfg.cache?.metadataRefreshConcurrency ?? 4);
    const queue = this.accounts.filter((a) => a.enabled);
    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (;;) {
        const a = queue[idx++];
        if (!a) return;
        try {
          const token = await ensureAccessToken(a, this.cfg);
          await ensureProjectId(a, this.cfg, token);
          await refreshMetadata(a, this.cfg, token);
          if (a.availableModels?.length) this.onModels?.(a.availableModels);
        } catch (e: any) { log('debug', `metadata refresh skipped for ${a.id}: ${e.message}`); }
      }
    });
    await Promise.all(workers);
    persistTokens(this.cfg, this.accounts);
  }

  async handle(input: DispatchInput): Promise<{ prompt: number; completion: number }> {
    const { frontend, request, res } = input;
    const model = frontend.model;
    if (model && !res.headersSent) res.setHeader('x-mapped-model', model);
    const sessionKey = computeSessionKey(request, model, this.cfg, input.sessionHeader);
    const prefixKey = computePrefixKey(request, model, this.cfg);
    // Inject sessionId once, before serializing (mirrors buildEnvelope, which
    // becomes a no-op for this request afterwards).
    if (!input.rawEnvelope && this.cfg.fingerprint?.injectSessionId && request && typeof request === 'object' && request.sessionId === undefined) {
      request.sessionId = deterministicId(sessionKey, 's-');
    }
    // Serialize the request once: the requestId is derived from these exact
    // bytes, and callUpstream reuses them instead of re-stringifying the body.
    // In raw mode the envelope is the whole body, so hash that instead.
    const requestJson = stableStringify(input.rawEnvelope ?? request);
    const requestId = computeRequestId(sessionKey, requestJson, model, this.cfg);

    const run = () => this.runAttempts({ ...input, requestJson: input.rawEnvelope ? undefined : requestJson }, sessionKey, prefixKey, requestId, model);
    if (this.cfg.scheduler?.serializeSameSession !== false) {
      try { return await this.scheduler.withSessionLock(sessionKey, run, input.signal); }
      catch (e: any) { if (input.signal?.aborted && e?.name === 'AbortError') return { prompt: 0, completion: 0 }; throw e; }
    } else return run();
  }

  private async runAttempts(
    input: DispatchInput,
    sessionKey: string,
    prefixKey: string,
    requestId: string,
    primaryModel: string,
  ): Promise<{ prompt: number; completion: number }> {
    const { frontend, request, res } = input;
    const maxRetries = this.cfg.scheduler?.maxRetries ?? 4;
    const modelsToTry = [primaryModel, ...(input.fallbackModels || []).filter((m) => m && m !== primaryModel)];
    const attempts: Attempt[] = [];
    let lastErr: any;
    let requestUsage: { prompt: number; completion: number; cached: number } = { prompt: 0, completion: 0, cached: 0 };

    for (let mi = 0; mi < modelsToTry.length; mi++) {
      const model = modelsToTry[mi];
      if (mi > 0) {
        log('warn', `model fallback ${modelsToTry[mi - 1]} -> ${model}`);
        if (!res.headersSent) res.setHeader('x-mapped-model', model);
      }
      const tried = new Set<string>();
      let stopAll = false;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        // client gone (e.g. while queued behind the session lock): don't spend upstream quota
        if (input.signal?.aborted) return { prompt: 0, completion: 0 };
        const ctx = { sessionKey, prefixKey, model, exclude: tried };
        let account = this.scheduler.pick(ctx);
        if (!account) {
          account = this.scheduler.pickRelaxed(ctx);
          if (account) await sleep(jitter(120 + attempt * 150));
        }
        if (!account) {
          lastErr = Object.assign(new Error(`no eligible account for ${model} (tried: ${[...tried].join(',') || 'none'})`), { status: 503 });
          break;
        }
        tried.add(account.id);
        if (attempt > 0) { this.scheduler.stats.retries++; this.scheduler.stats.accountSwitches++; }
        this.scheduler.bind(account, ctx);
        let streamStarted = false;
        const chunks: any[] = [];
        requestUsage = { prompt: 0, completion: 0, cached: 0 };

        try {
          let token = await ensureAccessToken(account, this.cfg, false);
          const hadProject = !!account.project_id;
          await ensureProjectId(account, this.cfg, token);
          if (!hadProject && account.project_id) this.stateStore.scheduleSave(this.accounts);

          let response = await callUpstream({
            account, cfg: this.cfg, token, model, request, sessionKey, prefixKey, requestId,
            stream: frontend.stream, rawEnvelope: input.rawEnvelope, requestJson: input.requestJson, signal: input.signal,
            method: input.upstreamMethod, baseUrlIndex: attempt,
          });

          // 401: force-refresh this account's token once before switching accounts
          if (response.status === 401 && account.refresh_token) {
            await response.text().catch(() => '');
            token = await ensureAccessToken(account, this.cfg, true);
            response = await callUpstream({
              account, cfg: this.cfg, token, model, request, sessionKey, prefixKey, requestId,
              stream: frontend.stream, rawEnvelope: input.rawEnvelope, requestJson: input.requestJson, signal: input.signal,
              method: input.upstreamMethod, baseUrlIndex: attempt,
            });
          }

          if (response.status !== 200) {
            const raw = await response.text().catch(() => '');
            const info = classify(response.status, raw, undefined, true);
            attempts.push({ account, status: response.status, kind: info.kind, message: info.message });
            if (info.kind !== 'client') this.onFailure(account, info.kind, model, info.retryAfterMs, info.reason);
            lastErr = Object.assign(new Error(`upstream ${response.status}: ${info.message}`), { status: response.status, info });
            if (info.kind === 'client') { stopAll = true; break; }
            if (!info.retryable || attempt === maxRetries) break;
            await this.backoff(info, attempt, ctx);
            continue;
          }

          const isSSE = isSSEHeaders(response);
          const parsed = parseUpstream(upstreamEvents(response, this.cfg, input.signal), isSSE);

          // Only buffer chunks when non-stream or Responses SSE (response.completed needs the full payload).
          const keepChunks = !frontend.stream || frontend.protocol === 'responses';
          for await (const chunk of parsed) {
            if (chunk === undefined || chunk === null) continue;
            if (keepChunks) chunks.push(chunk);
            const usage = usageOf(chunk);
            if (usage.prompt > requestUsage.prompt) requestUsage.prompt = usage.prompt;
            if (usage.completion > requestUsage.completion) requestUsage.completion = usage.completion;
            if (usage.cached > requestUsage.cached) requestUsage.cached = usage.cached;
            if (!streamStarted) {
              if (frontend.stream) frontend.begin(res);
              streamStarted = true;
            }
            if (frontend.stream) {
              frontend.emit(res, chunk);
              if (res.writableNeedDrain && !res.writableEnded && !res.destroyed) {
                await new Promise<void>((resolve) => {
                  const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
                  res.once('drain', done);
                  res.once('close', done);
                });
              }
            }
          }

          if (requestUsage.prompt || requestUsage.cached) {
            this.scheduler.noteUsage(requestUsage.cached, requestUsage.prompt);
          }
          if (streamStarted) {
            if (frontend.stream) frontend.finish(res, chunks);
            else sendJson(res, 200, frontend.finalize(chunks));
          } else {
            sendJson(res, 502, frontend.errorBody(new Error('empty upstream response')).body);
          }
          this.scheduler.noteSuccess(account);
          return { prompt: requestUsage.prompt, completion: requestUsage.completion };
        } catch (err: any) {
          const info = classify(err?.status || 0, '', err, !streamStarted);
          attempts.push({ account, status: info.status, kind: info.kind, message: info.message });
          if (info.kind !== 'client') this.onFailure(account, info.kind, model, info.retryAfterMs, info.reason);
          lastErr = Object.assign(err, { status: err?.status || info.status, info });
          log('warn', `attempt ${attempt + 1} failed account=${account.id} kind=${info.kind} started=${streamStarted}: ${info.message}`);
          if (streamStarted) {
            if (requestUsage.prompt || requestUsage.cached) this.scheduler.noteUsage(requestUsage.cached, requestUsage.prompt);
            if (frontend.stream) frontend.streamError(res, err);
            else if (!res.writableEnded) { const e = frontend.errorBody(err); sendJson(res, e.status, e.body); }
            return { prompt: requestUsage.prompt, completion: requestUsage.completion };
          }
          if (info.kind === 'client') { stopAll = true; break; }
          if (!info.retryable || attempt === maxRetries) break;
          await this.backoff(info, attempt, ctx);
        } finally {
          this.scheduler.release(account);
        }
      }
      if (stopAll) break;
    }

    const e = frontend.errorBody(lastErr || new Error('all accounts exhausted'));
    log('error', `dispatch exhausted model=${primaryModel} attempts=${stableStringify(attempts.map((a) => ({ id: a.account.id, status: a.status, kind: a.kind })))}`);
    if (!res.writableEnded) {
      if (frontend.stream && res.headersSent) frontend.streamError(res, lastErr);
      else sendJson(res, e.status, e.body);
    }
    return { prompt: 0, completion: 0 };
  }

  /** Account-scoped failures (429/401/403) switch accounts immediately when another one is free;
   *  upstream-wide failures (5xx/network) or an exhausted pool still back off. */
  private async backoff(info: { kind: string; retryAfterMs?: number }, attempt: number, ctx: { sessionKey: string; prefixKey: string; model: string; exclude: Set<string> }): Promise<void> {
    if ((info.kind === '429' || info.kind === '401' || info.kind === '403') && this.scheduler.hasEligible(ctx)) return;
    await sleep(jitter(Math.min(this.cfg.scheduler.maxDelayMs, info.retryAfterMs || this.cfg.scheduler.baseDelayMs * 2 ** attempt)));
  }

  private onFailure(account: Account, kind: string, model: string, retryAfterMs?: number, reason?: string): void {
    const t = now();
    const dedupeMs = this.cfg.scheduler?.failDedupeMs ?? 3000;
    const key = `${model || '*'}:${kind}:${reason || ''}`;
    const last = account.lastFailWindow?.[key] || 0;
    if (dedupeMs > 0 && t - last < dedupeMs) {
      // Deduplicate concurrent burst failures on the same (account, model, kind)
      if (retryAfterMs) {
        if (model && (reason === 'quota' || reason === 'capacity')) account.modelCooldown[model] = Math.max(account.modelCooldown[model] || 0, t + retryAfterMs);
        else account.cooldownUntil = Math.max(account.cooldownUntil, t + retryAfterMs);
      }
      return;
    }
    account.lastFailWindow ||= {};
    account.lastFailWindow[key] = t;
    if (reason !== 'capacity') this.scheduler.noteFailure(account);
    coolDown(account, kind, this.cfg, model, reason, retryAfterMs);
    this.stateStore.scheduleSave(this.accounts);
  }

  metrics(): any {
    const s = this.scheduler.stats;
    const prompt = s.upstreamPromptTokens || 0;
    return {
      uptimeMs: now() - this.startedAt,
      accounts: this.accounts.length,
      requests: s.selections,
      retries: s.retries,
      accountSwitches: s.accountSwitches,
      serializedSessionWaits: s.serializedWaits,
      cache: {
        stickyHits: s.stickyHits,
        prefixLocalityHits: s.prefixHits,
        upstreamPromptTokens: prompt,
        upstreamCachedTokens: s.upstreamCachedTokens,
        upstreamCacheHitRate: prompt ? Number((s.upstreamCachedTokens / prompt).toFixed(4)) : 0,
      },
      byAccount: s.byAccount,
    };
  }
}

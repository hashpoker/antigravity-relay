import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT, log, type Config } from './util.ts';

export type ModelRule = { match: string; target: string };

export class ModelRouter {
  private aliases: Record<string, string> = {};
  private rules: Array<{ re: RegExp; target: string }> = [];
  private fallbacks: Record<string, string[]> = {};
  private passthroughUnknown = true;
  private discovered = new Set<string>();
  private thinkingSuffixes: string[] = [];

  constructor(cfg: Pick<Config, 'modelsFile'>) {
    this.reload(cfg);
  }

  reload(cfg: Pick<Config, 'modelsFile'>): void {
    const file = resolve(ROOT, cfg.modelsFile || 'config/models.json');
    const doc = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    this.aliases = doc.aliases || {};
    this.fallbacks = doc.fallbacks && typeof doc.fallbacks === 'object' ? doc.fallbacks : {};
    this.passthroughUnknown = doc.passthroughUnknown !== false;
    this.thinkingSuffixes = doc.thinkingSuffixes || [];
    const nextRules: Array<{ re: RegExp; target: string }> = [];
    for (const r of (doc.rules || []) as ModelRule[]) {
      try { nextRules.push({ re: new RegExp(r.match), target: r.target }); }
      catch (e: any) { log('warn', `bad model rule ${r.match}: ${e.message}`); }
    }
    this.rules = nextRules;
  }

  fallbacksFor(model: string): string[] {
    const list = this.fallbacks[model];
    return Array.isArray(list) ? list.filter((m) => typeof m === 'string' && m && m !== model) : [];
  }

  /** Resolve a client-facing model id. Returns null when unknown and passthrough is disabled. */
  map(name: string | undefined): string | null {
    if (!name) return null;
    const raw = String(name).replace(/^models\//, '');
    if (this.aliases[raw]) return this.aliases[raw];
    for (const r of this.rules) {
      if (r.re.test(raw)) return raw.replace(r.re, r.target);
    }
    return this.passthroughUnknown ? raw : null;
  }

  addDiscovered(ids: string[]): void {
    for (const id of ids) if (id) this.discovered.add(String(id).replace(/^models\//, ''));
  }

  list(): string[] {
    const set = new Set<string>([...Object.keys(this.aliases), ...this.discovered]);
    const common = [
      'gemini-3.1-pro-high', 'gemini-3.1-pro-low', 'gemini-3-flash', 'gemini-2.5-pro',
      'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'claude-opus-4-5', 'claude-opus-4-5-thinking',
      'claude-sonnet-4-5', 'claude-sonnet-4-5-thinking',
    ];
    for (const m of common) set.add(m);
    return [...set].sort();
  }

  openaiList(): any {
    return { object: 'list', data: this.list().map((id) => ({ id, object: 'model', created: 0, owned_by: 'antigravity-relay' })) };
  }

  geminiList(): any {
    return { models: this.list().map((name) => ({ name: `models/${name}`, displayName: name, supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens'] })) };
  }

  isThinking(name: string): boolean {
    return this.thinkingSuffixes.some((s) => name.endsWith(s)) || /thinking/i.test(name);
  }
}

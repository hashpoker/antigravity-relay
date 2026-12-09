/**
 * Black-box benchmark runner. It contains ZERO case-specific logic and ZERO
 * expected answers: cases are loaded from bench/cases/ at run time and judged
 * only by generic structural assertions declared inside each case.
 *
 *   npm run bench                          # run whatever cases are present
 *   npm run bench -- --total 21 --pass 15  # explicit acceptance gate
 *   npm run bench -- --dry-run             # validate case files only
 *   AGY_BENCH_BASE=http://host:port npm run bench
 *
 * Case format (JSON or .mjs exporting default / cases[]):
 * {
 *   "name": "case name",
 *   "request": { "method":"POST", "path":"/v1/chat/completions", "headers":{}, "body":{} },
 *   "expect": {
 *     "status": 200,
 *     "maxLatencyMs": 60000,
 *     "headers": { "content-type": "application/json" },
 *     "json": [ { "path":"choices.0.message.content", "assert":"nonempty" } ],
 *     "sse": { "contains": ["data:", "[DONE]"] },
 *     "bodyRegex": "..."
 *   }
 * }
 * assert: exists | nonempty | number | string | object | array | equals
 */
import { readdirSync, readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve, extname } from 'node:path';
import { ROOT } from '../src/util.ts';

const args = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const totalSlots = Number(flag('--total', '21'));
const passMark = Number(flag('--pass', '15'));
const base = (process.env.AGY_BENCH_BASE || flag('--base', 'http://127.0.0.1:8080')).replace(/\/$/, '');
const casesDir = resolve(flag('--cases', join(ROOT, 'bench', 'cases')));
const dryRun = args.includes('--dry-run');
const outFile = resolve(ROOT, 'evidence', 'benchmark-report.json');

type Case = { name: string; request: any; expect?: any; skip?: boolean; timeoutMs?: number };

async function loadCases(): Promise<Case[]> {
  if (!existsSync(casesDir)) return [];
  const out: Case[] = [];
  for (const f of readdirSync(casesDir).sort()) {
    const p = join(casesDir, f);
    const ext = extname(f);
    try {
      if (ext === '.json') {
        const doc = JSON.parse(readFileSync(p, 'utf8'));
        out.push(...(Array.isArray(doc) ? doc : [doc]));
      } else if (ext === '.mjs' || ext === '.js' || ext === '.ts') {
        const mod = await import(`file://${p}`);
        const doc = mod.default ?? mod.cases;
        out.push(...(Array.isArray(doc) ? doc : [doc]));
      }
    } catch (e: any) { console.error(`case file ${f} failed to load: ${e.message}`); }
  }
  return out.filter((c) => c && c.name && c.request);
}

function atPath(obj: any, path: string): any {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function checkAssert(value: any, rule: any, fail: (s: string) => void): void {
  const a = rule.assert || 'exists';
  switch (a) {
    case 'exists': if (value === undefined) fail(`missing ${rule.path}`); break;
    case 'nonempty': if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) fail(`empty ${rule.path}`); break;
    case 'number': if (typeof value !== 'number') fail(`${rule.path} not number`); break;
    case 'string': if (typeof value !== 'string') fail(`${rule.path} not string`); break;
    case 'object': if (!value || typeof value !== 'object') fail(`${rule.path} not object`); break;
    case 'array': if (!Array.isArray(value)) fail(`${rule.path} not array`); break;
    case 'equals': if (JSON.stringify(value) !== JSON.stringify(rule.value)) fail(`${rule.path} != ${JSON.stringify(rule.value)}`); break;
    default: fail(`unknown assert ${a}`);
  }
}

async function runCase(c: Case): Promise<{ name: string; passed: boolean; reason: string; latencyMs: number; status: number }> {
  const started = Date.now();
  const path = c.request.path || '/';
  const url = `${base}${path.startsWith('/') ? '' : '/'}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), c.timeoutMs || c.expect?.maxLatencyMs || 90000);
  let status = 0, text = '', headers: Record<string, string> = {};
  const reasons: string[] = [];
  const fail = (s: string) => reasons.push(s);
  try {
    const res = await fetch(url, {
      method: c.request.method || 'POST',
      headers: { 'content-type': 'application/json', ...(c.request.headers || {}) },
      body: c.request.body === undefined ? undefined : (typeof c.request.body === 'string' ? c.request.body : JSON.stringify(c.request.body)),
      signal: controller.signal,
    });
    status = res.status;
    res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    text = await res.text();
    const expect = c.expect || {};
    if (expect.status !== undefined && status !== expect.status) fail(`status ${status} != ${expect.status}`);
    for (const [k, v] of Object.entries(expect.headers || {})) {
      if (!String(headers[k] || '').includes(String(v))) fail(`header ${k} missing ${v}`);
    }
    if (expect.bodyRegex && !new RegExp(expect.bodyRegex).test(text)) fail('bodyRegex mismatch');
    if (expect.sse?.contains) for (const s of expect.sse.contains) if (!text.includes(s)) fail(`SSE missing ${s}`);
    if (expect.json?.length) {
      let parsed: any;
      try { parsed = JSON.parse(text); } catch {
        const chunks = text.split(/\n\n/).map((b) => b.replace(/^data:\s*/m, '')).filter((x) => x && x !== '[DONE]');
        try { parsed = JSON.parse(chunks[0] || '{}'); } catch { fail('response not JSON'); }
      }
      if (parsed) for (const rule of expect.json) checkAssert(atPath(parsed, rule.path), rule, fail);
    }
  } catch (e: any) { fail(`request error: ${e.message}`); }
  finally { clearTimeout(timer); }
  const latencyMs = Date.now() - started;
  if (c.expect?.maxLatencyMs && latencyMs > c.expect.maxLatencyMs) fail(`latency ${latencyMs}ms`);
  return { name: c.name, passed: reasons.length === 0, reason: reasons.join('; ') || 'ok', latencyMs, status };
}

async function main(): Promise<void> {
  const cases = await loadCases();
  const active = cases.filter((c) => !c.skip);
  console.log(`benchmark base=${base} cases=${cases.length} active=${active.length} slots=${totalSlots} passMark=${passMark} dryRun=${dryRun}`);
  if (!cases.length) {
    console.log('no cases loaded yet - drop case files into bench/cases/ (format documented in bench/run.ts header)');
  }
  if (dryRun) {
    const invalid = cases.filter((c) => !c.request?.path || !c.request?.method);
    console.log(`dry-run: ${cases.length - invalid.length}/${cases.length} case files well-formed`);
    if (invalid.length) process.exit(1);
    return;
  }
  const results = [];
  for (const c of active) {
    const r = await runCase(c);
    results.push(r);
    console.log(`  ${r.passed ? 'PASS' : 'FAIL'}  ${r.name}  ${r.status}  ${r.latencyMs}ms  ${r.reason}`);
  }
  const passed = results.filter((r) => r.passed).length;
  const slotsFilled = active.length;
  const gateReached = slotsFilled >= totalSlots ? passed >= passMark : false;
  const report = {
    generatedAt: new Date().toISOString(), base, totalSlots, passMark,
    casesLoaded: cases.length, casesRun: slotsFilled, passed, failed: slotsFilled - passed,
    gate: slotsFilled < totalSlots ? 'PENDING_CASES' : (gateReached ? 'PASS' : 'FAIL'),
    note: slotsFilled < totalSlots ? `Only ${slotsFilled}/${totalSlots} cases supplied; acceptance not evaluated.` : undefined,
    results,
  };
  mkdirSync(resolve(ROOT, 'evidence'), { recursive: true });
  writeFileSync(outFile, JSON.stringify(report, null, 2));
  console.log(`\nresult: ${passed}/${slotsFilled} passed | gate=${report.gate} (${totalSlots} slots / ${passMark} to pass)`);
  console.log(`report: ${outFile}`);
  if (slotsFilled >= totalSlots && !gateReached) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });

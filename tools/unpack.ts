/**
 * Unpack Antigravity's local conversation store.
 *
 * The desktop app persists each conversation as a SQLite DB under
 *   ~/.gemini/antigravity/conversations/<uuid>.db
 * with `steps.step_payload` holding protobuf-encoded messages. No .proto schema
 * ships with the app, so we decode the wire format directly (src/protobuf.ts).
 *
 * Read-only: the DB (+ WAL/SHM) is copied to a temp dir before opening.
 * Nothing in the user's Antigravity profile is modified.
 *
 * Usage:
 *   npm run unpack                          # newest conversation containing a full AI reply
 *   npm run unpack -- --id <uuid>           # explicit conversation
 *   npm run unpack -- --db <path>           # explicit DB file
 *   npm run unpack -- --all                 # index every conversation
 *   npm run unpack -- --out <dir>
 */
import { existsSync, readdirSync, readFileSync, copyFileSync, mkdtempSync, writeFileSync, statSync, mkdirSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { decodeProto, collectText, describe } from '../src/protobuf.ts';
import { ROOT, loadConfig } from '../src/util.ts';

const HOME = homedir();
const CONV_DIR = join(HOME, '.gemini', 'antigravity', 'conversations');
const LOG_DIR = join(HOME, '.gemini', 'antigravity', 'log');
const OUT = resolve(ROOT, 'evidence');

const args = process.argv.slice(2);
const arg = (name: string, fallback?: string) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const outDir = resolve(arg('--out', OUT) || OUT);
const explicitDb = arg('--db');
const wantedId = arg('--id');
const all = args.includes('--all');

// step_type values observed in the local store
const STEP_USER = 14;
const STEP_AI = 15;

type StepOut = {
  idx: number;
  stepType: number;
  format: number;
  payloadBytes: number;
  textHits: Array<{ path: string; length: number; text: string }>;
  structure: string[];
};

function copyDb(src: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-unpack-'));
  const dst = join(dir, basename(src));
  copyFileSync(src, dst);
  for (const ext of ['-wal', '-shm']) {
    if (existsSync(src + ext)) {
      try { copyFileSync(src + ext, dst + ext); } catch { /* WAL may rotate */ }
    }
  }
  return dst;
}

function openDb(src: string): any {
  const path = copyDb(src);
  try { return new DatabaseSync(path, { readOnly: true }); }
  catch { return new DatabaseSync(path); }
}

function unpackDb(src: string): { id: string; file: string; mtime: string; steps: StepOut[]; aiReplies: string[] } | null {
  let db: any;
  try { db = openDb(src); } catch (e: any) { console.error(`skip ${basename(src)}: ${e.message}`); return null; }
  let rows: any[] = [];
  try {
    rows = db.prepare('SELECT idx, step_type, step_format, step_payload FROM steps ORDER BY idx').all();
  } catch { db.close(); return null; }
  const steps: StepOut[] = [];
  const aiReplies: string[] = [];
  const seen = new Set<string>();

  for (const r of rows) {
    const payload = r.step_payload ? new Uint8Array(r.step_payload) : new Uint8Array();
    const fields = decodeProto(payload);
    const hits = collectText(fields).filter((h) => h.text.length >= 2);
    steps.push({
      idx: Number(r.idx), stepType: Number(r.step_type), format: Number(r.step_format),
      payloadBytes: payload.length,
      textHits: hits.filter((h) => h.text.length >= 20).map((h) => ({ path: h.path, length: h.text.length, text: h.text })),
      structure: describe(fields, 90),
    });

    // f20.f1 = rendered assistant message, f20.f3 = thinking/summary,
    // f20.f8 = duplicate render of f20.f1 (skipped). User turns live under f19.
    const body = hits.find((h) => h.path === '20.1' && h.text.length >= 40)?.text
      || hits.find((h) => /^20\.(?!8)/.test(h.path) && h.text.length >= 200)?.text;
    const thinking = hits.find((h) => h.path === '20.3' && h.text.length >= 40)?.text;
    for (const entry of [body, thinking ? `[thinking]\n${thinking}` : undefined]) {
      if (entry && !seen.has(entry)) { seen.add(entry); aiReplies.push(entry); }
    }
  }
  db.close();
  const st = statSync(src);
  return { id: basename(src).replace(/\.db$/, ''), file: src, mtime: new Date(st.mtimeMs).toISOString(), steps, aiReplies };
}

function listDbs(): string[] {
  if (!existsSync(CONV_DIR)) return [];
  return readdirSync(CONV_DIR)
    .filter((f) => f.endsWith('.db'))
    .map((f) => join(CONV_DIR, f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

/** Collect the real endpoint set from the desktop client's own logs (no tokens copied). */
function protocolFingerprint(): any {
  const endpoints = new Set<string>();
  const hosts = new Set<string>();
  const userAgents = new Set<string>();
  if (existsSync(LOG_DIR)) {
    for (const f of readdirSync(LOG_DIR)) {
      if (!f.endsWith('.log')) continue;
      let text = '';
      try { text = readFileSync(join(LOG_DIR, f), 'utf8'); } catch { continue; }
      for (const m of text.matchAll(/https:\/\/([a-z0-9.-]+)\/(v1internal[^"\s()\[\],]*)/g)) {
        hosts.add(m[1]);
        endpoints.add(m[2].split('?')[0]);
      }
      for (const m of text.matchAll(/\bantigravity\/\d+\.\d+\.\d+(?: [a-z]+\/[a-z0-9_]+)?/g)) userAgents.add(m[0]);
    }
  }
  return {
    source: 'local Antigravity client logs + local client state (read-only)',
    capturedAt: new Date().toISOString(),
    hosts: [...hosts].sort(),
    v1internalMethods: [...endpoints].sort(),
    userAgentsInLogs: [...userAgents].sort(),
    installedClients: installedClients(),
    configuredUserAgent: loadConfig().upstream?.userAgent ?? null,
    note: 'Only URLs, UA strings and app versions are collected. No Authorization headers, cookies or tokens are copied. Update upstream.userAgent in config/local.json by hand after comparing.',
  };
}

/** Installed desktop client versions, for comparing against configuredUserAgent by hand. */
// shortcut: macOS /Applications only; add Linux/Windows install paths if research moves there
function installedClients(): Array<{ app: string; version: string }> {
  const out: Array<{ app: string; version: string }> = [];
  const dir = '/Applications';
  if (!existsSync(dir)) return out;
  for (const app of readdirSync(dir).filter((f) => /^Antigravity.*\.app$/.test(f))) {
    try {
      const plist = readFileSync(join(dir, app, 'Contents', 'Info.plist'), 'utf8');
      const v = plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
      if (v) out.push({ app, version: v });
    } catch { /* unreadable or binary plist */ }
  }
  return out;
}

function main(): void {
  mkdirSync(outDir, { recursive: true });
  let dbs = explicitDb ? [resolve(explicitDb)] : listDbs();
  if (wantedId) dbs = dbs.filter((d) => basename(d).startsWith(wantedId));
  if (!dbs.length) { console.error(`no conversation DBs matched under ${CONV_DIR}`); process.exit(1); }

  const unpacked: any[] = [];
  const scanLimit = all ? dbs.length : Math.min(dbs.length, 30);
  for (const db of dbs.slice(0, scanLimit)) {
    const result = unpackDb(db);
    if (!result) continue;
    unpacked.push(result);
    if (!all && !wantedId && result.aiReplies.length) break;
  }
  if (!unpacked.length) { console.error('no conversation could be decoded'); process.exit(1); }

  const primary = (wantedId && unpacked.find((u) => u.id.startsWith(wantedId)))
    || unpacked.find((u) => u.aiReplies.length)
    || unpacked[0];
  const aiOnly = primary.aiReplies.join('\n\n---\n\n');
  const detailSteps = primary.steps.slice(0, 80).map((s: StepOut, i: number) => ({
    idx: s.idx, stepType: s.stepType, format: s.format, payloadBytes: s.payloadBytes,
    textHits: s.textHits.map((h) => ({ path: h.path, length: h.length, preview: h.text.slice(0, 160) })),
    structure: i < 8 ? s.structure : [],
  }));

  writeFileSync(join(outDir, 'conversation.json'), JSON.stringify({
    primaryConversation: primary.id,
    sourceFile: primary.file,
    mtime: primary.mtime,
    decoder: 'protobuf wire format (no .proto schema), field steps.step_payload',
    aiStepTypes: [STEP_AI],
    userStepTypes: [STEP_USER],
    aiReplyCount: primary.aiReplies.length,
    aiReplyChars: aiOnly.length,
    primarySteps: detailSteps,
    index: unpacked.map((u) => ({
      id: u.id, mtime: u.mtime, steps: u.steps.length,
      aiReplies: u.aiReplies.length,
      aiChars: u.aiReplies.reduce((n: number, s: string) => n + s.length, 0),
    })),
  }, null, 2));

  writeFileSync(join(outDir, 'ai-reply.md'), [
    `# Antigravity 对话解包 — AI 完整回复`,
    ``,
    `- 会话 ID: \`${primary.id}\``,
    `- 来源: \`${primary.file}\``,
    `- 解包时间: ${new Date().toISOString()}`,
    `- 解码方式: protobuf wire format（无 .proto schema），字段 \`steps.step_payload\``,
    `- AI 正文路径 \`20.1\`，思考路径 \`20.3\`；\`20.8\` 是重复渲染，已去重`,
    `- 仅导出 AI 侧内容（用户消息在 \`19.*\`，未包含）`,
    ``,
    `---`,
    ``,
    aiOnly,
    ``,
  ].join('\n'));

  const fp = protocolFingerprint();
  writeFileSync(join(outDir, 'protocol-fingerprint.json'), JSON.stringify(fp, null, 2));

  console.log(`unpacked ${unpacked.length} conversation(s)`);
  console.log(`primary: ${primary.id} steps=${primary.steps.length} aiReplies=${primary.aiReplies.length} chars=${aiOnly.length}`);
  console.log(`ua: configured="${fp.configuredUserAgent}" installed=${fp.installedClients.map((c: any) => `${c.app}@${c.version}`).join(', ') || 'none'} inLogs=${fp.userAgentsInLogs.length}`);
  console.log(`out: ${outDir}`);
}

main();

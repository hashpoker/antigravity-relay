/** Render the unpacked AI reply into a full-length PNG screenshot. */
import { readFileSync, writeFileSync, existsSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../src/util.ts';

const evidence = resolve(ROOT, 'evidence');
const md = readFileSync(join(evidence, 'ai-reply.md'), 'utf8');
const meta = JSON.parse(readFileSync(join(evidence, 'conversation.json'), 'utf8'));

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];
const chrome = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!chrome) { console.error('no Chrome/Chromium found for screenshot'); process.exit(1); }

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function inline(s: string): string {
  return esc(s)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

const lines = md.split('\n');
const body = lines.map((line) => {
  if (line.startsWith('# ')) return `<h1>${inline(line.slice(2))}</h1>`;
  if (line.startsWith('---')) return '<hr>';
  if (line.startsWith('- ')) return `<div class="meta">${inline(line)}</div>`;
  if (line.startsWith('&gt; ')) return `<blockquote>${inline(line.slice(5))}</blockquote>`;
  if (!line.trim()) return '<div class="sp"></div>';
  return `<div class="ln">${inline(line)}</div>`;
}).join('\n');

// Ask the renderer for the exact full-page height first: an estimate can cut off
// the tail of a long reply, which would defeat the point of a "complete" screenshot.
const widthUnits = (s: string) => [...s].reduce((n, ch) => n + (/[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1), 0);
const estimatedLines = lines.reduce((n, l) => n + Math.max(1, Math.ceil(widthUnits(l) / 150)), 0);
let height = Math.max(900, Math.min(20000, estimatedLines * 27 + 420));

const html = `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;background:#f6f7f9;color:#1c1e21;font:15px/1.75 -apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",Arial,sans-serif}
.wrap{width:1400px;margin:0 auto;padding:28px 48px 60px}
.hd{background:#fff;border:1px solid #e3e5e8;border-radius:12px;padding:18px 26px;margin-bottom:18px}
.hd .tag{display:inline-block;background:#e8f0fe;color:#1a56b0;border-radius:5px;padding:2px 9px;font-size:12px;font-weight:600;letter-spacing:.4px}
.hd h1{font-size:22px;margin:10px 0 6px}
.hd .sub{color:#65676b;font-size:13px}
.card{background:#fff;border:1px solid #e3e5e8;border-radius:12px;padding:26px 32px;white-space:pre-wrap;word-break:break-word}
h1{font-size:20px;margin:0 0 16px}
.meta{color:#4a4d52;font-size:14px}
.sp{height:10px}
.ln{white-space:pre-wrap}
hr{border:0;border-top:1px solid #e3e5e8;margin:18px 0}
blockquote{border-left:3px solid #c3c9d2;padding-left:14px;color:#4a4d52;margin:6px 0}
code{background:#f1f2f4;border-radius:4px;padding:1px 5px;font-size:13px}
strong{font-weight:650}
.ft{margin-top:16px;color:#8a8d91;font-size:12px;text-align:center}
</style></head><body><div class="wrap">
<div class="hd"><span class="tag">ANTIGRAVITY · CONVERSATION UNPACKED</span>
<h1>AI 完整回复（protobuf 解包原文）</h1>
<div class="sub">会话 ${esc(meta.primaryConversation)} · 来源 steps.step_payload · 解码 ${esc(meta.decoder)} · 生成 ${new Date().toISOString()}</div></div>
<div class="card">${body}</div>
<div class="ft">完整回复截图 · 未截断 · 由 tools/render.ts 生成</div>
</div><script>document.title='H='+document.documentElement.scrollHeight;</script></body></html>`;

const htmlPath = join(evidence, 'ai-reply.html');
const pngPath = join(evidence, 'ai-reply.png');
writeFileSync(htmlPath, html);

const profile = mkdtempSync(join(tmpdir(), 'agy-shot-'));

const dom = spawnSync(chrome, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--dump-dom',
  '--window-size=1400,1000', `--user-data-dir=${profile}-probe`, `file://${htmlPath}`,
], { encoding: 'utf8', timeout: 60000 });
const measured = Number((dom.stdout || '').match(/<title>H=(\d+)<\/title>/)?.[1] || 0);
if (measured > 0) height = Math.min(24000, measured + 80);

const r = spawnSync(chrome, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
  '--force-device-scale-factor=1',
  `--window-size=1400,${height}`,
  `--screenshot=${pngPath}`,
  `--user-data-dir=${profile}`,
  `file://${htmlPath}`,
], { encoding: 'utf8', timeout: 60000 });

if (!existsSync(pngPath)) {
  console.error('screenshot failed', r.status, (r.stderr || '').slice(-800));
  process.exit(1);
}
console.log(`screenshot: ${pngPath} (1400x${height})`);
console.log(`html: ${htmlPath}`);

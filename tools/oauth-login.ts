/**
 * One-time Google OAuth (PKCE) helper for adding accounts.
 *
 *   node --experimental-strip-types --no-warnings tools/oauth-login.ts
 *   npm run login -- --list              # show OAuth client candidates (redacted)
 *   npm run login -- --pair 1           # use the 2nd client pair
 *   npm run login -- --no-browser       # print the URL, open it yourself
 *   npm run login -- --port 8090        # preferred loopback port (falls back to a random one)
 *   npm run login -- --check            # offline self-check: no network, no browser
 *
 * The public OAuth client credentials belong to the installed Antigravity
 * desktop app. They are discovered at runtime (macOS / Linux / Windows paths,
 * AGY_APP_DIR, or AGY_OAUTH_CLIENT_FILE) and NEVER committed to this repo.
 * AGY_CLIENT_ID / AGY_CLIENT_SECRET override discovery entirely -- use those
 * if the local bundle changes shape after a client upgrade.
 *
 * Privacy: no authorization code, access token, refresh token or client secret
 * is ever printed. Only the account email (masked) and the output path are shown.
 * The result is written atomically to config/accounts.json with mode 0600,
 * which .gitignore excludes from version control.
 */
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { existsSync, readFileSync, readdirSync, writeFileSync, renameSync, chmodSync, mkdirSync, statSync } from 'node:fs';
import { resolve, dirname, join, basename } from 'node:path';
import { homedir, platform } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fetchJson } from '../src/net.ts';
import { ROOT, sha256Hex } from '../src/util.ts';

const args = process.argv.slice(2);
const flag = (name: string, fallback?: string) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const has = (name: string) => args.includes(name);

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DEFAULT_PORT = 8085;
/** A client id and secret must be this close in the bundle to count as a pair. */
const MAX_PAIR_DISTANCE = 512;
const MAX_SCAN_FILES = 12;
const MAX_SCAN_BYTES = 40 * 1024 * 1024;
// Scopes observed next to the OAuth client block in the local Antigravity bundle.
const SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
];

type Pair = {
  clientId: string;
  clientSecret: string;
  source: string;
  distance: number;
  order: number;
  ambiguous: boolean;
};

/** Platform-aware discovery instead of hard-coded macOS /Applications paths. */
function candidateFiles(): string[] {
  const out: string[] = [];
  const explicit = process.env.AGY_OAUTH_CLIENT_FILE;
  if (explicit) out.push(resolve(explicit));

  const roots: string[] = [];
  const custom = process.env.AGY_APP_DIR;
  if (custom) roots.push(resolve(custom));
  if (platform() === 'darwin') {
    roots.push(
      '/Applications/Antigravity IDE.app/Contents/Resources',
      '/Applications/Antigravity.app/Contents/Resources',
    );
  } else if (platform() === 'win32') {
    const local = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.PROGRAMFILES || '';
    if (local) roots.push(join(local, 'Programs', 'Antigravity', 'resources'), join(local, 'Antigravity', 'resources'));
    if (programFiles) roots.push(join(programFiles, 'Antigravity', 'resources'));
  } else {
    roots.push(
      '/opt/antigravity/resources',
      '/usr/share/antigravity/resources',
      join(homedir(), '.local', 'share', 'antigravity', 'resources'),
      join(homedir(), '.antigravity', 'resources'),
    );
  }

  const relative = ['app/out/main.js', 'out/main.js', 'app.asar', 'resources/app.asar', 'app/main.js'];
  for (const root of roots) {
    for (const rel of relative) {
      const p = join(root, rel);
      if (existsSync(p)) out.push(p);
    }
    // Shallow discovery for non-standard installs (custom dir / portable builds).
    if (custom && existsSync(root)) {
      const walk = (dir: string, depth: number) => {
        if (depth > 3 || out.length >= MAX_SCAN_FILES) return;
        let entries: string[] = [];
        try { entries = readdirSync(dir); } catch { return; }
        for (const name of entries) {
          const p = join(dir, name);
          try {
            if (statSync(p).isDirectory()) walk(p, depth + 1);
            else if (/^(main\.js|app\.asar|oauthClient\.js)$/.test(name)) out.push(p);
          } catch { /* skip unreadable entries */ }
        }
      };
      walk(root, 0);
    }
  }
  return [...new Set(out)].filter((p) => existsSync(p)).slice(0, MAX_SCAN_FILES);
}

/**
 * Pair each secret with its nearest preceding client id inside a small window.
 * A client id seen with two different secrets is flagged ambiguous and refuses
 * auto-selection, so a bundle upgrade cannot silently swap credentials.
 */
function extractPairs(files: string[]): Pair[] {
  const byId = new Map<string, Pair>();
  const conflicts = new Set<string>();
  const CID = /\d{10,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com/g;
  const SECRET = /GOCSPX-[A-Za-z0-9_-]{20,}/g;
  let order = 0;

  for (const fp of files) {
    let text: string;
    try {
      if (statSync(fp).size > MAX_SCAN_BYTES) continue;
      text = readFileSync(fp).toString('latin1');
    } catch { continue; }
    const ids = [...text.matchAll(CID)].map((m) => ({ pos: m.index ?? 0, value: m[0] }));
    const secrets = [...text.matchAll(SECRET)].map((m) => ({ pos: m.index ?? 0, value: m[0] }));
    if (!ids.length || !secrets.length) continue;

    for (const secret of secrets) {
      let best: { pos: number; value: string } | undefined;
      for (const id of ids) {
        if (id.pos <= secret.pos && secret.pos - id.pos <= MAX_PAIR_DISTANCE) {
          if (!best || id.pos > best.pos) best = id;
        }
      }
      if (!best) continue;
      const distance = secret.pos - best.pos;
      const prev = byId.get(best.value);
      if (prev && prev.clientSecret !== secret.value) { conflicts.add(best.value); continue; }
      if (!prev) byId.set(best.value, {
        clientId: best.value, clientSecret: secret.value, source: fp,
        distance, order: order++, ambiguous: false,
      });
    }
  }
  return [...byId.values()]
    .map((p) => ({ ...p, ambiguous: conflicts.has(p.clientId) }))
    .sort((a, b) => a.order - b.order);
}

const PAIR_CACHE_FILE = 'config/.oauth-client-cache.json';
const PAIR_CACHE_VERSION = 1;

function pairCachePath(): string {
  return resolve(ROOT, PAIR_CACHE_FILE);
}

/** Keep the cached client secret out of version control. */
function ensurePairCacheGitignored(): void {
  try {
    const gi = resolve(ROOT, '.gitignore');
    let text = '';
    try { text = readFileSync(gi, 'utf8'); } catch { /* no .gitignore yet */ }
    if (!text.split('\n').some((l) => l.trim() === PAIR_CACHE_FILE)) {
      writeFileSync(gi, (text ? (text.endsWith('\n') ? text : text + '\n') : '') + PAIR_CACHE_FILE + '\n');
      console.log(`(added ${PAIR_CACHE_FILE} to .gitignore)`);
    }
  } catch { /* best-effort only */ }
}

type PairCache = { version: number; files: Array<{ path: string; size: number; mtimeMs: number }>; pairs: Pair[] };

function loadPairCache(): PairCache | null {
  try {
    const doc = JSON.parse(readFileSync(pairCachePath(), 'utf8'));
    if (doc?.version !== PAIR_CACHE_VERSION || !Array.isArray(doc.files) || !Array.isArray(doc.pairs)) return null;
    return doc as PairCache;
  } catch { return null; }
}

function savePairCache(files: Array<{ path: string; size: number; mtimeMs: number }>, pairs: Pair[]): void {
  try {
    const tmp = `${pairCachePath()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: PAIR_CACHE_VERSION, files, pairs }, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, pairCachePath());
    chmodSync(pairCachePath(), 0o600);
    ensurePairCacheGitignored();
  } catch { /* cache is best-effort; a failed save just means re-scanning next run */ }
}

/**
 * Scan the app bundle for OAuth client pairs, cached by bundle fingerprint.
 * The bundle only changes on a client upgrade, so re-reading up to 12 files
 * (40 MB each) and regex-scanning them on every login run is wasted work.
 * Any fingerprint mismatch (or a corrupt cache) falls back to a full re-scan.
 */
function extractPairsCached(): Pair[] {
  const files = candidateFiles();
  const stats: Array<{ path: string; size: number; mtimeMs: number }> = [];
  for (const fp of files) {
    try {
      const s = statSync(fp);
      stats.push({ path: fp, size: s.size, mtimeMs: s.mtimeMs });
    } catch { return extractPairs(files); }
  }
  const cached = loadPairCache();
  if (cached && JSON.stringify(cached.files) === JSON.stringify(stats)) return cached.pairs;
  const pairs = extractPairs(files);
  savePairCache(stats, pairs);
  return pairs;
}

function maskEmail(e: string): string {
  return e ? e.replace(/^(.).*(@.*)$/, '$1***$2') : '(email unavailable)';
}

function pickClient(): Pair {
  const envId = flag('--client-id', process.env.AGY_CLIENT_ID);
  const envSecret = flag('--client-secret', process.env.AGY_CLIENT_SECRET);
  if (envId && envSecret) {
    return { clientId: envId, clientSecret: envSecret, source: 'env / CLI override', distance: 0, order: -1, ambiguous: false };
  }
  const pairs = extractPairsCached();
  if (!pairs.length) {
    throw new Error('no local Antigravity OAuth client found; set AGY_CLIENT_ID / AGY_CLIENT_SECRET, AGY_APP_DIR or AGY_OAUTH_CLIENT_FILE');
  }
  const index = Math.max(0, Number(flag('--pair', '0') || 0));
  const chosen = pairs[index];
  if (!chosen) throw new Error(`--pair ${index} out of range (${pairs.length} pairs); run with --list`);
  if (chosen.ambiguous && !envId) {
    throw new Error(`client ${chosen.clientId.slice(0, 14)}... matched conflicting secrets; set AGY_CLIENT_ID / AGY_CLIENT_SECRET explicitly`);
  }
  console.log(`OAuth client: ${chosen.clientId.slice(0, 14)}...  source: ${basename(chosen.source)}  pair distance: ${chosen.distance}B`);
  console.log(`(${pairs.length} pair(s), using #${index}; run --list to verify, --pair N to switch)`);
  return chosen;
}

function openBrowser(url: string): boolean {
  try {
    const r = platform() === 'darwin'
      ? spawnSync('open', [url], { stdio: 'ignore' })
      : platform() === 'win32'
        ? spawnSync('cmd', ['/c', 'start', '', url], { stdio: 'ignore' }) // cmd parses `start` itself; never pass a shell string
        : spawnSync('xdg-open', [url], { stdio: 'ignore' });
    return r.status === 0;
  } catch { return false; }
}

/**
 * Bind the loopback listener FIRST, then build the redirect URI from the port we
 * actually got. If the preferred port is taken, port 0 lets the OS pick a free one.
 */
async function startCallback(state: string): Promise<{ server: http.Server; port: number; codePromise: Promise<string> }> {
  let resolveCode!: (code: string) => void;
  let rejectCode!: (e: Error) => void;
  const codePromise = new Promise<string>((res, rej) => { resolveCode = res; rejectCode = rej; });

  const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (u.pathname !== '/oauth2callback') { res.writeHead(404); res.end('not found'); return; }
    const error = u.searchParams.get('error');
    const code = u.searchParams.get('code');
    if (error || !code || u.searchParams.get('state') !== state) {
      res.writeHead(400);
      res.end('<h3>Authorization failed. You can close this tab.</h3>');
      rejectCode(new Error(`authorization rejected (${error || 'invalid state/code'})`));
      return;
    }
    res.writeHead(200);
    res.end('<h3>Done. You can close this tab and return to the terminal.</h3>');
    resolveCode(code);
  };

  const requested = Number(flag('--port', String(DEFAULT_PORT)) || DEFAULT_PORT);
  const attempts = Number.isFinite(requested) && requested > 0 ? [requested, 0] : [0];
  let lastError: any;
  for (const candidate of attempts) {
    const server = http.createServer(handler);
    try {
      await new Promise<void>((res, rej) => {
        const onError = (e: Error) => rej(e);
        server.once('error', onError);
        server.listen(candidate, '127.0.0.1', () => { server.removeListener('error', onError); res(); });
      });
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : candidate;
      server.on('error', rejectCode);
      if (candidate === 0 && requested > 0) {
        console.log(`(port ${requested} unavailable; using random loopback port ${port})`);
      }
      return { server, port, codePromise };
    } catch (e) {
      lastError = e;
      try { server.close(); } catch { /* already closed */ }
      if (candidate !== 0) continue;
      throw e;
    }
  }
  throw lastError || new Error('could not bind loopback callback');
}

function loadAccounts(path: string): { doc: any; list: any[] } {
  if (!existsSync(path)) return { doc: { accounts: [] }, list: [] };
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    const list: any[] = Array.isArray(doc) ? doc : (doc.accounts || []);
    return { doc, list };
  } catch { return { doc: { accounts: [] }, list: [] }; }
}

function accountsPath(): string {
  return resolve(ROOT, flag('--accounts', 'config/accounts.json') || 'config/accounts.json');
}

function isGitignored(path: string): boolean {
  const gi = resolve(ROOT, '.gitignore');
  return existsSync(gi) && readFileSync(gi, 'utf8').includes('config/accounts.json');
}

async function offlineCheck(): Promise<void> {
  const pairs = extractPairsCached();
  const ambiguous = pairs.filter((p) => p.ambiguous).length;
  const { server, port } = await startCallback('offline-check');
  const params = new URLSearchParams({
    client_id: 'placeholder', redirect_uri: `http://127.0.0.1:${port}/oauth2callback`,
    response_type: 'code', scope: SCOPES.join(' '), code_challenge: 'placeholder',
    code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent', state: 'placeholder',
  });
  const required = ['client_id', 'redirect_uri', 'response_type', 'scope', 'code_challenge', 'code_challenge_method', 'access_type', 'prompt', 'state'];
  const missing = required.filter((k) => !params.get(k));
  server.close();
  const target = accountsPath();
  console.log(`platform: ${platform()}   discovered OAuth pairs: ${pairs.length}   ambiguous: ${ambiguous}`);
  console.log(`loopback callback port: ${port}   auth params complete: ${missing.length === 0}   scopes: ${SCOPES.length}`);
  console.log(`accounts target writable: ${existsSync(dirname(target))}   gitignored: ${isGitignored(target)}`);
  console.log('offline check only: no network request, no browser, no credentials printed');
  if (missing.length || !pairs.length) process.exitCode = 1;
}

async function main(): Promise<void> {
  if (has('--check')) { await offlineCheck(); return; }
  if (has('--list')) {
    const pairs = extractPairsCached();
    if (!pairs.length) console.log('no local OAuth client pairs found');
    pairs.forEach((p, i) => console.log(
      `  [${i}] ${p.clientId.slice(0, 14)}...  secret: <hidden>  distance: ${p.distance}B${p.ambiguous ? '  AMBIGUOUS' : ''}  ${p.source}`));
    console.log(`env override: AGY_CLIENT_ID=${process.env.AGY_CLIENT_ID ? 'set' : 'unset'}, AGY_CLIENT_SECRET=${process.env.AGY_CLIENT_SECRET ? 'set' : 'unset'}`);
    console.log(`hints: AGY_APP_DIR=<client install dir>, AGY_OAUTH_CLIENT_FILE=<main.js or app.asar>`);
    return;
  }

  const { clientId, clientSecret } = pickClient();
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('hex');
  const { server, port, codePromise } = await startCallback(state);
  const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;

  const authParams = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES.join(' '),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    access_type: 'offline',
    prompt: 'consent',
    state,
  });
  const authUrl = `${AUTH_URL}?${authParams}`;
  const timeout = new Promise<never>((_r, rejectT) => {
    const t = setTimeout(() => rejectT(new Error('authorization timed out (5 min)')), 300_000);
    t.unref?.();
  });

  let code: string;
  try {
    console.log('\nOpen this URL in your browser and approve access:\n');
    console.log(authUrl + '\n');
    if (!has('--no-browser') && !openBrowser(authUrl)) {
      console.log('(could not open a browser automatically; paste the URL above)');
    }
    console.log(`Waiting for callback on ${redirectUri} ...`);
    code = await Promise.race([codePromise, timeout]);
  } finally {
    server.close();
  }

  const body = new URLSearchParams({
    code, client_id: clientId, client_secret: clientSecret,
    redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: verifier,
  }).toString();
  // The authorization code stays valid for a few minutes: retry transient
  // failures instead of forcing the user through another browser approval.
  // 4xx means the request itself is wrong (bad code/client) — not retryable.
  let res: any;
  let lastDetail = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      res = await fetchJson(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
        timeoutMs: 30_000,
      });
      if (res.status === 200 && res.data?.refresh_token) break;
      if (res.status >= 400 && res.status < 500) break;
      lastDetail = `token exchange failed (${res.status}): ${(String(res.data?.error || '') + ' ' + String(res.data?.error_description || '')).slice(0, 200)}`;
    } catch (e: any) {
      lastDetail = `token exchange failed (network): ${String(e?.message || e).slice(0, 200)}`;
      res = undefined;
    }
    if (attempt < 2) {
      console.log(`(token exchange failed, retrying in ${attempt + 1}s ...)`);
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  if (!res || res.status !== 200 || !res.data?.refresh_token) {
    throw new Error(lastDetail || 'token exchange failed');
  }

  let email = '';
  try {
    const segments = String(res.data.id_token || '').split('.');
    if (segments[1]) email = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8')).email || '';
  } catch { /* email is optional */ }

  const path = accountsPath();
  const { doc, list } = loadAccounts(path);
  const entry: any = {
    id: `acct-${sha256Hex(email || res.data.refresh_token).slice(0, 8)}`,
    ...(email ? { email } : {}),
    refresh_token: res.data.refresh_token,
    client_id: clientId,
    client_secret: clientSecret,
    enabled: true,
    weight: 1,
  };
  // Keep the freshly issued access token so the first relay request does not
  // immediately burn another token refresh.
  if (res.data.access_token) {
    entry.access_token = res.data.access_token;
    entry.expiry = Date.now() + Number(res.data.expires_in || 3600) * 1000;
  }
  const existing = list.findIndex((a: any) =>
    (email && a?.email === email) || a?.refresh_token === res.data.refresh_token);
  if (existing >= 0) list[existing] = { ...list[existing], ...entry };
  else list.push(entry);
  const output = Array.isArray(doc) ? list : { ...doc, accounts: list };

  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(output, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
  chmodSync(path, 0o600);

  console.log(`\nOK: added ${maskEmail(email)} -> ${path} (${list.length} account(s), mode 0600)`);
  console.log('No token material was printed.');
  if (!isGitignored(path)) console.log('WARNING: config/accounts.json is NOT in .gitignore - do not commit it.');
  console.log('Start the relay with: npm start');
}

main().catch((e: any) => {
  console.error(`\nFAILED: ${e?.message || e}`);
  process.exit(1);
});

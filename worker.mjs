import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HAS_CJK = /[\u4e00-\u9fff]/;
const REQ_TIMEOUT_MS = 6000;
const LS_TIMEOUT_MS = 3000;
const MAX_TITLE_LEN = 40;
const DEBOUNCE_MS = 800;
const COOLDOWN_MS = 10 * 60 * 1000;
const PROXY_CACHE_MS = 60 * 1000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CODE_TOKEN_RE = /\b[A-Za-z0-9_-]+\.(?:cs|ts|tsx|js|jsx|mjs|json|md|py|proto|prefab|asset|shader|lua|yaml|yml)\b|\b[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+\b|\b(?:[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|[a-z]+[A-Z][A-Za-z0-9]*)\b/g;
const UUID_PBTXT_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.pbtxt$/i;

const inFlight = new Set();
const cooldownMap = new Map();
const debounceTimers = new Map();
let cachedProxy = { value: null, expiresAt: 0 };

function getStatusPath() {
  const dataDir = String(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '').trim();
  if (dataDir) {
    return path.join(dataDir, 'status.json');
  }
  return path.join(__dirname, 'status.json');
}

function writeStatus(patch) {
  try {
    const statusPath = getStatusPath();
    fs.mkdirSync(path.dirname(statusPath), { recursive: true });
    let prev = {};
    if (fs.existsSync(statusPath)) {
      try {
        prev = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
      } catch {
        prev = {};
      }
    }
    const next = {
      ...prev,
      timestamp: new Date().toISOString(),
      hasLsAddress: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
      hasCsrfToken: Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN),
      ...patch,
    };
    fs.writeFileSync(statusPath, JSON.stringify(next, null, 2), 'utf8');
  } catch {
    // 静默忽略状态文件写入失败
  }
}

function normalizeProxyUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  // Windows ProxyServer 可能是 "http=127.0.0.1:7897;https=127.0.0.1:7897" 或 "127.0.0.1:7897"
  let candidate = s;
  if (s.includes('=')) {
    const parts = s.split(';').map((p) => p.trim()).filter(Boolean);
    const httpsPart = parts.find((p) => p.toLowerCase().startsWith('https='));
    const httpPart = parts.find((p) => p.toLowerCase().startsWith('http='));
    const chosen = httpsPart || httpPart || parts[0];
    candidate = chosen.slice(chosen.indexOf('=') + 1).trim();
  }
  if (!candidate) return null;
  if (!/^[a-z]+:\/\//i.test(candidate)) {
    candidate = `http://${candidate}`;
  }
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u;
  } catch {
    return null;
  }
}

function detectSystemProxy() {
  const now = Date.now();
  if (now < cachedProxy.expiresAt) {
    return cachedProxy.value;
  }
  let proxyUrl = normalizeProxyUrl(
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy
  );

  if (!proxyUrl && process.platform === 'win32') {
    try {
      const regOut = execFileSync(
        'reg.exe',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'utf8', timeout: 1500, windowsHide: true }
      );
      const enableMatch = regOut.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
      const enabled = enableMatch ? parseInt(enableMatch[1], 16) !== 0 : false;
      if (enabled) {
        const serverMatch = regOut.match(/ProxyServer\s+REG_SZ\s+(.+)/i);
        if (serverMatch?.[1]) {
          proxyUrl = normalizeProxyUrl(serverMatch[1]);
        }
      }
    } catch {
      // 忽略注册表读取失败
    }
  }

  cachedProxy = { value: proxyUrl, expiresAt: now + PROXY_CACHE_MS };
  return proxyUrl;
}

function requestViaHttpConnectProxy(targetUrl, proxyUrl, options = {}, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(targetUrl);
    const timeoutMs = options.timeoutMs || REQ_TIMEOUT_MS;
    const method = options.method || 'GET';
    const headers = { ...(options.headers || {}) };
    const body = options.body || null;
    if (body && !headers['Content-Length']) {
      headers['Content-Length'] = Buffer.byteLength(body);
    }

    let settled = false;
    let connectReq = null;
    let innerReq = null;
    let tunnelSocket = null;

    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { connectReq?.destroy(); } catch {}
        try { innerReq?.destroy(); } catch {}
        try { tunnelSocket?.destroy(); } catch {}
        reject(err);
      } else {
        resolve(res);
      }
    };

    const timer = setTimeout(() => {
      finish(new Error(`Proxy request timeout (${timeoutMs}ms)`));
    }, timeoutMs);

    const targetPort = urlObj.port || (urlObj.protocol === 'https:' ? '443' : '80');
    const connectHeaders = { Host: `${urlObj.hostname}:${targetPort}` };
    if (proxyUrl.username || proxyUrl.password) {
      const auth = Buffer.from(
        `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`
      ).toString('base64');
      connectHeaders['Proxy-Authorization'] = `Basic ${auth}`;
    }

    connectReq = http.request({
      host: proxyUrl.hostname,
      port: Number(proxyUrl.port || 80),
      method: 'CONNECT',
      path: `${urlObj.hostname}:${targetPort}`,
      headers: connectHeaders,
    });

    connectReq.on('connect', (res, socket) => {
      tunnelSocket = socket;
      if (res.statusCode !== 200) {
        finish(new Error(`Proxy CONNECT HTTP ${res.statusCode}`));
        return;
      }
      const reqMod = urlObj.protocol === 'https:' ? https : http;
      const reqOpts = {
        host: urlObj.hostname,
        port: Number(targetPort),
        path: `${urlObj.pathname}${urlObj.search}`,
        method,
        headers: { Host: urlObj.host, ...headers },
        socket,
        agent: false,
      };
      if (urlObj.protocol === 'https:') {
        reqOpts.servername = urlObj.hostname;
      }

      innerReq = reqMod.request(reqOpts, (innerRes) => {
        const status = innerRes.statusCode || 0;
        const location = innerRes.headers.location;
        if (status >= 300 && status < 400 && location && redirectCount < 5) {
          innerRes.resume();
          const nextUrl = new URL(location, urlObj).toString();
          clearTimeout(timer);
          settled = true;
          requestViaHttpConnectProxy(nextUrl, proxyUrl, { ...options, method: status === 307 || status === 308 ? method : 'GET', body: status === 307 || status === 308 ? body : null }, redirectCount + 1)
            .then(resolve, reject);
          return;
        }

        const chunks = [];
        innerRes.on('data', (chunk) => chunks.push(chunk));
        innerRes.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const setCookies = innerRes.headers['set-cookie'] || [];
          finish(null, {
            ok: status >= 200 && status < 300,
            status,
            url: targetUrl,
            headers: innerRes.headers,
            setCookies: Array.isArray(setCookies) ? setCookies : [setCookies],
            text,
          });
        });
        innerRes.on('error', (err) => finish(err));
      });

      innerReq.on('error', (err) => finish(err));
      if (body) innerReq.write(body);
      innerReq.end();
    });

    connectReq.on('error', (err) => finish(err));
    connectReq.end();
  });
}

async function externalFetch(url, options = {}) {
  const timeoutMs = options.timeoutMs || REQ_TIMEOUT_MS;
  const proxyUrl = detectSystemProxy();

  const doDirect = async () => {
    const res = await fetch(url, {
      method: options.method || 'GET',
      headers: options.headers || {},
      body: options.body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    const setCookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
    return {
      ok: res.ok,
      status: res.status,
      url: res.url || url,
      headers: Object.fromEntries(res.headers.entries()),
      setCookies,
      text,
    };
  };

  if (proxyUrl) {
    try {
      return await requestViaHttpConnectProxy(url, proxyUrl, { ...options, timeoutMs });
    } catch {
      return await doDirect();
    }
  }
  return await doDirect();
}

function maskCodeTokens(text) {
  const tokens = [];
  const masked = String(text || '').replace(CODE_TOKEN_RE, (match) => {
    const idx = tokens.length;
    tokens.push(match);
    return `ZXCODE${idx}XZ`;
  });
  return { masked, tokens };
}

function restoreCodeTokens(translated, tokens) {
  let out = String(translated || '');
  if (tokens.length > 0) {
    out = out.replace(/ZX\s*CODE\s*_?\s*(\d+)\s*XZ/gi, (full, idxStr) => {
      const idx = Number(idxStr);
      return Number.isInteger(idx) && tokens[idx] !== undefined ? tokens[idx] : full;
    });
  }
  out = out
    .replace(/\s+/g, ' ')
    .replace(/([A-Za-z0-9_])([\u4e00-\u9fff])/g, '$1 $2')
    .replace(/([\u4e00-\u9fff])([A-Za-z0-9_])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[。.!！?？;；,，:：]+$/, '')
    .trim();
  if (out.length > MAX_TITLE_LEN) {
    out = out.slice(0, MAX_TITLE_LEN).trim();
  }
  return out;
}

async function translateViaGoogleGtx(masked) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=${encodeURIComponent(masked)}`;
  const res = await externalFetch(url, {
    method: 'GET',
    headers: { 'User-Agent': UA },
  });
  if (!res.ok) {
    throw new Error(`Google GTX HTTP ${res.status}`);
  }
  const json = JSON.parse(res.text);
  const segments = Array.isArray(json?.[0]) ? json[0] : [];
  const text = segments.map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : '')).join('');
  if (!text.trim()) {
    throw new Error('Google GTX empty translation');
  }
  return text;
}

async function translateViaBing(masked) {
  const pageRes = await externalFetch('https://www.bing.com/translator', {
    method: 'GET',
    headers: { 'User-Agent': UA },
  });
  if (!pageRes.ok) {
    throw new Error(`Bing page HTTP ${pageRes.status}`);
  }
  const html = pageRes.text;
  const origin = new URL(pageRes.url || 'https://www.bing.com/translator').origin;
  const ig = html.match(/IG\s*:\s*"([^"]+)"/)?.[1];
  const iid = html.match(/data-iid="([^"]+)"/)?.[1] || 'translator.5023';
  const helper = html.match(/params_AbusePreventionHelper\s*=\s*\[(\d+)\s*,\s*"([^"]+)"\s*,\s*(\d+)\]/);
  if (!ig || !helper?.[1] || !helper?.[2]) {
    throw new Error('Bing token parse failed');
  }
  const cookieHeader = (pageRes.setCookies || [])
    .map((c) => String(c).split(';')[0].trim())
    .filter(Boolean)
    .join('; ');

  const trUrl = `${origin}/ttranslatev3?isVertical=1&IG=${encodeURIComponent(ig)}&IID=${encodeURIComponent(`${iid}.1`)}`;
  const body = new URLSearchParams({
    fromLang: 'auto-detect',
    text: masked,
    to: 'zh-Hans',
    token: helper[2],
    key: helper[1],
  }).toString();
  const trHeaders = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
    Referer: `${origin}/translator`,
    'User-Agent': UA,
  };
  if (cookieHeader) {
    trHeaders.Cookie = cookieHeader;
  }
  const trRes = await externalFetch(trUrl, {
    method: 'POST',
    headers: trHeaders,
    body,
  });
  if (!trRes.ok) {
    throw new Error(`Bing translate HTTP ${trRes.status}`);
  }
  const arr = JSON.parse(trRes.text);
  const text = arr?.[0]?.translations?.[0]?.text;
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('Bing empty translation');
  }
  return text;
}

async function translateToZh(text) {
  const { masked, tokens } = maskCodeTokens(text);
  let route = '';
  let raw = '';
  try {
    raw = await translateViaGoogleGtx(masked);
    route = 'google';
  } catch {
    try {
      raw = await translateViaBing(masked);
      route = 'bing';
    } catch {
      return null;
    }
  }
  const restored = restoreCodeTokens(raw, tokens);
  if (!restored || !HAS_CJK.test(restored)) {
    return null;
  }
  return { text: restored, route, masked, tokens };
}

async function callConversationService(method, body) {
  const lsAddress = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddress || !csrfToken) {
    throw new Error('Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN');
  }
  const url = `http://${lsAddress}/product.v1.ConversationService/${method}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrfToken,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(LS_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`ConversationService/${method} HTTP ${res.status}`);
  }
  return res.json();
}

function isCoolingDown(id, title) {
  const key = `${id}\0${title}`;
  const until = cooldownMap.get(key);
  if (!until) return false;
  if (Date.now() >= until) {
    cooldownMap.delete(key);
    return false;
  }
  return true;
}

function markCooldown(id, title) {
  const key = `${id}\0${title}`;
  cooldownMap.set(key, Date.now() + COOLDOWN_MS);
  if (cooldownMap.size > 500) {
    const oldest = cooldownMap.keys().next().value;
    if (oldest !== undefined) cooldownMap.delete(oldest);
  }
}

async function processConversation(id) {
  if (!id || inFlight.has(id)) return;
  inFlight.add(id);
  try {
    const conv = await callConversationService('GetConversation', { conversationId: id });
    const title = String(conv?.annotations?.title || '').trim();
    if (!title || HAS_CJK.test(title)) {
      return;
    }
    if (isCoolingDown(id, title)) {
      return;
    }

    const translated = await translateToZh(title);
    if (!translated || !HAS_CJK.test(translated.text) || translated.text === title) {
      markCooldown(id, title);
      return;
    }

    await callConversationService('UpdateConversation', {
      conversationId: id,
      annotations: { title: translated.text },
    });

    markCooldown(id, title);
    console.log(`[auto-zh-title] renamed ${id}: "${title}" -> "${translated.text}" via ${translated.route}`);
    writeStatus({
      state: 'running',
      lastRenamed: {
        conversationId: id,
        before: title,
        after: translated.text,
        route: translated.route,
        at: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error(`[auto-zh-title] process error (${id}): ${err?.message || err}`);
  } finally {
    inFlight.delete(id);
  }
}

async function scanActiveConversations() {
  const data = await callConversationService('ListConversations', {
    pageSize: 50,
    includeArchived: false,
  });
  const conversations = Array.isArray(data?.conversations) ? data.conversations : [];
  for (const conv of conversations) {
    const id = String(conv?.id || '').trim();
    const title = String(conv?.annotations?.title || '').trim();
    if (id && title && !HAS_CJK.test(title)) {
      await processConversation(id);
    }
  }
  return conversations.length;
}

function scheduleConversation(id) {
  if (!id) return;
  const existing = debounceTimers.get(id);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    debounceTimers.delete(id);
    processConversation(id).catch(() => {});
  }, DEBOUNCE_MS);
  timer.unref?.();
  debounceTimers.set(id, timer);
}

async function main() {
  const argv = process.argv.slice(2);
  const dryRunIdx = argv.indexOf('--dry-run');
  if (dryRunIdx !== -1) {
    const sample = argv.slice(dryRunIdx + 1).join(' ').trim();
    const result = await translateToZh(sample);
    console.log(JSON.stringify({ input: sample, proxy: detectSystemProxy()?.origin || null, result }, null, 2));
    return;
  }

  const once = argv.includes('--once');
  const hasLsAddress = Boolean(String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim());
  const hasCsrfToken = Boolean(String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim());

  console.log(`[auto-zh-title] started pid=${process.pid} hasLsAddress=${hasLsAddress} hasCsrfToken=${hasCsrfToken}`);

  if (!hasLsAddress || !hasCsrfToken) {
    writeStatus({ state: 'missing_env' });
    console.log('[auto-zh-title] state=missing_env: ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN not injected, exiting cleanly.');
    process.exit(0);
  }

  writeStatus({ state: once ? 'once_scan' : 'running' });

  try {
    const scanned = await scanActiveConversations();
    console.log(`[auto-zh-title] initial scan complete (${scanned} conversations checked)`);
  } catch (err) {
    console.error(`[auto-zh-title] initial scan failed: ${err?.message || err}`);
    if (once) {
      process.exit(1);
    }
  }

  if (once) {
    process.exit(0);
  }

  const annotationsDir = path.join(os.homedir(), '.gemini', 'antigravity', 'annotations');
  fs.mkdirSync(annotationsDir, { recursive: true });

  const watcher = fs.watch(annotationsDir, (_eventType, filename) => {
    if (!filename) return;
    const match = String(filename).match(UUID_PBTXT_RE);
    if (match) {
      scheduleConversation(match[1]);
    }
  });

  watcher.on('error', (err) => {
    console.error(`[auto-zh-title] watcher error: ${err?.message || err}`);
  });

  const shutdown = (signal) => {
    console.log(`[auto-zh-title] stopping on ${signal}`);
    for (const timer of debounceTimers.values()) {
      clearTimeout(timer);
    }
    debounceTimers.clear();
    try {
      watcher.close();
    } catch {}
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

await main();

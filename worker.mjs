import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HAS_CJK = /[\u4e00-\u9fff]/;
const REQ_TIMEOUT_MS = 4000;
const LS_TIMEOUT_MS = 3000;
const MAX_TITLE_LEN = 40;
const DEBOUNCE_MS = 800;
const COOLDOWN_MS = 10 * 60 * 1000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CODE_TOKEN_RE = /\b[A-Za-z0-9_-]+\.(?:cs|ts|tsx|js|jsx|mjs|json|md|py|proto|prefab|asset|shader|lua|yaml|yml)\b|\b[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+\b|\b(?:[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|[a-z]+[A-Z][A-Za-z0-9]*)\b/g;
const UUID_PBTXT_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.pbtxt$/i;

const inFlight = new Set();
const cooldownMap = new Map();
const debounceTimers = new Map();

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
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Google GTX HTTP ${res.status}`);
  }
  const json = await res.json();
  const segments = Array.isArray(json?.[0]) ? json[0] : [];
  const text = segments.map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : '')).join('');
  if (!text.trim()) {
    throw new Error('Google GTX empty translation');
  }
  return text;
}

async function translateViaBing(masked) {
  const pageRes = await fetch('https://www.bing.com/translator', {
    method: 'GET',
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
  });
  if (!pageRes.ok) {
    throw new Error(`Bing page HTTP ${pageRes.status}`);
  }
  const html = await pageRes.text();
  const ig = html.match(/IG\s*:\s*"([^"]+)"/)?.[1];
  const iid = html.match(/data-iid="([^"]+)"/)?.[1] || 'translator.5023';
  const helper = html.match(/params_AbusePreventionHelper\s*=\s*\[(\d+)\s*,\s*"([^"]+)"\s*,\s*(\d+)\]/);
  if (!ig || !helper?.[1] || !helper?.[2]) {
    throw new Error('Bing token parse failed');
  }
  const trUrl = `https://www.bing.com/ttranslatev3?isVertical=1&IG=${encodeURIComponent(ig)}&IID=${encodeURIComponent(`${iid}.1`)}`;
  const body = new URLSearchParams({
    fromLang: 'auto-detect',
    text: masked,
    to: 'zh-Hans',
    token: helper[2],
    key: helper[1],
  }).toString();
  const trRes = await fetch(trUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      Referer: 'https://www.bing.com/translator',
      'User-Agent': UA,
    },
    body,
    signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
  });
  if (!trRes.ok) {
    throw new Error(`Bing translate HTTP ${trRes.status}`);
  }
  const arr = await trRes.json();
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
    const sample = String(argv[dryRunIdx + 1] || '');
    const result = await translateToZh(sample);
    console.log(JSON.stringify({ input: sample, result }, null, 2));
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

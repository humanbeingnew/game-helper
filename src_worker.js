/**
 * 9만 에이커 분석실 v7.0.0
 * - 기존 device_learning 스냅샷을 보존하면서 정규화된 집계 테이블에 누적
 * - 영상/프레임/OCR 원문은 서버로 전송하지 않음
 * - 선택적 Cloudflare Turnstile 검증 지원
 */
const VERSION = '7.0.0';
const MAX_BODY_BYTES = 180_000;
const MAX_STATE_BYTES = 120_000;
const SCREEN_TYPES = ['지도/영지 화면', '병종/편성 화면', '정보/상세 화면', '전투/결과 화면', '메뉴/공략 화면', '화면 종류 미분류'];
const WORD_RE = /^[가-힣a-z0-9]{2,18}$/i;
const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store, max-age=0',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};
const EMPTY = () => ({
  schema_version: 2,
  observations: 0,
  sessions: 0,
  corrections: 0,
  screenCounts: {},
  provisional: {}, // v6 호환용. 새 버전에서는 검증 규칙으로 사용하지 않음
  userRules: {},
  transitions: {},
  lastUpdated: null
});

const json = (data, status = 200, extraHeaders = {}) => new Response(JSON.stringify(data), {
  status,
  headers: { ...JSON_HEADERS, ...extraHeaders }
});
const clampInt = (value, max = 1_000_000_000) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(max, Math.floor(n))) : 0;
};

function cleanCountMap(input, allowed = null, maxKeys = 500) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [key, value] of Object.entries(input).slice(0, maxKeys)) {
    if (typeof key !== 'string' || key.length > 100) continue;
    if (allowed && !allowed.includes(key)) continue;
    const count = clampInt(value);
    if (count > 0) out[key] = count;
  }
  return out;
}

function sanitizeState(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid learning state');
  const out = EMPTY();
  out.observations = clampInt(input.observations);
  out.sessions = clampInt(input.sessions);
  out.corrections = clampInt(input.corrections);
  out.screenCounts = cleanCountMap(input.screenCounts, SCREEN_TYPES, SCREEN_TYPES.length);

  // Keep bounded v6 data for backup compatibility, but do not treat old predictions as verified labels.
  if (input.provisional && typeof input.provisional === 'object' && !Array.isArray(input.provisional)) {
    for (const [word, counts] of Object.entries(input.provisional).slice(0, 400)) {
      if (!WORD_RE.test(word)) continue;
      const cleaned = cleanCountMap(counts, SCREEN_TYPES, SCREEN_TYPES.length);
      if (Object.keys(cleaned).length) out.provisional[word] = cleaned;
    }
  }

  if (input.userRules && typeof input.userRules === 'object' && !Array.isArray(input.userRules)) {
    for (const [word, rule] of Object.entries(input.userRules).slice(0, 500)) {
      if (!WORD_RE.test(word) || !rule || typeof rule !== 'object' || Array.isArray(rule)) continue;
      const counts = cleanCountMap(rule.counts, SCREEN_TYPES, SCREEN_TYPES.length);
      if (Object.keys(counts).length) out.userRules[word] = { counts };
    }
  }
  out.transitions = cleanCountMap(input.transitions, null, 300);
  const parsed = Date.parse(input.lastUpdated || '');
  out.lastUpdated = Number.isFinite(parsed) ? new Date(Math.min(parsed, Date.now())).toISOString() : null;
  return out;
}

function deriveRules(userRules) {
  const rules = {};
  for (const [word, rule] of Object.entries(userRules || {})) {
    const rows = Object.entries(rule?.counts || {}).filter(([screen, count]) => SCREEN_TYPES.includes(screen) && count > 0).sort((a, b) => b[1] - a[1]);
    const total = rows.reduce((sum, row) => sum + row[1], 0);
    if (!rows.length || total < 2) continue;
    const ratio = rows[0][1] / total;
    if (ratio >= 0.65 && (rows.length === 1 || rows[0][1] > rows[1][1])) {
      rules[word] = { screen: rows[0][0], total, ratio: Number(ratio.toFixed(2)) };
    }
  }
  return rules;
}

function isSameOrigin(request, url) {
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) return false;
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
  return true;
}

async function rateLimit(request, env, action) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip));
  const ipHash = [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, '0')).join('');
  const now = Date.now();
  const windowStart = Math.floor(now / 600_000) * 600_000;
  const key = `${action}:${ipHash}`;
  const limit = action === 'write' ? 120 : 900;
  const row = await env.LEARNING_DB.prepare(`
    INSERT INTO api_rate_limits(bucket_key,window_start,request_count,expires_at)
    VALUES(?,?,1,?)
    ON CONFLICT(bucket_key) DO UPDATE SET
      request_count=CASE WHEN api_rate_limits.window_start < excluded.window_start THEN 1 ELSE api_rate_limits.request_count+1 END,
      window_start=CASE WHEN api_rate_limits.window_start < excluded.window_start THEN excluded.window_start ELSE api_rate_limits.window_start END,
      expires_at=excluded.expires_at
    RETURNING request_count
  `).bind(key, windowStart, now + 24 * 60 * 60 * 1000).first();
  if (row?.request_count === 1) {
    await env.LEARNING_DB.prepare('DELETE FROM api_rate_limits WHERE expires_at < ?').bind(now).run();
  }
  return (row?.request_count || 0) <= limit;
}

function turnstileMode(env) {
  const hasSecret = typeof env.TURNSTILE_SECRET_KEY === 'string' && env.TURNSTILE_SECRET_KEY.length > 10;
  const hasSite = typeof env.TURNSTILE_SITE_KEY === 'string' && env.TURNSTILE_SITE_KEY.length > 10;
  return { configured: hasSecret && hasSite, misconfigured: hasSecret !== hasSite, siteKey: hasSite ? env.TURNSTILE_SITE_KEY : null };
}

async function verifyTurnstile(token, request, url, env) {
  const mode = turnstileMode(env);
  if (mode.misconfigured) return { ok: false, error: 'TURNSTILE_CONFIGURATION_ERROR' };
  if (!mode.configured) return { ok: true, skipped: true };
  if (typeof token !== 'string' || token.length < 10 || token.length > 2048) return { ok: false, error: 'TURNSTILE_REQUIRED' };
  try {
    const form = new FormData();
    form.set('secret', env.TURNSTILE_SECRET_KEY);
    form.set('response', token);
    form.set('idempotency_key', crypto.randomUUID());
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    if (!response.ok) return { ok: false, error: 'TURNSTILE_UNAVAILABLE' };
    const result = await response.json();
    if (!result.success || result.hostname !== url.hostname || result.action !== 'learning_sync') {
      return { ok: false, error: 'TURNSTILE_REJECTED' };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'TURNSTILE_UNAVAILABLE' };
  }
}

function buildCountStatements(env, deviceId, state, updatedAt) {
  const db = env.LEARNING_DB;
  const upsert = (kind, itemExpr, subExpr, jsonParam, extraFrom = '', extraWhere = '') => db.prepare(`
    INSERT INTO device_learning_counts(device_id,kind,item,sub_item,count,updated_at)
    SELECT ?, '${kind}', ${itemExpr}, ${subExpr}, CAST(j.value AS INTEGER), ?
    FROM ${extraFrom || 'json_each(?) j'}
    ${extraWhere}
    WHERE CAST(j.value AS INTEGER) > 0
    ON CONFLICT(device_id,kind,item,sub_item) DO UPDATE SET
      count=MAX(device_learning_counts.count, excluded.count),
      updated_at=MAX(device_learning_counts.updated_at, excluded.updated_at)
  `).bind(deviceId, updatedAt, jsonParam);

  const statements = [];
  statements.push(upsert('metric', 'j.key', "''", JSON.stringify({
    observations: state.observations,
    sessions: state.sessions,
    corrections: state.corrections
  })));
  statements.push(upsert('screen', 'j.key', "''", JSON.stringify(state.screenCounts)));
  statements.push(upsert('transition', 'j.key', "''", JSON.stringify(state.transitions)));
  // userRules is an object of {word:{counts:{screen:count}}}; flatten with SQLite JSON1.
  statements.push(db.prepare(`
    INSERT INTO device_learning_counts(device_id,kind,item,sub_item,count,updated_at)
    SELECT ?, 'user_rule', words.key, screens.key, CAST(screens.value AS INTEGER), ?
    FROM json_each(?) AS words
    JOIN json_each(json_extract(words.value, '$.counts')) AS screens
    WHERE CAST(screens.value AS INTEGER) > 0
    ON CONFLICT(device_id,kind,item,sub_item) DO UPDATE SET
      count=MAX(device_learning_counts.count, excluded.count),
      updated_at=MAX(device_learning_counts.updated_at, excluded.updated_at)
  `).bind(deviceId, updatedAt, JSON.stringify(state.userRules)));
  return statements;
}

async function sharedWithout(env, deviceId) {
  const db = env.LEARNING_DB;
  const results = await db.batch([
    db.prepare("SELECT item, SUM(count) AS total FROM device_learning_counts WHERE device_id != ? AND kind='metric' GROUP BY item").bind(deviceId),
    db.prepare("SELECT item, SUM(count) AS total FROM device_learning_counts WHERE device_id != ? AND kind='screen' GROUP BY item").bind(deviceId),
    db.prepare("SELECT item, sub_item, SUM(count) AS total FROM device_learning_counts WHERE device_id != ? AND kind='user_rule' GROUP BY item, sub_item ORDER BY item LIMIT 2500").bind(deviceId),
    db.prepare("SELECT item, SUM(count) AS total FROM device_learning_counts WHERE device_id != ? AND kind='transition' GROUP BY item ORDER BY total DESC LIMIT 300").bind(deviceId),
    db.prepare('SELECT COUNT(*) AS total FROM device_learning WHERE device_id != ?').bind(deviceId)
  ]);
  const state = EMPTY();
  for (const row of results[0].results || []) {
    if (row.item in state && ['observations', 'sessions', 'corrections'].includes(row.item)) state[row.item] = clampInt(row.total);
  }
  for (const row of results[1].results || []) if (SCREEN_TYPES.includes(row.item)) state.screenCounts[row.item] = clampInt(row.total);
  for (const row of results[2].results || []) {
    if (!WORD_RE.test(row.item) || !SCREEN_TYPES.includes(row.sub_item)) continue;
    state.userRules[row.item] ||= { counts: {} };
    state.userRules[row.item].counts[row.sub_item] = clampInt(row.total);
  }
  for (const row of results[3].results || []) if (typeof row.item === 'string') state.transitions[row.item] = clampInt(row.total);
  state.autoRules = deriveRules(state.userRules);
  state.lastUpdated = new Date().toISOString();
  return { state, devices: clampInt(results[4].results?.[0]?.total || 0) };
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      if (url.pathname === '/api/status' && request.method === 'GET') {
        const ts = turnstileMode(env);
        return json({
          service: '9만 에이커 분석실', version: VERSION, status: '정상 작동',
          runtime: 'Cloudflare Workers + D1', sharedLearning: !!env.LEARNING_DB,
          storage: env.LEARNING_DB ? 'Cloudflare D1 정규화 공통 저장소' : 'D1 설정 필요',
          storesOriginalVideo: false, storesRawOcr: false,
          turnstileEnabled: ts.configured, turnstileMisconfigured: ts.misconfigured,
          turnstileSiteKey: ts.siteKey
        });
      }

      if (url.pathname === '/api/learning/shared' && request.method === 'GET') {
        if (!env.LEARNING_DB) return json({ error: 'D1_NOT_CONFIGURED' }, 503);
        if (!isSameOrigin(request, url)) return json({ error: 'CROSS_ORIGIN_BLOCKED' }, 403);
        const deviceId = url.searchParams.get('device_id') || '';
        if (!/^[a-f0-9-]{20,80}$/i.test(deviceId)) return json({ error: 'INVALID_DEVICE_ID' }, 400);
        if (!await rateLimit(request, env, 'read')) return json({ error: 'RATE_LIMITED' }, 429);
        try {
          const shared = await sharedWithout(env, deviceId);
          return json({ shared_state: shared.state, contributing_devices: shared.devices });
        } catch {
          return json({ error: 'DATABASE_READ_FAILED', message: '공통 학습 데이터를 읽지 못했습니다.' }, 503);
        }
      }

      if (url.pathname === '/api/learning/sync' && request.method === 'POST') {
        if (!env.LEARNING_DB) return json({ error: 'D1_NOT_CONFIGURED' }, 503);
        if (!isSameOrigin(request, url)) return json({ error: 'CROSS_ORIGIN_BLOCKED' }, 403);
        if (!(request.headers.get('Content-Type') || '').toLowerCase().includes('application/json')) return json({ error: 'JSON_REQUIRED' }, 415);
        const contentLength = Number(request.headers.get('Content-Length') || 0);
        if (contentLength > MAX_BODY_BYTES) return json({ error: 'REQUEST_TOO_LARGE' }, 413);
        if (!await rateLimit(request, env, 'write')) return json({ error: 'RATE_LIMITED', message: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 429);
        let raw;
        try { raw = await request.text(); } catch { return json({ error: 'INVALID_BODY' }, 400); }
        if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return json({ error: 'REQUEST_TOO_LARGE' }, 413);
        let body;
        try { body = JSON.parse(raw); } catch { return json({ error: 'INVALID_JSON' }, 400); }
        const deviceId = body?.device_id || '';
        if (!/^[a-f0-9-]{20,80}$/i.test(deviceId)) return json({ error: 'INVALID_DEVICE_ID' }, 400);
        let state;
        try { state = sanitizeState(body.learning_state); } catch { return json({ error: 'INVALID_LEARNING_STATE' }, 400); }
        const payload = JSON.stringify(state);
        if (new TextEncoder().encode(payload).byteLength > MAX_STATE_BYTES) return json({ error: 'STATE_TOO_LARGE' }, 413);

        const ts = turnstileMode(env);
        if (ts.misconfigured) return json({ error: 'TURNSTILE_CONFIGURATION_ERROR', message: 'Turnstile 키 설정을 확인해 주세요.' }, 503);
        const verification = await verifyTurnstile(body.turnstile_token, request, url, env);
        if (!verification.ok) return json({ error: verification.error, message: '보안 확인을 완료한 뒤 다시 시도해 주세요.' }, 403);

        const parsedClientTime = Date.parse(state.lastUpdated || '');
        const now = Date.now();
        const updatedAt = new Date(Number.isFinite(parsedClientTime) && parsedClientTime <= now + 300_000 ? Math.min(parsedClientTime, now) : now).toISOString();
        try {
          const snapshot = env.LEARNING_DB.prepare(`
            INSERT INTO device_learning(device_id,payload,updated_at) VALUES(?,?,?)
            ON CONFLICT(device_id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at
            WHERE excluded.updated_at >= device_learning.updated_at
          `).bind(deviceId, payload, updatedAt);
          await env.LEARNING_DB.batch([snapshot, ...buildCountStatements(env, deviceId, state, updatedAt)]);
          const shared = await sharedWithout(env, deviceId);
          return json({ ok: true, shared_state: shared.state, contributing_devices: shared.devices });
        } catch {
          return json({ error: 'DATABASE_WRITE_FAILED', message: '공통 학습 저장에 실패했습니다. 잠시 후 다시 시도해 주세요.' }, 503);
        }
      }
      return json({ error: 'NOT_FOUND' }, 404);
    }

    const response = await env.ASSETS.fetch(request);
    return withSecurityHeaders(response);
  }
};

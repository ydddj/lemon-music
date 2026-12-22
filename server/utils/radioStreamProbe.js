/**
 * 公共电台流连通性 / 延迟静默探测。
 * - 后台小步探测，不抢播放与下载带宽
 * - 结果写入 radio_stream_probe；推荐目录按「可用 + 低延迟」优先
 */
import { getDB } from '../db.js'

const PROBE_INTERVAL_MS = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_RADIO_PROBE_INTERVAL_MS || ''), 10)
  if (Number.isFinite(raw) && raw >= 15_000) return raw
  return 30_000
})()

const PROBE_BOOT_MS = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_RADIO_PROBE_BOOT_MS || ''), 10)
  if (Number.isFinite(raw) && raw >= 0) return raw
  return 5 * 60 * 1000
})()

const PROBE_INITIAL_MS = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_RADIO_PROBE_INITIAL_MS || ''), 10)
  if (Number.isFinite(raw) && raw >= 0) return raw
  return 20_000
})()

const PROBE_BATCH = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_RADIO_PROBE_BATCH || ''), 10)
  if (Number.isFinite(raw) && raw >= 1 && raw <= 5) return raw
  return 3
})()

const PROBE_TIMEOUT_MS = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_RADIO_PROBE_TIMEOUT_MS || ''), 10)
  if (Number.isFinite(raw) && raw >= 2000 && raw <= 20_000) return raw
  return 7000
})()

/** 探测成功后多久再复测 */
const OK_REPROBE_MS = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_RADIO_PROBE_OK_TTL_MS || ''), 10)
  if (Number.isFinite(raw) && raw >= 30 * 60 * 1000) return raw
  return 6 * 60 * 60 * 1000
})()

/** 失败后多久再试 */
const FAIL_REPROBE_MS = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_RADIO_PROBE_FAIL_TTL_MS || ''), 10)
  if (Number.isFinite(raw) && raw >= 10 * 60 * 1000) return raw
  return 2 * 60 * 60 * 1000
})()

const USER_AGENT = 'LemonMusic/1.0 (+radio-stream-probe)'

let tablesReady = false
let timer = null
let started = false
let running = false
let lastRunAt = 0
let lastError = ''
let lastProbed = 0
let lastOk = 0
let lastLatencyMs = 0

export function ensureRadioProbeTables() {
  const db = getDB()
  if (!db) return
  if (tablesReady) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS radio_stream_probe (
      stationuuid TEXT PRIMARY KEY,
      url TEXT NOT NULL DEFAULT '',
      ok INTEGER NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      fail_streak INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      probed_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_radio_probe_ok_lat
      ON radio_stream_probe(ok DESC, latency_ms ASC);
    CREATE INDEX IF NOT EXISTS idx_radio_probe_probed
      ON radio_stream_probe(probed_at ASC);
  `)
  tablesReady = true
}

function nowSec() {
  return Math.floor(Date.now() / 1000)
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function upsertRadioProbeResult({
  stationuuid,
  url = '',
  ok = false,
  latencyMs = 0,
  error = '',
} = {}) {
  ensureRadioProbeTables()
  const db = getDB()
  if (!db) return false
  const uuid = String(stationuuid || '').trim()
  if (!uuid) return false
  const ts = nowSec()
  const prev = db.prepare('SELECT fail_streak FROM radio_stream_probe WHERE stationuuid = ?').get(uuid)
  const failStreak = ok ? 0 : Math.min(99, (Number(prev?.fail_streak) || 0) + 1)
  db.prepare(`
    INSERT INTO radio_stream_probe (
      stationuuid, url, ok, latency_ms, fail_streak, last_error, probed_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(stationuuid) DO UPDATE SET
      url = excluded.url,
      ok = excluded.ok,
      latency_ms = excluded.latency_ms,
      fail_streak = excluded.fail_streak,
      last_error = excluded.last_error,
      probed_at = excluded.probed_at,
      updated_at = excluded.updated_at
  `).run(
    uuid,
    String(url || '').slice(0, 2000),
    ok ? 1 : 0,
    Math.max(0, Math.min(120_000, Number(latencyMs) || 0)),
    failStreak,
    String(error || '').slice(0, 300),
    ts,
    ts,
  )
  return true
}

/** 取出待探测电台（优先从未测 / 过期失败 / 过期成功；FM、国内优先） */
export function listStationsNeedingProbe(limit = 1) {
  ensureRadioProbeTables()
  const db = getDB()
  if (!db) return []
  const lim = Math.min(10, Math.max(1, Number(limit) || 1))
  const okCut = nowSec() - Math.floor(OK_REPROBE_MS / 1000)
  const failCut = nowSec() - Math.floor(FAIL_REPROBE_MS / 1000)
  let rows = []
  try {
    rows = db.prepare(`
      SELECT s.stationuuid AS stationuuid, s.url AS url, s.name AS name,
             s.countrycode AS countrycode, s.votes AS votes,
             p.ok AS probe_ok, p.probed_at AS probed_at
      FROM radio_browser_index s
      LEFT JOIN radio_stream_probe p ON p.stationuuid = s.stationuuid
      WHERE s.url != '' AND s.name != ''
        AND (
          p.probed_at IS NULL OR p.probed_at = 0
          OR (COALESCE(p.ok, 0) = 0 AND p.probed_at < ?)
          OR (COALESCE(p.ok, 0) = 1 AND p.probed_at < ?)
        )
      ORDER BY
        CASE
          WHEN p.probed_at IS NULL OR p.probed_at = 0 THEN 0
          WHEN COALESCE(p.ok, 0) = 0 THEN 1
          ELSE 2
        END ASC,
        CASE
          WHEN s.stationuuid LIKE 'htfm-%' THEN 0
          WHEN UPPER(s.countrycode) = 'CN' THEN 1
          ELSE 2
        END ASC,
        s.votes DESC
      LIMIT ?
    `).all(failCut, okCut, lim)
  } catch {
    return []
  }
  return rows.map((r) => ({
    stationuuid: String(r.stationuuid || ''),
    url: String(r.url || ''),
    name: String(r.name || ''),
  })).filter((r) => r.stationuuid && r.url)
}

function bodyLooksLikeMedia(buf, contentType = '') {
  const ct = String(contentType || '').toLowerCase()
  if (/audio\/|video\/|application\/(vnd\.apple\.mpegurl|x-mpegurl|octet-stream)/i.test(ct)) {
    return true
  }
  const text = Buffer.isBuffer(buf)
    ? buf.subarray(0, Math.min(buf.length, 512)).toString('utf8')
    : String(buf || '').slice(0, 512)
  if (/#EXTM3U|#EXTINF|#EXT-X-/i.test(text)) return true
  // icy / binary audio：非 HTML/JSON 即倾向可用
  if (/^\s*</.test(text) && /html|xml/i.test(text)) return false
  if (/^\s*\{/.test(text) && /"error"|"message"/i.test(text)) return false
  if (Buffer.isBuffer(buf) && buf.length >= 32) return true
  return text.length > 0 && !/^\s*<!DOCTYPE|^\s*<html/i.test(text)
}

/**
 * 探测单个流：测 TTFB + 首包是否像可播媒体 / HLS 清单。
 * 不完整下载音频，Range 限制体积。
 */
export async function probeRadioStreamUrl(rawUrl) {
  const url = String(rawUrl || '').trim()
  if (!/^https?:\/\//i.test(url)) {
    return { ok: false, latencyMs: 0, error: 'invalid url' }
  }
  const startedAt = Date.now()
  try {
    const { assertPublicHttpUrl, safeNeedleRequest } = await import('./safeHttpUrl.js')
    await assertPublicHttpUrl(url)
    const res = await safeNeedleRequest('get', url, null, {
      open_timeout: PROBE_TIMEOUT_MS,
      response_timeout: PROBE_TIMEOUT_MS,
      compressed: true,
      decode_body: false,
      headers: {
        'User-Agent': USER_AGENT,
        Accept: '*/*',
        'Icy-MetaData': '1',
        Range: 'bytes=0-4095',
      },
    })
    const latencyMs = Math.max(1, Date.now() - startedAt)
    const code = Number(res?.statusCode) || 0
    if (code === 401 || code === 403 || code === 404 || code >= 500) {
      return { ok: false, latencyMs, error: `HTTP ${code}` }
    }
    // 200 / 206 / 部分台对 Range 回 200
    if (code !== 200 && code !== 206 && code !== 302 && code !== 301) {
      // needle 已跟随跳转；其它码视为失败
      if (code < 200 || code >= 400) {
        return { ok: false, latencyMs, error: `HTTP ${code}` }
      }
    }
    const headers = res?.headers || {}
    if (headers['icy-metaint'] || headers['icy-name'] || headers['icy-br']) {
      return { ok: true, latencyMs, error: '' }
    }
    let body = res?.body
    if (typeof body === 'string') body = Buffer.from(body)
    if (!Buffer.isBuffer(body)) body = Buffer.alloc(0)
    if (bodyLooksLikeMedia(body, headers['content-type'] || headers['Content-Type'] || '')) {
      return { ok: true, latencyMs, error: '' }
    }
    // 空身但 200：部分 shoutcast 对 Range 不友好，仍记为弱可用（延迟作参考）
    if ((code === 200 || code === 206) && latencyMs <= PROBE_TIMEOUT_MS) {
      return { ok: true, latencyMs, error: '' }
    }
    return { ok: false, latencyMs, error: 'unexpected body' }
  } catch (e) {
    return {
      ok: false,
      latencyMs: Math.max(1, Date.now() - startedAt),
      error: e?.message || String(e),
    }
  }
}

export async function probeOneStation(station) {
  const uuid = String(station?.stationuuid || '').trim()
  const url = String(station?.url || '').trim()
  if (!uuid || !url) return null
  const result = await probeRadioStreamUrl(url)
  upsertRadioProbeResult({
    stationuuid: uuid,
    url,
    ok: result.ok,
    latencyMs: result.latencyMs,
    error: result.error,
  })
  return { ...result, stationuuid: uuid }
}

export async function tickRadioProbeOnce() {
  if (running) return { skipped: true }
  running = true
  lastError = ''
  lastProbed = 0
  lastOk = 0
  lastLatencyMs = 0
  try {
    // 确保索引表存在
    const { ensureRadioBrowserIndexTables } = await import('./radioBrowserIndex.js')
    ensureRadioBrowserIndexTables()
    ensureRadioProbeTables()

    const batch = listStationsNeedingProbe(PROBE_BATCH)
    if (!batch.length) {
      lastRunAt = Date.now()
      return { probed: 0, ok: 0 }
    }
    let ok = 0
    for (const st of batch) {
      const r = await probeOneStation(st)
      lastProbed += 1
      if (r?.ok) {
        ok += 1
        lastLatencyMs = r.latencyMs
      }
      // 批次内也歇一下，避免打满上行
      if (batch.length > 1) await delay(800)
    }
    lastOk = ok
    lastRunAt = Date.now()
    if (lastProbed) {
      console.log(
        `[radio-probe] +${lastProbed} ok=${ok}${lastLatencyMs ? ` last=${lastLatencyMs}ms` : ''} pending-ish`,
      )
    }
    return { probed: lastProbed, ok }
  } catch (e) {
    lastError = e?.message || String(e)
    console.warn('[radio-probe] tick failed:', lastError)
    return { probed: 0, ok: 0, error: lastError }
  } finally {
    running = false
  }
}

export function getRadioProbeStatus() {
  ensureRadioProbeTables()
  const db = getDB()
  let stats = { total: 0, ok: 0, fail: 0, avgOkLatencyMs: 0 }
  if (db) {
    try {
      const row = db.prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN ok = 1 THEN 1 ELSE 0 END) AS ok,
          SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS fail,
          AVG(CASE WHEN ok = 1 THEN latency_ms END) AS avg_ok
        FROM radio_stream_probe
      `).get()
      stats = {
        total: Number(row?.total) || 0,
        ok: Number(row?.ok) || 0,
        fail: Number(row?.fail) || 0,
        avgOkLatencyMs: Math.round(Number(row?.avg_ok) || 0),
      }
    } catch {}
  }
  return {
    started,
    running,
    intervalMs: PROBE_INTERVAL_MS,
    batch: PROBE_BATCH,
    timeoutMs: PROBE_TIMEOUT_MS,
    okReprobeMs: OK_REPROBE_MS,
    failReprobeMs: FAIL_REPROBE_MS,
    lastRunAt,
    lastError,
    lastProbed,
    lastOk,
    lastLatencyMs,
    ...stats,
  }
}

export function startRadioStreamProbe() {
  if (started) return
  started = true
  const boot = () => {
    tickRadioProbeOnce().catch(() => {})
    timer = setInterval(() => {
      tickRadioProbeOnce().catch(() => {})
    }, PROBE_INTERVAL_MS)
    timer.unref?.()
  }
  if (PROBE_INITIAL_MS <= 0) boot()
  else setTimeout(boot, PROBE_INITIAL_MS).unref?.()
  console.log(
    `[radio-probe] scheduler armed (first in ${Math.round(PROBE_INITIAL_MS / 1000)}s, every ${Math.round(PROBE_INTERVAL_MS / 1000)}s, batch=${PROBE_BATCH})`,
  )
}

export function stopRadioStreamProbe() {
  started = false
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

export function getRadioProbeBootDelayMs() {
  return PROBE_BOOT_MS
}

/**
 * Radio Browser 索引后台静默拉取。
 * 小步分页，避免打满外网与 CPU；与发现页预热错峰启动。
 */
import {
  getRadioBrowserIndexCount,
  getRadioBrowserIndexStatus,
  listStaleRadioBrowserUuids,
  upsertRadioBrowserStations,
} from './radioBrowserIndex.js'

const WARM_INTERVAL_MS = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_RADIO_WARM_INTERVAL_MS || ''), 10)
  if (Number.isFinite(raw) && raw >= 30_000) return raw
  return 3 * 60 * 1000
})()

const WARM_INITIAL_DELAY_MS = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_RADIO_WARM_INITIAL_MS || ''), 10)
  if (Number.isFinite(raw) && raw >= 0) return raw
  return 12 * 60 * 1000
})()

const PAGE_SIZE = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_RADIO_WARM_PAGE_SIZE || ''), 10)
  if (Number.isFinite(raw) && raw >= 10 && raw <= 100) return raw
  return 50
})()

/** 全球热门分页上限（offset） */
const HOT_OFFSET_CAP = 2000
/** 国内分页上限 */
const CN_OFFSET_CAP = 800

let timer = null
let running = false
let started = false
let cursor = { phase: 'hot', offset: 0 }
let lastRunAt = 0
let lastError = ''
let lastUpserted = 0

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchRemotePage({ countrycode = '', offset = 0, limit = PAGE_SIZE, order = 'votes' } = {}) {
  // 动态 import 避免与 radioStore 循环依赖
  const { fetchRadioBrowserRemote } = await import('./radioStore.js')
  return fetchRadioBrowserRemote({
    q: '',
    tag: '',
    country: '',
    countrycode,
    limit,
    offset,
    order,
  })
}

async function refreshStaleBatch() {
  // 跳过 htfm-：国内 FM 由 hacksFmCatalog 定时全量同步，不走 Radio Browser
  let excludePrefix = ''
  try {
    const { HACKS_FM_UUID_PREFIX } = await import('./hacksFmCatalog.js')
    excludePrefix = HACKS_FM_UUID_PREFIX || ''
  } catch {}
  const uuids = listStaleRadioBrowserUuids(Math.min(20, PAGE_SIZE), { excludePrefix })
  if (!uuids.length) return 0
  const { getRadioBrowserStationByUuidRemote } = await import('./radioStore.js')
  let n = 0
  for (const uuid of uuids) {
    try {
      const station = await getRadioBrowserStationByUuidRemote(uuid)
      if (station) n += upsertRadioBrowserStations([station])
    } catch {}
    await delay(400)
  }
  return n
}

async function tickOnce() {
  if (running) return
  running = true
  lastError = ''
  try {
    // 约每 4 轮穿插一次过期刷新，保持数据不僵死
    if ((cursor.offset / PAGE_SIZE) % 4 === 3 && getRadioBrowserIndexCount() > 0) {
      lastUpserted = await refreshStaleBatch()
      lastRunAt = Date.now()
      if (lastUpserted > 0) {
        console.log(`[radio-index] refreshed ${lastUpserted} stale stations`)
      }
      return
    }

    const isCn = cursor.phase === 'cn'
    const list = await fetchRemotePage({
      countrycode: isCn ? 'CN' : '',
      offset: cursor.offset,
      limit: PAGE_SIZE,
      order: 'votes',
    })
    lastUpserted = upsertRadioBrowserStations(list)
    lastRunAt = Date.now()

    const cap = isCn ? CN_OFFSET_CAP : HOT_OFFSET_CAP
    if (!list.length || cursor.offset + PAGE_SIZE >= cap) {
      cursor = {
        phase: isCn ? 'hot' : 'cn',
        offset: 0,
      }
    } else {
      cursor = {
        phase: cursor.phase,
        offset: cursor.offset + PAGE_SIZE,
      }
    }

    const status = getRadioBrowserIndexStatus()
    console.log(
      `[radio-index] warm ${isCn ? 'cn' : 'hot'} +${lastUpserted} @${cursor.offset === 0 ? 'wrap' : cursor.offset} total=${status.count}`,
    )
  } catch (e) {
    lastError = e?.message || String(e)
    console.warn('[radio-index] warm failed:', lastError)
    // 失败也推进一点，避免卡死在同一页
    cursor = {
      phase: cursor.phase === 'cn' ? 'hot' : 'cn',
      offset: 0,
    }
  } finally {
    running = false
  }
}

export function getRadioBrowserWarmStatus() {
  return {
    started,
    running,
    intervalMs: WARM_INTERVAL_MS,
    pageSize: PAGE_SIZE,
    cursor: { ...cursor },
    lastRunAt,
    lastError,
    lastUpserted,
    index: getRadioBrowserIndexStatus(),
  }
}

export function startRadioBrowserWarm() {
  if (started) return
  started = true
  const boot = () => {
    tickOnce().catch(() => {})
    timer = setInterval(() => {
      tickOnce().catch(() => {})
    }, WARM_INTERVAL_MS)
    timer.unref?.()
  }
  if (WARM_INITIAL_DELAY_MS <= 0) boot()
  else setTimeout(boot, WARM_INITIAL_DELAY_MS).unref?.()
  console.log(
    `[radio-index] scheduler armed (first in ${Math.round(WARM_INITIAL_DELAY_MS / 1000)}s, every ${Math.round(WARM_INTERVAL_MS / 1000)}s)`,
  )
}

export function stopRadioBrowserWarm() {
  started = false
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

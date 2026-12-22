import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { getDB } from '../db.js'
import {
  buildGithubAccelerateUrls,
  isGithubOriginUrl,
  rawToJsdelivrUrls,
} from '../utils/githubAccelerate.js'
import { assertPublicHttpUrl, createPinnedAgent, isLikelyPublicHttpUrl, safeNeedleGet, SafeHttpUrlError } from '../utils/safeHttpUrl.js'
import { importPluginZip, listPluginCatalog } from './pluginStore.js'
import { getAppCacheSubdir, getPluginUploadDir } from '../utils/appPaths.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_PACKS_DIR = path.resolve(__dirname, '../../plugin-packs')
const LOCAL_CATALOG = path.resolve(PLUGIN_PACKS_DIR, 'catalog.json')
/** 在线插件包下载体积硬上限（与本地 /import 保持一致：40 MB） */
export const MAX_ONLINE_ZIP_BYTES = 40 * 1024 * 1024

const REPO = 'jia070310/lemon-music'
const BRANCH = 'main'
/** 官方默认商店目录（仓库 plugin-packs/catalog.json） */
export const DEFAULT_STORE_CATALOG_URL =
  `https://raw.githubusercontent.com/${REPO}/${BRANCH}/plugin-packs/catalog.json`
export const OFFICIAL_STORE_ID = 'official'
const CATALOG_GITHUB = `https://github.com/${REPO}/raw/${BRANCH}/plugin-packs/catalog.json`
/** 多商店配置；兼容旧单地址 key */
const STORE_LIST_SETTING_KEY = 'plugins.storeCatalogs'
const STORE_URL_LEGACY_KEY = 'plugins.storeCatalogUrl'

/** 进页默认不拉远端：内存/磁盘缓存有效期 1 天；点「刷新」仍 force 立即更新 */
const CACHE_TTL_MS = 24 * 60 * 60 * 1000
/** 多源并发拉取上限，防止添加满 20 个源时同时打爆网络/连接 */
const MAX_STORE_FETCH_CONCURRENCY = 4
const DISK_CACHE_VERSION = 2

/** @type {Map<string, { at: number, storeId: string, storeUrl: string, source: string, data: object }>} */
const storeCacheMap = new Map()
/** 全局与按源单调递增失效代次，防止旧代慢请求回填污染最新配置/缓存 */
let globalCacheGeneration = 0
/** @type {Map<string, number>} */
const storeCacheGeneration = new Map()

function getStoreCacheGeneration(storeId) {
  const sid = String(storeId || '').trim()
  return {
    global: globalCacheGeneration,
    store: sid ? (storeCacheGeneration.get(sid) || 0) : 0,
  }
}

function isCacheGenerationCurrent(storeId, genToken) {
  if (!genToken) return true
  const sid = String(storeId || '').trim()
  const curStoreGen = sid ? (storeCacheGeneration.get(sid) || 0) : 0
  return genToken.global === globalCacheGeneration && genToken.store === curStoreGen
}

function bumpCacheGeneration(storeId) {
  const sid = String(storeId || '').trim()
  if (!sid) {
    globalCacheGeneration += 1
    return
  }
  storeCacheGeneration.set(sid, (storeCacheGeneration.get(sid) || 0) + 1)
}

function catalogDiskCachePath() {
  try {
    return path.join(getAppCacheSubdir('plugin-store'), 'online-catalog-cache.json')
  } catch {
    return path.join(os.tmpdir(), 'lemon-online-catalog-cache.json')
  }
}

function readDiskCacheFileRaw() {
  try {
    const raw = JSON.parse(fs.readFileSync(catalogDiskCachePath(), 'utf8'))
    return raw && typeof raw === 'object' ? raw : null
  } catch {
    return null
  }
}

function readAllDiskCatalogBuckets() {
  const raw = readDiskCacheFileRaw()
  if (!raw) return {}
  if (Number(raw.version) === DISK_CACHE_VERSION && raw.buckets && typeof raw.buckets === 'object') {
    return raw.buckets
  }
  return {}
}

function writeAllDiskCatalogBuckets(buckets) {
  const file = catalogDiskCachePath()
  const dir = path.dirname(file)
  const keys = Object.keys(buckets || {})
  if (!keys.length) {
    try { fs.unlinkSync(file) } catch { /* ignore */ }
    return
  }
  const tmpFile = path.join(
    dir,
    `.online-catalog-cache.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  )
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(tmpFile, JSON.stringify({
      version: DISK_CACHE_VERSION,
      buckets,
    }), { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmpFile, file)
  } catch {
    try { fs.unlinkSync(tmpFile) } catch { /* ignore */ }
  }
}

function readDiskCatalogCache(storeId, storeUrl, { allowExpired = false } = {}) {
  const raw = readDiskCacheFileRaw()
  if (!raw) return null
  const wantId = String(storeId || '').trim()
  const wantUrl = String(storeUrl || '').trim()
  let entry = null
  if (Number(raw.version) === DISK_CACHE_VERSION && raw.buckets && typeof raw.buckets === 'object') {
    const bucket = wantId ? raw.buckets[wantId] : null
    if (bucket && typeof bucket === 'object' && String(bucket.storeUrl || '') === wantUrl) {
      entry = bucket
    }
  } else if (String(raw.storeUrl || '') === wantUrl) {
    // 兼容旧版单桶磁盘缓存格式
    entry = {
      at: raw.at,
      storeId: wantId,
      storeUrl: raw.storeUrl,
      source: raw.source,
      data: raw.data,
    }
  }
  if (!entry || !Array.isArray(entry?.data?.plugins)) return null
  const at = Number(entry.at) || 0
  if (!at) return null
  if (!allowExpired && Date.now() - at >= CACHE_TTL_MS) return null
  return {
    at,
    storeId: wantId || String(entry.storeId || ''),
    storeUrl: String(entry.storeUrl || ''),
    source: String(entry.source || ''),
    data: entry.data,
  }
}

function writeDiskCatalogCache(entry) {
  if (!entry?.data || !entry.storeUrl || !entry.storeId) return
  const buckets = { ...readAllDiskCatalogBuckets() }
  buckets[entry.storeId] = {
    at: Number(entry.at) || Date.now(),
    storeId: entry.storeId,
    storeUrl: entry.storeUrl,
    source: entry.source || '',
    data: entry.data,
  }
  writeAllDiskCatalogBuckets(buckets)
}

function rememberCatalogCache(entry, genToken = null) {
  if (!entry?.storeId || !entry?.storeUrl || !entry?.data) return false
  if (genToken && !isCacheGenerationCurrent(entry.storeId, genToken)) return false
  const normalized = {
    at: Number(entry.at) || Date.now(),
    storeId: String(entry.storeId),
    storeUrl: String(entry.storeUrl),
    source: String(entry.source || ''),
    data: entry.data,
  }
  storeCacheMap.set(normalized.storeId, normalized)
  writeDiskCatalogCache(normalized)
  return true
}

/**
 * 清理在线目录缓存：
 * - 不传参数：清空全部源的内存与磁盘缓存（兼容既有调用）
 * - 传 storeId 或 { storeId, storeUrl }：精准清理对应源的缓存桶
 * @param {string | { storeId?: string, storeUrl?: string }} [target]
 */
export function clearOnlineCatalogCache(target) {
  if (target == null || target === '') {
    bumpCacheGeneration()
    storeCacheMap.clear()
    try { fs.unlinkSync(catalogDiskCachePath()) } catch { /* ignore */ }
    return
  }
  const wantId = typeof target === 'string' ? target.trim() : String(target.storeId || '').trim()
  const wantUrl = typeof target === 'object' ? normalizeStoreCatalogUrl(target.storeUrl || '') : ''

  if (wantId) {
    bumpCacheGeneration(wantId)
    storeCacheMap.delete(wantId)
  }
  if (wantUrl) {
    for (const [k, v] of storeCacheMap.entries()) {
      if (v?.storeUrl === wantUrl) {
        bumpCacheGeneration(k)
        storeCacheMap.delete(k)
      }
    }
  }

  const buckets = { ...readAllDiskCatalogBuckets() }
  let changed = false
  if (wantId && Object.prototype.hasOwnProperty.call(buckets, wantId)) {
    delete buckets[wantId]
    changed = true
  }
  if (wantUrl) {
    for (const k of Object.keys(buckets)) {
      if (buckets[k]?.storeUrl === wantUrl) {
        bumpCacheGeneration(k)
        delete buckets[k]
        changed = true
      }
    }
  }
  if (changed) writeAllDiskCatalogBuckets(buckets)
}

/**
 * 规范化商店 catalog 地址：
 * - 解开 gh-proxy 套娃，避免把代理链当源站再套一层
 * - GitHub blob 页 → raw
 * - 其它 http(s) 原样（拉取时不加速）
 */
export function normalizeStoreCatalogUrl(input) {
  let u = String(input || '').trim()
  if (!u) return ''
  const proxied = u.match(
    /^https?:\/\/[^/]+\/(https?:\/\/(?:raw\.githubusercontent\.com|github\.com|objects\.githubusercontent\.com)\/.+)$/i,
  )
  if (proxied) u = proxied[1]
  u = u.replace(
    /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/i,
    'https://raw.githubusercontent.com/$1/$2/$3',
  )
  return u
}

function assertHttpUrl(url, label = '地址') {
  const u = normalizeStoreCatalogUrl(url)
  if (!u || !/^https?:\/\//i.test(u)) {
    throw Object.assign(new Error(`${label}须为 http(s) 链接`), { code: 'INVALID_STORE_URL' })
  }
  if (u.length > 2000) {
    throw Object.assign(new Error(`${label}过长`), { code: 'INVALID_STORE_URL' })
  }
  return u
}

/**
 * SSRF 防护：自定义商店/插件包地址必须为公网 http(s)。
 * GitHub 源站在部分网络会被 DNS 污染（如解析到 0.0.0.0），但目录/包下载会走加速镜像；
 * 对已知 GitHub 主机仅做字面量公网形态校验，真实请求仍由 safeNeedleGet 对每个候选 URL 做完整 SSRF。
 */
async function assertPublicStoreUrl(url, label = '地址') {
  const u = assertHttpUrl(url, label)
  if (isGithubOriginUrl(u)) {
    if (!isLikelyPublicHttpUrl(u)) {
      throw Object.assign(new Error(`${label}不可使用内网或非法主机地址`), {
        code: 'INVALID_STORE_URL',
      })
    }
    return u
  }
  try {
    await assertPublicHttpUrl(u)
  } catch (e) {
    if (e instanceof SafeHttpUrlError) {
      throw Object.assign(new Error(`${label}不可使用内网或非法主机地址（${e.message}）`), {
        code: 'INVALID_STORE_URL',
      })
    }
    throw e
  }
  return u
}

function newStoreId() {
  return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function officialStoreEntry() {
  return {
    id: OFFICIAL_STORE_ID,
    name: '官方商店',
    url: DEFAULT_STORE_CATALOG_URL,
    builtin: true,
    enabled: true,
    github: true,
  }
}

function withStoreFlags(entry) {
  if (!entry) return entry
  const url = normalizeStoreCatalogUrl(entry.url)
  const builtin = Boolean(entry.builtin) || entry.id === OFFICIAL_STORE_ID
  return {
    ...entry,
    url,
    builtin,
    enabled: builtin ? true : entry.enabled !== false,
    github: isGithubOriginUrl(url),
  }
}

function writeSetting(key, value) {
  getDB().prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, value)
}

function deleteSetting(key) {
  getDB().prepare('DELETE FROM settings WHERE key = ?').run(key)
}

function readSetting(key) {
  try {
    return getDB().prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value || ''
  } catch {
    return ''
  }
}

function sanitizeCustomStore(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.id || '').trim()
  if (!id || id === OFFICIAL_STORE_ID) return null
  const url = normalizeStoreCatalogUrl(raw.url)
  if (!url || !/^https?:\/\//i.test(url)) return null
  const name = String(raw.name || '').trim().slice(0, 64) || '第三方商店'
  const enabled = raw.enabled === false ? false : true
  return withStoreFlags({ id, name, url, builtin: false, enabled })
}

function writeStoreStateRecord({ activeId, customs }) {
  const payload = {
    activeId: activeId || OFFICIAL_STORE_ID,
    stores: (customs || []).map((s) => ({
      id: s.id,
      name: s.name,
      url: s.url,
      enabled: s.enabled !== false,
    })),
  }
  writeSetting(STORE_LIST_SETTING_KEY, JSON.stringify(payload))
}

function buildStoreState({ activeId = OFFICIAL_STORE_ID, customs = [] } = {}) {
  const official = officialStoreEntry()
  const list = Array.isArray(customs) ? customs.map(withStoreFlags) : []
  const stores = [withStoreFlags(official), ...list]
  const active = stores.find((s) => s.id === activeId) || stores[0]
  return { activeId: active.id, stores, customs: list }
}

function parseStoreStateFromRaw(rawList) {
  let activeId = OFFICIAL_STORE_ID
  let customs = []
  try {
    const parsed = JSON.parse(rawList)
    const list = Array.isArray(parsed?.stores) ? parsed.stores : []
    customs = list.map(sanitizeCustomStore).filter(Boolean)
    const want = String(parsed?.activeId || '').trim()
    if (want === OFFICIAL_STORE_ID || customs.some((s) => s.id === want)) activeId = want
  } catch {
    /* ignore */
  }
  return buildStoreState({ activeId, customs })
}

/**
 * 必须在 SQLite IMMEDIATE 写事务内调用：
 * 重读新旧双键（plugins.storeCatalogs / plugins.storeCatalogUrl），仅在目标键仍缺失时原子迁移写入并清理旧键，
 * 避免多进程共享 SQLite 时发生旧快照覆盖窗口。
 */
function readStoreStateInTx() {
  const rawList = readSetting(STORE_LIST_SETTING_KEY)
  if (rawList) {
    return parseStoreStateFromRaw(rawList)
  }
  const legacy = normalizeStoreCatalogUrl(readSetting(STORE_URL_LEGACY_KEY))
  if (legacy && legacy !== DEFAULT_STORE_CATALOG_URL) {
    const migrated = withStoreFlags({
      id: newStoreId(),
      name: '第三方商店',
      url: legacy,
      builtin: false,
      enabled: true,
    })
    const customs = [migrated]
    const activeId = migrated.id
    writeStoreStateRecord({ activeId, customs })
    deleteSetting(STORE_URL_LEGACY_KEY)
    return buildStoreState({ activeId, customs })
  }
  return buildStoreState()
}

function runStoreMutation(mutator) {
  const db = getDB()
  const tx = db.transaction(() => {
    const state = readStoreStateInTx()
    const result = mutator(state)
    if (result && result.write) {
      writeStoreStateRecord({
        activeId: result.activeId,
        customs: result.customs,
      })
    }
    return result
  })
  const outcome = typeof tx.immediate === 'function' ? tx.immediate() : tx()
  if (outcome?.clearCache) {
    clearOnlineCatalogCache()
  } else if (Array.isArray(outcome?.invalidateTargets) && outcome.invalidateTargets.length) {
    for (const t of outcome.invalidateTargets) {
      if (t) clearOnlineCatalogCache(t)
    }
  }
  return outcome
}

function readStoreState() {
  const rawList = readSetting(STORE_LIST_SETTING_KEY)
  if (rawList) {
    return parseStoreStateFromRaw(rawList)
  }
  // 兼容旧版单地址配置（迁移默认 enabled: true）：
  // 仅当检测到待迁移旧键时才开启 IMMEDIATE 事务，并在事务内重读新旧双键后再原子写入。
  const legacyHint = normalizeStoreCatalogUrl(readSetting(STORE_URL_LEGACY_KEY))
  if (legacyHint && legacyHint !== DEFAULT_STORE_CATALOG_URL) {
    try {
      const db = getDB()
      const migrateTx = db.transaction(() => readStoreStateInTx())
      return typeof migrateTx.immediate === 'function' ? migrateTx.immediate() : migrateTx()
    } catch {
      /* db 未就绪时仅内存迁移 */
      const migrated = withStoreFlags({
        id: newStoreId(),
        name: '第三方商店',
        url: legacyHint,
        builtin: false,
        enabled: true,
      })
      return buildStoreState({ activeId: migrated.id, customs: [migrated] })
    }
  }
  return buildStoreState()
}

/** 商店列表 + 向后兼容字段（官方始终存在、始终启用且不可改删） */
export function getPluginStoreCatalogInfo() {
  const { activeId, stores } = readStoreState()
  const active = stores.find((s) => s.id === activeId) || stores[0]
  const custom = active.id !== OFFICIAL_STORE_ID
  const enabledCount = stores.filter((s) => s.enabled !== false).length
  return {
    activeId: active.id,
    url: active.url,
    name: active.name,
    custom,
    defaultUrl: DEFAULT_STORE_CATALOG_URL,
    enabledCount,
    stores,
  }
}

/**
 * 校验商店 catalog.json 是否规范：根对象含 plugins 数组即可（允许空）。
 * @param {any} raw
 * @param {string} [source]
 */
export function validateStoreCatalogSchema(raw, source = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(new Error('目录须为 JSON 对象（与官方 catalog.json 同结构）'), {
      code: 'STORE_CATALOG_INVALID',
    })
  }
  if (!Array.isArray(raw.plugins)) {
    throw Object.assign(new Error('缺少 plugins 数组'), {
      code: 'STORE_CATALOG_INVALID',
    })
  }

  const data = normalizeCatalog(raw)
  data.source = source
  return {
    data,
    validCount: data.plugins.length,
    totalCount: raw.plugins.length,
    issues: [],
    updatedAt: String(raw.updatedAt || '').trim(),
  }
}

/** 拉取并校验商店目录（GitHub 走加速，其它直连） */
export async function fetchAndValidateStoreCatalog(storeUrl, opts = {}) {
  const assertUrlFn = typeof opts.assertUrlFn === 'function' ? opts.assertUrlFn : assertPublicStoreUrl
  const fetchJsonFn = typeof opts.fetchJsonFn === 'function' ? opts.fetchJsonFn : fetchJson
  const primary = await assertUrlFn(storeUrl, '商店地址')
  const urls = catalogCandidateUrls(primary).slice(0, 5)
  const errors = []
  for (let i = 0; i < urls.length; i += 1) {
    const url = urls[i]
    try {
      const raw = await fetchJsonFn(url, 12000)
      return validateStoreCatalogSchema(raw, url)
    } catch (e) {
      if (e?.code === 'STORE_CATALOG_INVALID') throw e
      errors.push(`候选地址 #${i + 1}: ${classifyControlledErrorReason(e, '网络请求失败')}`)
    }
  }
  throw Object.assign(
    new Error('无法拉取商店目录（网络失败、地址无效或非 JSON）'),
    { code: 'STORE_FETCH_FAILED', details: sanitizeErrorDetails(errors, 4) || [] },
  )
}

/** @param {{ name?: string, url: string }} payload */
export async function addPluginStoreCatalog(payload = {}, opts = {}) {
  const assertUrlFn = typeof opts.assertUrlFn === 'function' ? opts.assertUrlFn : assertPublicStoreUrl
  const url = await assertUrlFn(payload.url, '商店地址')
  if (url === DEFAULT_STORE_CATALOG_URL) {
    throw Object.assign(new Error('该地址已是官方商店'), { code: 'STORE_DUPLICATE' })
  }
  // 快速前置预检，避免明显重复或超上限时发起无效远端校验
  const preState = readStoreState()
  if (preState.customs.some((s) => s.url === url)) {
    throw Object.assign(new Error('该商店地址已存在'), { code: 'STORE_DUPLICATE' })
  }
  if (preState.customs.length >= 20) {
    throw Object.assign(new Error('最多添加 20 个第三方商店'), { code: 'STORE_LIMIT' })
  }

  const checked = await fetchAndValidateStoreCatalog(url, opts)
  const wantName = String(payload.name || '').trim().slice(0, 64) || '第三方商店'

  // 远端校验完成后在 SQLite 事务内重新读取最新状态并二次复核全部不变量，避免并发丢失更新
  const { entry } = runStoreMutation(({ activeId, customs }) => {
    if (customs.some((s) => s.url === url)) {
      throw Object.assign(new Error('该商店地址已存在'), { code: 'STORE_DUPLICATE' })
    }
    if (customs.length >= 20) {
      throw Object.assign(new Error('最多添加 20 个第三方商店'), { code: 'STORE_LIMIT' })
    }
    const created = withStoreFlags({
      id: newStoreId(),
      name: wantName,
      url,
      builtin: false,
      enabled: true,
    })
    return {
      write: true,
      activeId,
      customs: [...customs, created],
      invalidateTargets: [created.id],
      entry: created,
    }
  })

  // 预热刚校验成功的分桶缓存，添加后立即可见且不干扰其它源缓存
  rememberCatalogCache({
    at: Date.now(),
    storeId: entry.id,
    storeUrl: entry.url,
    source: checked.data.source || entry.url,
    data: checked.data,
  })
  const info = getPluginStoreCatalogInfo()
  return {
    ...info,
    addedStoreId: entry.id,
    validation: {
      ok: true,
      validCount: checked.validCount,
      totalCount: checked.totalCount,
      issues: checked.issues,
      updatedAt: checked.updatedAt,
    },
  }
}

/** @param {string} id @param {{ name?: string, url?: string, enabled?: boolean }} patch */
export async function updatePluginStoreCatalog(id, patch = {}, opts = {}) {
  const storeId = String(id || '').trim()
  if (!storeId || storeId === OFFICIAL_STORE_ID) {
    throw Object.assign(new Error('官方商店不可修改'), { code: 'STORE_READONLY' })
  }
  const hasNamePatch = patch.name != null
  const hasEnabledPatch = patch.enabled !== undefined && patch.enabled !== null
  const hasUrlPatch = patch.url != null
  if (hasEnabledPatch && typeof patch.enabled !== 'boolean') {
    throw Object.assign(new Error('enabled 必须为布尔值'), { code: 'INVALID_STORE_ENABLED' })
  }

  const assertUrlFn = typeof opts.assertUrlFn === 'function' ? opts.assertUrlFn : assertPublicStoreUrl
  const preState = readStoreState()
  const preIdx = preState.customs.findIndex((s) => s.id === storeId)
  if (preIdx < 0) {
    throw Object.assign(new Error('商店不存在'), { code: 'STORE_NOT_FOUND' })
  }
  const preCur = preState.customs[preIdx]

  let validatedUrl = null
  let validation = null
  let checkedData = null
  if (hasUrlPatch) {
    validatedUrl = await assertUrlFn(patch.url, '商店地址')
    if (validatedUrl === DEFAULT_STORE_CATALOG_URL) {
      throw Object.assign(new Error('不能改成官方商店地址'), { code: 'STORE_DUPLICATE' })
    }
    if (preState.customs.some((s, i) => i !== preIdx && s.url === validatedUrl)) {
      throw Object.assign(new Error('该商店地址已存在'), { code: 'STORE_DUPLICATE' })
    }
    if (validatedUrl !== preCur.url) {
      const checked = await fetchAndValidateStoreCatalog(validatedUrl, opts)
      checkedData = checked.data
      validation = {
        ok: true,
        validCount: checked.validCount,
        totalCount: checked.totalCount,
        issues: checked.issues,
        updatedAt: checked.updatedAt,
      }
    }
  }

  // 在 SQLite 事务内重新读取最新状态并二次复核：目标仍存在、URL 唯一、不覆盖并发修改
  let committed = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = runStoreMutation(({ activeId, customs }) => {
      const idx = customs.findIndex((s) => s.id === storeId)
      if (idx < 0) {
        throw Object.assign(new Error('商店不存在'), { code: 'STORE_NOT_FOUND' })
      }
      const cur = customs[idx]
      const nextUrl = validatedUrl != null ? validatedUrl : cur.url
      if (validatedUrl != null && customs.some((s, i) => i !== idx && s.url === validatedUrl)) {
        throw Object.assign(new Error('该商店地址已存在'), { code: 'STORE_DUPLICATE' })
      }
      // 若并发期间原 URL 已被他人修改导致此处需要真正切 URL 但尚未拉取校验，跳出事务补做一次校验
      if (validatedUrl != null && validatedUrl !== cur.url && !checkedData) {
        return { write: false, needValidateUrl: validatedUrl }
      }
      const nextName = hasNamePatch
        ? (String(patch.name || '').trim().slice(0, 64) || cur.name)
        : cur.name
      const nextEnabled = hasEnabledPatch ? patch.enabled : (cur.enabled !== false)
      const invalidateTargets = []
      if (nextEnabled !== (cur.enabled !== false) || nextUrl !== cur.url) {
        invalidateTargets.push({ storeId, storeUrl: cur.url })
      }
      const next = customs.slice()
      next[idx] = withStoreFlags({ ...cur, name: nextName, url: nextUrl, enabled: nextEnabled })
      return {
        write: true,
        activeId,
        customs: next,
        invalidateTargets,
        updatedEntry: next[idx],
      }
    })
    if (res?.needValidateUrl) {
      const checked = await fetchAndValidateStoreCatalog(res.needValidateUrl, opts)
      checkedData = checked.data
      validation = {
        ok: true,
        validCount: checked.validCount,
        totalCount: checked.totalCount,
        issues: checked.issues,
        updatedAt: checked.updatedAt,
      }
      continue
    }
    committed = res
    break
  }

  if (checkedData && committed?.updatedEntry?.enabled) {
    rememberCatalogCache({
      at: Date.now(),
      storeId,
      storeUrl: committed.updatedEntry.url,
      source: checkedData.source || committed.updatedEntry.url,
      data: checkedData,
    })
  }
  const info = getPluginStoreCatalogInfo()
  return validation ? { ...info, validation } : info
}

/** @param {string} id */
export function removePluginStoreCatalog(id) {
  const storeId = String(id || '').trim()
  if (!storeId || storeId === OFFICIAL_STORE_ID) {
    throw Object.assign(new Error('官方商店不可删除'), { code: 'STORE_READONLY' })
  }
  runStoreMutation(({ activeId, customs }) => {
    const target = customs.find((s) => s.id === storeId)
    if (!target) {
      throw Object.assign(new Error('商店不存在'), { code: 'STORE_NOT_FOUND' })
    }
    const next = customs.filter((s) => s.id !== storeId)
    const nextActive = activeId === storeId ? OFFICIAL_STORE_ID : activeId
    return {
      write: true,
      activeId: nextActive,
      customs: next,
      invalidateTargets: [{ storeId, storeUrl: target.url }],
    }
  })
  return getPluginStoreCatalogInfo()
}

/** @param {string} id */
export function setActivePluginStoreCatalog(id) {
  const storeId = String(id || '').trim() || OFFICIAL_STORE_ID
  runStoreMutation(({ customs }) => {
    if (storeId !== OFFICIAL_STORE_ID && !customs.some((s) => s.id === storeId)) {
      throw Object.assign(new Error('商店不存在'), { code: 'STORE_NOT_FOUND' })
    }
    return {
      write: true,
      activeId: storeId,
      customs,
    }
  })
  return getPluginStoreCatalogInfo()
}

function withCacheBust(url) {
  const u = String(url || '').trim()
  if (!u) return ''
  const bust = `lm_cb=${Date.now()}`
  return `${u}${u.includes('?') ? '&' : '?'}${bust}`
}

export function catalogCandidateUrls(storeUrl = DEFAULT_STORE_CATALOG_URL) {
  const primary = normalizeStoreCatalogUrl(storeUrl) || DEFAULT_STORE_CATALOG_URL
  // 非 GitHub：只直连（第三方自建 CDN / 对象存储）
  if (!isGithubOriginUrl(primary)) {
    return [withCacheBust(primary)].filter(Boolean)
  }

  let githubRaw = primary
  let githubPage = ''
  const rawM = primary.match(/^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/(.+)$/i)
  if (rawM) {
    githubPage = `https://github.com/${rawM[1]}/${rawM[2]}/raw/${rawM[3]}`
  } else {
    const ghM = primary.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/raw\/(.+)$/i)
    if (ghM) {
      githubRaw = `https://raw.githubusercontent.com/${ghM[1]}/${ghM[2]}/${ghM[3]}`
      githubPage = primary
    }
  }

  // 仅官方默认商店才允许附带官方仓库兜底地址，严禁第三方 GitHub 商店静默回退到官方目录
  const officialFallback = primary === DEFAULT_STORE_CATALOG_URL ? CATALOG_GITHUB : ''
  const jsdelivr = rawToJsdelivrUrls(githubRaw)
  const proxies = buildGithubAccelerateUrls(githubRaw).slice(0, 6)
  return [...new Set([
    ...proxies,
    githubRaw,
    githubPage || officialFallback,
    ...jsdelivr,
  ].filter(Boolean))].map(withCacheBust)
}

function formatSafeStoreId(storeId) {
  const s = String(storeId || '').trim()
  return /^[A-Za-z0-9._-]{1,64}$/.test(s) ? s : 'unknown'
}

function stripLocalFilePaths(text) {
  return String(text || '')
    // 清洗 file:// URL（涵盖 file:///xxx/yyy、file:///C:/xxx 等）
    .replace(/file:\/\/[^\s'"`),;\]}\uff09]+/gi, '<path>')
    // 清洗 Windows UNC 路径（\\server\share\path）
    .replace(/(^|[\s'"`(=,;[{\uff08\uff1a:])\\\\[^\s\\'"`),;\]}\uff09]+\\[^\s'"`),;\]}\uff09]+/g, '$1<path>')
    // 清洗 Windows 盘符路径（支持反斜杠与正斜杠，如 C:\Users\... 或 D:/secret/...）
    .replace(/(^|[\s'"`(=,;[{\uff08\uff1a:])[A-Za-z]:[\\/][^\s'"`),;\]}\uff09]+/g, '$1<path>')
    // 清洗通用 Unix 绝对路径（任意两级及以上 /seg1/seg2...，不限于固定前缀）
    .replace(/(^|[\s'"`(=,;[{\uff08\uff1a:])\/(?!\/)[^\s/'"`),;\]}\uff09]+(?:\/[^\s'"`),;\]}\uff09]+)+/g, '$1<path>')
    // 清洗单级根文件绝对路径（如 /secret.env）
    .replace(/(^|[\s'"`(=,;[{\uff08\uff1a:])\/(?!\/)[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,10}(?=[\s'"`),;\]}\uff09:]|$)/g, '$1<path>')
    // 清洗无扩展名单级 Unix 绝对路径（如 /etc、/root、/tmp、/var、/vol1 等，独立出现在边界符后）
    .replace(/(^|[\s'"`(=,;[{\uff08\uff1a:])\/(?!\/)[A-Za-z][A-Za-z0-9._-]{1,32}(?=[\s'"`),;\]}\uff09:]|$)/g, '$1<path>')
}

export function sanitizeStoreErrorMessage(err) {
  const raw = String(err?.message || err || '').trim()
  if (!raw) return '拉取失败'
  // 只保留首行，剥离多行堆栈
  const firstLine = raw.split(/\r?\n/)[0].trim()
  // 所有 URL（含路径式签名、凭据或畸形不可解析 URL）统一脱敏为 <url>/<path>，绝不回显路径或原串截断
  const withoutUrls = firstLine
    .replace(/file:\/\/[^\s'"`),;\]}\uff09]+/gi, '<path>')
    .replace(/https?:\/\/[^\s'"`),;\]}\uff09]+/gi, '<url>')
  const cleaned = stripLocalFilePaths(
    withoutUrls
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
      .replace(
        /(["']?)\b(token|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd|pwd|auth(?:orization)?|sig(?:nature)?|cookie|session(?:_?id)?|credential|key|jwt)\1\s*([=:])\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[^\s&'",;)\]\}]+)/gi,
        '$1$2$1$3***',
      ),
  ).trim()
  if (/ETIMEDOUT|ESOCKETTIMEDOUT|timeout|timed out/i.test(cleaned)) return '连接超时'
  if (/ECONNREFUSED/i.test(cleaned)) return '连接被拒绝'
  if (/ENOTFOUND|EAI_AGAIN/i.test(cleaned)) return '域名解析失败'
  if (/ECONNRESET|socket hang up/i.test(cleaned)) return '连接中断'
  const httpMatch = cleaned.match(/\bHTTP\s+([1-5]\d{2})\b/i)
  if (httpMatch) return `HTTP ${httpMatch[1]}`
  return cleaned.slice(0, 120) || '拉取失败'
}

export const DEFAULT_PLUGIN_STORE_ERROR_CODE = 'PLUGIN_STORE_ERROR'

export const ALLOWED_PLUGIN_STORE_ERROR_CODES = Object.freeze(new Set([
  'STORE_NOT_FOUND',
  'STORE_DUPLICATE',
  'STORE_URL_EXISTS',
  'STORE_READONLY',
  'STORE_LIMIT',
  'STORE_LIMIT_REACHED',
  'INVALID_STORE_URL',
  'INVALID_STORE_ENABLED',
  'STORE_CATALOG_INVALID',
  'STORE_FETCH_FAILED',
  'STORE_LIST_FAILED',
  'CATALOG_FETCH_FAILED',
  'ONLINE_CATALOG_UNAVAILABLE',
  'PLUGIN_NOT_IN_CATALOG',
  'PLUGIN_ID_MISMATCH',
  'MISSING_ZIP_URL',
  'INVALID_ZIP_URL',
  'ZIP_TOO_LARGE',
  'ZIP_DOWNLOAD_FAILED',
  'INSTALL_ONLINE_FAILED',
  'ONLINE_INSTALL_FAILED',
  'UNZIP_FAILED',
  'PLUGIN_SYMLINK_FORBIDDEN',
  'UPLOAD_MISSING',
  'MANIFEST_MISSING',
  'INVALID_MANIFEST',
  'INVALID_PLUGIN_MANIFEST',
  'INVALID_PLUGIN_ID',
  'PLUGIN_API_VERSION_UNSUPPORTED',
  'HOST_API_MISSING',
  'PLUGIN_DEP_MISSING',
  'ENABLE_AFTER_IMPORT_FAILED',
  'PLUGIN_NOT_FOUND',
  DEFAULT_PLUGIN_STORE_ERROR_CODE,
]))

/**
 * 将异常错误码与兜底错误码严格收敛至白名单枚举集合：
 * code 与 fallback 均须命中 ALLOWED_PLUGIN_STORE_ERROR_CODES，否则强制落到 PLUGIN_STORE_ERROR。
 */
export function normalizeControlledErrorCode(code, fallback = DEFAULT_PLUGIN_STORE_ERROR_CODE) {
  const c = String(code || '').trim()
  if (c && ALLOWED_PLUGIN_STORE_ERROR_CODES.has(c)) return c
  const fb = String(fallback || '').trim()
  if (fb && ALLOWED_PLUGIN_STORE_ERROR_CODES.has(fb)) return fb
  return DEFAULT_PLUGIN_STORE_ERROR_CODE
}

const CONTROLLED_PLUGIN_STORE_ERRORS = {
  STORE_NOT_FOUND: '商店不存在',
  STORE_URL_EXISTS: '该商店地址已存在',
  STORE_LIMIT: '最多添加 20 个第三方商店',
  STORE_LIMIT_REACHED: '最多添加 20 个第三方商店',
  INVALID_STORE_ENABLED: '商店启用状态参数无效',
  STORE_CATALOG_INVALID: '商店目录格式无效（须为含 plugins 数组的 JSON 对象）',
  STORE_FETCH_FAILED: '无法拉取商店目录（网络失败、地址无效或非 JSON）',
  STORE_LIST_FAILED: '读取商店列表失败',
  CATALOG_FETCH_FAILED: '无法获取在线插件目录，请检查网络或商店源配置',
  ONLINE_CATALOG_UNAVAILABLE: '无法获取在线插件目录，请检查网络或商店源配置',
  PLUGIN_NOT_IN_CATALOG: '在线目录中未找到对应插件',
  PLUGIN_ID_MISMATCH: '下载的插件包标识与所选插件不一致，已拒绝安装',
  MISSING_ZIP_URL: '请提供插件 id 或 zipUrl',
  INVALID_ZIP_URL: '仅支持 http(s) 插件包链接',
  ZIP_TOO_LARGE: '安装包体积超限',
  ZIP_DOWNLOAD_FAILED: '下载插件包失败，请检查网络或稍后重试',
  INSTALL_ONLINE_FAILED: '在线安装失败',
  ONLINE_INSTALL_FAILED: '在线安装失败',
  UNZIP_FAILED: '插件包解压失败，请确认压缩包完整有效',
  PLUGIN_SYMLINK_FORBIDDEN: '插件包包含非法符号链接，已拒绝安装',
  UPLOAD_MISSING: '插件包文件不存在或已失效',
  MANIFEST_MISSING: '插件包缺少有效的 lemon-plugin.json 清单',
  INVALID_MANIFEST: '插件包清单格式无效',
  INVALID_PLUGIN_MANIFEST: '插件包清单格式无效',
  INVALID_PLUGIN_ID: '插件标识格式无效',
  PLUGIN_API_VERSION_UNSUPPORTED: '插件要求的宿主接口版本不兼容',
  HOST_API_MISSING: '当前宿主版本缺少该插件所需接口',
  PLUGIN_DEP_MISSING: '插件缺少运行所需依赖',
  ENABLE_AFTER_IMPORT_FAILED: '插件已导入但启用失败，请检查插件兼容性',
  PLUGIN_NOT_FOUND: '插件不存在',
  PLUGIN_STORE_ERROR: '插件商店操作失败',
}

/**
 * 纯受控允许列表错误原因分类器（用于客户端 details、单源 error 与服务端日志摘要）：
 * 仅输出固定枚举文案或合法三位 HTTP 状态码，严禁将任意未分类的原始 err.message 拼入响应或日志。
 */
function classifyControlledErrorReason(err, fallback = '网络请求失败') {
  const code = String(err?.code || '').trim()
  if (code === 'STORE_DUPLICATE') {
    const rawMsg = String(err?.message || '')
    if (rawMsg.includes('不能改成官方商店')) return '不能改成官方商店地址'
    if (rawMsg.includes('已是官方商店')) return '该地址已是官方商店'
    return '该商店地址已存在'
  }
  if (code === 'STORE_READONLY') {
    return String(err?.message || '').includes('删除') ? '官方商店不可删除' : '官方商店不可修改'
  }
  if (code === 'INVALID_STORE_URL') {
    const rawMsg = String(err?.message || '')
    if (rawMsg.includes('过长')) return '商店地址过长'
    if (rawMsg.includes('http(s)')) return '地址须为 http(s) 链接'
    return '地址不合法'
  }
  if (code && Object.prototype.hasOwnProperty.call(CONTROLLED_PLUGIN_STORE_ERRORS, code)) {
    return CONTROLLED_PLUGIN_STORE_ERRORS[code]
  }
  if (err instanceof SafeHttpUrlError) {
    return '地址不合法'
  }

  const rawFirstLine = String(err?.message || err || '').split(/\r?\n/)[0].trim()
  if (!rawFirstLine) return fallback
  const httpMatch = rawFirstLine.match(/\bHTTP\s+([1-5]\d{2})\b/i)
  if (httpMatch) return `HTTP ${httpMatch[1]}`
  if (/ETIMEDOUT|ESOCKETTIMEDOUT|timeout|timed out|请求超时|连接超时/i.test(rawFirstLine)) return '连接超时'
  if (/ECONNREFUSED|连接被拒绝/i.test(rawFirstLine)) return '连接被拒绝'
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo|域名解析失败|DNS/i.test(rawFirstLine)) return '域名解析失败'
  if (/ECONNRESET|socket hang up|EPIPE|ECONNABORTED|连接中断/i.test(rawFirstLine)) return '连接中断'
  if (/CERT_|UNABLE_TO_VERIFY|SSL|TLS|证书/i.test(rawFirstLine)) return 'TLS 连接失败'
  if (/内网|非法主机|重定向|禁止访问|地址不合法|地址无效/i.test(rawFirstLine)) return '地址不合法'
  if (/体积超过上限|安装包体积超限/i.test(rawFirstLine)) return '安装包体积超限'
  if (/不是\s*zip|下载文件过小|未收到有效响应体|安装包内容无效/i.test(rawFirstLine)) return '安装包内容无效'
  if (/无效目录|空目录|空响应|无法解析目录\s*JSON|Unexpected token|JSON|plugins 数组|上游返回格式无效/i.test(rawFirstLine)) return '上游返回格式无效'
  if (/ENOENT|EACCES|EPERM|ENOSPC|EISDIR|本地文件访问失败/i.test(rawFirstLine)) return '本地文件访问失败'
  if (/商店不存在/i.test(rawFirstLine)) return '商店不存在'
  if (/在线目录中未找到|缺少安装包地址/i.test(rawFirstLine)) return '在线目录中未找到对应插件'
  return fallback
}

/**
 * 详情清洗器：
 * 彻底不回显任何 URL（包括路径/域名或解析失败原串截断），仅输出固定受控标签（候选包 #N / 候选地址 #N / 候选 #N / 源 <safeStoreId> / 本地目录）
 * 与受控允许列表错误原因，杜绝路径式签名或任意原始字符串泄露。
 */
export function sanitizeErrorDetails(details, limit = 6) {
  if (!Array.isArray(details) || !details.length) return undefined
  const out = []
  for (const item of details) {
    if (out.length >= limit) break
    const raw = String(item || '').trim()
    if (!raw) continue
    const firstLine = raw.split(/\r?\n/)[0].trim()

    const storeCandMatch = firstLine.match(/^源\s+([A-Za-z0-9._-]{1,64})\s+(候选地址|候选包)\s*#(\d{1,3}):\s*(.+)$/)
    if (storeCandMatch) {
      out.push(`源 ${storeCandMatch[1]} ${storeCandMatch[2]} #${storeCandMatch[3]}: ${classifyControlledErrorReason(storeCandMatch[4], '网络请求失败')}`)
      continue
    }
    const storeOnlyMatch = firstLine.match(/^源\s+([A-Za-z0-9._-]{1,64}):\s*(.+)$/)
    if (storeOnlyMatch) {
      out.push(`源 ${storeOnlyMatch[1]}: ${classifyControlledErrorReason(storeOnlyMatch[2], '网络请求失败')}`)
      continue
    }
    const candMatch = firstLine.match(/^(候选包|候选地址|候选)\s*#(\d{1,3}):\s*(.+)$/)
    if (candMatch) {
      out.push(`${candMatch[1]} #${candMatch[2]}: ${classifyControlledErrorReason(candMatch[3], '网络请求失败')}`)
      continue
    }
    if (/^(?:local|本地目录):\s*/i.test(firstLine)) {
      out.push(`本地目录: ${classifyControlledErrorReason(firstLine.replace(/^(?:local|本地目录):\s*/i, ''), '本地文件访问失败')}`)
      continue
    }
    // 任意带协议前缀的 "<url>: <reason>"（含路径式签名或不可解析 URL）：彻底剥离 URL，改用固定候选序号
    const urlReasonMatch = firstLine.match(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+:\s+(.+)$/)
    if (urlReasonMatch) {
      out.push(`候选 #${out.length + 1}: ${classifyControlledErrorReason(urlReasonMatch[1], '网络请求失败')}`)
      continue
    }
    // 其它任意文本（含不可解析的裸 URL、原始堆栈或未分类错误）：仅返回受控允许列表原因，绝不截断回显原串
    out.push(classifyControlledErrorReason(firstLine, '网络请求失败'))
  }
  return out.length ? out : undefined
}

export function sanitizeStoreErrors(storeErrors) {
  if (!Array.isArray(storeErrors) || !storeErrors.length) return undefined
  const out = []
  for (const item of storeErrors) {
    if (!item || typeof item !== 'object') continue
    out.push({
      storeId: formatSafeStoreId(item.storeId),
      storeName: String(item.storeName || '').trim().slice(0, 64),
      error: classifyControlledErrorReason(item.error, '网络请求失败'),
    })
  }
  return out.length ? out : undefined
}

/**
 * 将商店管理 / 目录拉取 / 在线安装异常统一映射为受控安全中文文案：
 * 严禁透传原始异常堆栈、本机路径、URL 凭据/查询串或任意底层英文错误原文。
 */
export function formatPluginStoreError(err, fallback = '操作失败') {
  const code = String(err?.code || '').trim()
  const rawMsg = String(err?.message || '')

  if (code === 'STORE_DUPLICATE') {
    if (rawMsg.includes('不能改成官方商店')) return '不能改成官方商店地址'
    if (rawMsg.includes('已是官方商店')) return '该地址已是官方商店'
    return '该商店地址已存在'
  }
  if (code === 'STORE_READONLY') {
    return rawMsg.includes('删除') ? '官方商店不可删除' : '官方商店不可修改'
  }
  if (code === 'INVALID_STORE_URL') {
    if (rawMsg.includes('过长')) return '商店地址过长'
    if (rawMsg.includes('http(s)')) return '地址须为 http(s) 链接'
    return '地址无效或不允许使用内网地址'
  }
  if (code && Object.prototype.hasOwnProperty.call(CONTROLLED_PLUGIN_STORE_ERRORS, code)) {
    return CONTROLLED_PLUGIN_STORE_ERRORS[code]
  }
  const safeReason = classifyControlledErrorReason(err, '')
  if (/^(?:连接超时|连接被拒绝|域名解析失败|连接中断|TLS 连接失败|HTTP [1-5]\d{2})$/.test(safeReason)) {
    return `${fallback}（${safeReason}）`
  }
  return fallback
}

/**
 * 供服务端错误日志使用的受控单行摘要：
 * 仅输出严格白名单错误码与允许列表枚举原因，绝不输出堆栈、原始异常对象、任意 err.code 或未分类 err.message。
 */
export function formatPluginStoreLogSummary(err, defaultCode = DEFAULT_PLUGIN_STORE_ERROR_CODE) {
  const safeCode = normalizeControlledErrorCode(err?.code, defaultCode)
  const safeReason = classifyControlledErrorReason(err, '网络请求失败')
  return `[code=${safeCode}] ${safeReason}`
}

function parseSemver(raw) {
  const s = String(raw || '').trim().replace(/^[vV]/, '').split('+')[0]
  if (!s) return null
  const m = s.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/)
  if (!m) return null
  return {
    major: BigInt(m[1] || '0'),
    minor: BigInt(m[2] || '0'),
    patch: BigInt(m[3] || '0'),
    pre: m[4] ? m[4].split('.') : [],
  }
}

/**
 * 比较两个版本号（优先按 semver 语义比较；无法解析时退化为字符串对比）。
 * 数字段均采用 BigInt 精确比较，确保超大整数不失真且保持严格偏序对称性。
 * @returns {number} >0 表示 a > b，0 表示相等，<0 表示 a < b
 */
export function compareSemver(a, b) {
  const sa = String(a || '').trim()
  const sb = String(b || '').trim()
  if (sa === sb) return 0
  if (!sa) return -1
  if (!sb) return 1
  const pa = parseSemver(sa)
  const pb = parseSemver(sb)
  if (pa && pb) {
    if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1
    if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1
    if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1
    if (!pa.pre.length && !pb.pre.length) return 0
    if (!pa.pre.length) return 1
    if (!pb.pre.length) return -1
    const len = Math.max(pa.pre.length, pb.pre.length)
    for (let i = 0; i < len; i += 1) {
      const ia = pa.pre[i]
      const ib = pb.pre[i]
      if (ia === undefined) return -1
      if (ib === undefined) return 1
      if (ia === ib) continue
      const na = /^\d+$/.test(ia)
      const nb = /^\d+$/.test(ib)
      if (na && nb) {
        const ba = BigInt(ia)
        const bb = BigInt(ib)
        if (ba !== bb) return ba > bb ? 1 : -1
        continue
      }
      if (na !== nb) return na ? -1 : 1
      return ia > ib ? 1 : -1
    }
    return 0
  }
  if (pa && !pb) return 1
  if (!pa && pb) return -1
  const cmp = sa.localeCompare(sb, undefined, { numeric: true, sensitivity: 'base' })
  return cmp > 0 ? 1 : cmp < 0 ? -1 : 0
}

function isRemoteVersionNewer(remoteVer, localVer) {
  const r = String(remoteVer || '').trim()
  const l = String(localVer || '').trim()
  if (!r || !l || r === l) return false
  if (parseSemver(r) && parseSemver(l)) {
    return compareSemver(r, l) > 0
  }
  return r !== l
}

async function mapWithConcurrency(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : []
  if (!list.length) return []
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, list.length))
  const results = new Array(list.length)
  let nextIdx = 0
  async function runWorker() {
    while (true) {
      const idx = nextIdx
      nextIdx += 1
      if (idx >= list.length) break
      results[idx] = await worker(list[idx], idx)
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runWorker()))
  return results
}

function mergeMultiSourcePlugins(storeBuckets) {
  /** @type {Map<string, object>} */
  const merged = new Map()
  for (const bucket of storeBuckets) {
    if (!bucket?.ok || !bucket.data || !Array.isArray(bucket.data.plugins)) continue
    const store = bucket.store
    for (const p of bucket.data.plugins) {
      if (!p?.id) continue
      const sourceEntry = {
        storeId: store.id,
        storeName: store.name,
        storeCustom: !store.builtin,
        version: String(p.version || '').trim(),
      }
      const candidate = {
        ...p,
        storeId: store.id,
        storeName: store.name,
        storeCustom: !store.builtin,
      }
      const existing = merged.get(p.id)
      if (!existing) {
        merged.set(p.id, {
          ...candidate,
          sources: [sourceEntry],
        })
        continue
      }
      const prevSources = Array.isArray(existing.sources) ? existing.sources : []
      const nextSources = prevSources.some((s) => s.storeId === sourceEntry.storeId)
        ? prevSources
        : [...prevSources, sourceEntry]
      const cmp = compareSemver(candidate.version, existing.version)
      const preferCandidate = cmp > 0
        || (cmp === 0 && candidate.storeId === OFFICIAL_STORE_ID && existing.storeId !== OFFICIAL_STORE_ID)
      if (preferCandidate) {
        merged.set(p.id, {
          ...candidate,
          sources: nextSources,
        })
      } else {
        existing.sources = nextSources
      }
    }
  }
  return Array.from(merged.values())
}

function catalogScore(data) {
  return Array.isArray(data?.plugins) ? data.plugins.length : -1
}

function catalogUpdatedAtMs(data) {
  const t = Date.parse(String(data?.updatedAt || '').trim())
  return Number.isFinite(t) ? t : 0
}

/** 手动刷新：本机与远端都有时取 updatedAt 更新的一方；同分优先本机（磁盘刚改） */
function pickFresherCatalog(local, remote) {
  if (!local && !remote) return null
  if (!local) return { data: remote, localFallback: false }
  if (!remote) return { data: local, localFallback: true }
  const tl = catalogUpdatedAtMs(local)
  const tr = catalogUpdatedAtMs(remote)
  if (tr > tl) return { data: remote, localFallback: false }
  return { data: local, localFallback: true }
}

/** 支持 catalog.json 内行注释与块注释（JSONC） */
function stripJsonComments(text) {
  let out = ''
  let i = 0
  const s = String(text || '')
  let inStr = false
  let esc = false
  while (i < s.length) {
    const ch = s[i]
    const next = s[i + 1]
    if (inStr) {
      out += ch
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      i += 1
      continue
    }
    if (ch === '"') {
      inStr = true
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < s.length && s[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i + 1 < s.length && !(s[i] === '*' && s[i + 1] === '/')) i += 1
      i = Math.min(i + 2, s.length)
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function parseCatalogJson(text) {
  return JSON.parse(stripJsonComments(text))
}

function readLocalCatalogFile() {
  if (!fs.existsSync(LOCAL_CATALOG)) return null
  const raw = parseCatalogJson(fs.readFileSync(LOCAL_CATALOG, 'utf8'))
  if (!Array.isArray(raw?.plugins)) return null
  const data = normalizeCatalog(raw)
  data.source = `file://${LOCAL_CATALOG}`
  return data
}

async function fetchJson(url, timeout = 8000) {
  const res = await safeNeedleGet(url, {
    open_timeout: Math.min(timeout, 5000),
    response_timeout: timeout,
    compressed: true,
    headers: {
      Accept: 'application/json,text/plain,*/*',
      'User-Agent': 'lemon-music-plugin-store',
    },
  }, { maxRedirects: 3 })
  if (res.statusCode && res.statusCode >= 400) {
    throw new Error(`HTTP ${res.statusCode}`)
  }
  let body = res.body
  if (Buffer.isBuffer(body)) body = body.toString('utf8')
  if (typeof body === 'string') {
    const text = body.trim()
    if (!text) throw new Error('空响应')
    return parseCatalogJson(text)
  }
  if (body && typeof body === 'object') return body
  throw new Error('无法解析目录 JSON')
}

/** 将 zip 链展开为下载候选：仅 GitHub 源站才套加速器 / jsDelivr，其它直连 */
function expandPluginZipUrls(zipUrl) {
  const origin = String(zipUrl || '').trim()
  if (!origin || !/^https?:\/\//i.test(origin)) return { origin: '', preferred: '', urls: [] }

  // 非 GitHub（自建 CDN、对象存储、网盘直链等）：绝不套 gh-proxy
  if (!isGithubOriginUrl(origin)) {
    return { origin, preferred: origin, urls: [origin], github: false }
  }

  let rawish = origin
  const m = origin.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/raw\/(.+)$/i)
  if (m) {
    rawish = `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}`
  }

  const jsdelivr = rawToJsdelivrUrls(rawish)
  // 加速器在前，直连兜底
  const urls = [...new Set([
    ...buildGithubAccelerateUrls(origin),
    ...buildGithubAccelerateUrls(rawish, { jsdelivr }),
    origin,
    rawish,
  ].filter(Boolean))]

  return {
    origin,
    preferred: urls[0] || origin,
    urls,
    github: true,
  }
}

function normalizeCatalog(raw) {
  const plugins = Array.isArray(raw?.plugins) ? raw.plugins : []
  const list = []
  for (const p of plugins) {
    const id = String(p?.id || '').trim()
    const rawZip = String(p?.zipUrl || p?.zip || p?.url || '').trim()
    if (!id || !rawZip) continue
    if (!/^https?:\/\//i.test(rawZip)) continue
    const expanded = expandPluginZipUrls(rawZip)
    list.push({
      id,
      name: String(p.name || id).trim(),
      version: String(p.version || '').trim(),
      description: String(p.description || '').trim(),
      capabilities: Array.isArray(p.capabilities)
        ? p.capabilities.map((c) => String(c || '').trim()).filter(Boolean)
        : [],
      badge: String(p.badge || p.storeBadge || '').trim(),
      // GitHub：展示/安装优先加速链；其它源站仅直连
      zipUrl: expanded.preferred,
      zipUrlOrigin: expanded.origin,
      zipUrls: expanded.urls,
      zipUrlGithub: Boolean(expanded.github),
      homepage: String(p.homepage || '').trim(),
    })
  }
  return {
    version: Number(raw?.version) || 1,
    updatedAt: String(raw?.updatedAt || '').trim(),
    source: '',
    plugins: list,
  }
}

/**
 * 并行短超时拉远端目录，避免串行镜像把接口拖死。
 * 返回首个非空成功目录；若全部失败或为空，返回收集到的合法空目录与脱敏错误列表。
 * @param {{ timeout?: number, limit?: number, storeUrl?: string, fetchJsonFn?: Function, urls?: string[] }} [opts]
 */
async function fetchRemoteCatalogQuick(opts = {}) {
  const timeout = Math.max(800, Number(opts.timeout) || 2500)
  const limit = Math.max(1, Number(opts.limit) || 3)
  const fetchJsonFn = typeof opts.fetchJsonFn === 'function' ? opts.fetchJsonFn : fetchJson
  const urls = Array.isArray(opts.urls)
    ? opts.urls.slice(0, limit)
    : catalogCandidateUrls(opts.storeUrl).slice(0, limit)
  if (!urls.length) return { data: null, emptyData: null, errors: [], tried: 0 }

  let emptyData = null
  const errors = []
  const storeLabel = opts.storeLabel ? String(opts.storeLabel).trim() : ''
  const tasks = urls.map(async (url, idx) => {
    try {
      const raw = await fetchJsonFn(url, timeout)
      if (!Array.isArray(raw?.plugins)) throw new Error('无效目录')
      const data = normalizeCatalog(raw)
      data.source = url
      if (catalogScore(data) <= 0) {
        if (!emptyData) emptyData = data
        throw new Error('空目录')
      }
      return data
    } catch (e) {
      const prefix = storeLabel ? `${storeLabel} 候选地址 #${idx + 1}` : `候选地址 #${idx + 1}`
      errors.push(`${prefix}: ${classifyControlledErrorReason(e, '网络请求失败')}`)
      throw e
    }
  })

  try {
    const data = await Promise.any(tasks)
    return { data, emptyData, errors, tried: urls.length }
  } catch {
    return { data: null, emptyData, errors, tried: urls.length }
  }
}

async function fetchSingleStoreCatalog(store, opts = {}) {
  const force = Boolean(opts.force)
  const isOfficial = store.id === OFFICIAL_STORE_ID || Boolean(store.builtin)
  const fetchJsonFn = typeof opts.fetchJsonFn === 'function' ? opts.fetchJsonFn : fetchJson
  const assertUrlFn = typeof opts.assertUrlFn === 'function' ? opts.assertUrlFn : assertPublicStoreUrl
  const readLocalCatalogFn = typeof opts.readLocalCatalogFn === 'function'
    ? opts.readLocalCatalogFn
    : readLocalCatalogFile
  const genToken = opts.genToken && typeof opts.genToken === 'object'
    ? opts.genToken
    : getStoreCacheGeneration(store.id)

  const safeStoreId = formatSafeStoreId(store?.id)
  const storeLabel = `源 ${safeStoreId}`
  const errors = []
  // 仅官方默认店才用本机 plugin-packs/catalog.json，避免盖住第三方商店
  let local = null
  if (isOfficial) {
    try {
      local = readLocalCatalogFn()
    } catch (e) {
      errors.push(`本地目录: ${classifyControlledErrorReason(e, '本地文件访问失败')}`)
    }
  }

  // 官方店、非强制：始终用本机目录秒开（避免 24h 磁盘缓存挡住刚改的 catalog.json）
  if (isOfficial && !force && local && catalogScore(local) > 0) {
    if (isCacheGenerationCurrent(store.id, genToken)) {
      storeCacheMap.set(store.id, {
        at: Date.now(),
        storeId: store.id,
        storeUrl: store.url,
        source: local.source,
        data: local,
      })
    }
    return {
      ok: true,
      store,
      data: local,
      source: local.source,
      cached: false,
      stale: false,
      localFallback: true,
      refreshed: false,
      error: '',
      details: [],
    }
  }

  const memEntry = storeCacheMap.get(store.id)
  if (
    !force
    && memEntry
    && memEntry.storeUrl === store.url
    && Date.now() - memEntry.at < CACHE_TTL_MS
    && Array.isArray(memEntry.data?.plugins)
    && (!isOfficial || catalogScore(memEntry.data) > 0)
  ) {
    return {
      ok: true,
      store,
      data: memEntry.data,
      source: memEntry.source,
      cached: true,
      stale: false,
      localFallback: false,
      refreshed: false,
      error: '',
      details: [],
    }
  }

  if (!force) {
    const disk = readDiskCatalogCache(store.id, store.url)
    if (disk && Array.isArray(disk.data?.plugins) && (!isOfficial || catalogScore(disk.data) > 0)) {
      if (isCacheGenerationCurrent(store.id, genToken)) {
        storeCacheMap.set(store.id, disk)
      }
      return {
        ok: true,
        store,
        data: disk.data,
        source: disk.source,
        cached: true,
        stale: false,
        localFallback: false,
        refreshed: false,
        error: '',
        details: [],
      }
    }
  }

  // 第三方商店拉取远端前再次执行公网 SSRF 校验（防止配置被直接篡改）
  if (!isOfficial) {
    try {
      await assertUrlFn(store.url, '商店地址')
    } catch (e) {
      const msg = classifyControlledErrorReason(e, '地址不合法')
      return {
        ok: false,
        store,
        data: null,
        source: '',
        cached: false,
        stale: false,
        localFallback: false,
        refreshed: Boolean(force),
        error: msg,
        details: [`${storeLabel}: ${msg}`],
      }
    }
  }

  const allUrls = catalogCandidateUrls(store.url)
  const quickLimit = isOfficial ? 3 : 4
  let emptyCandidate = null

  if (force || !isOfficial || !local) {
    const quick = await fetchRemoteCatalogQuick({
      timeout: isOfficial ? 2500 : 8000,
      limit: quickLimit,
      storeUrl: store.url,
      storeLabel,
      urls: allUrls,
      fetchJsonFn,
    })
    if (quick.emptyData) emptyCandidate = quick.emptyData
    if (quick.errors.length) errors.push(...quick.errors)

    if (!isOfficial) {
      if (quick.data) {
        rememberCatalogCache({
          at: Date.now(),
          storeId: store.id,
          storeUrl: store.url,
          source: quick.data.source,
          data: quick.data,
        }, genToken)
        return {
          ok: true,
          store,
          data: quick.data,
          source: quick.data.source,
          cached: false,
          stale: false,
          localFallback: false,
          refreshed: Boolean(force),
          error: '',
          details: [],
        }
      }
    } else if (quick.data || local) {
      const picked = pickFresherCatalog(local, quick.data)
      if (picked?.data && catalogScore(picked.data) > 0) {
        rememberCatalogCache({
          at: Date.now(),
          storeId: store.id,
          storeUrl: store.url,
          source: picked.data.source,
          data: picked.data,
        }, genToken)
        return {
          ok: true,
          store,
          data: picked.data,
          source: picked.data.source,
          cached: false,
          stale: false,
          localFallback: Boolean(picked.localFallback),
          refreshed: Boolean(force),
          error: '',
          details: [],
        }
      }
    }
  }

  const remainingUrls = allUrls.slice(quickLimit)
  for (let i = 0; i < remainingUrls.length; i += 1) {
    const url = remainingUrls[i]
    const candNo = quickLimit + i + 1
    try {
      const raw = await fetchJsonFn(url)
      if (!Array.isArray(raw?.plugins)) {
        errors.push(`${storeLabel} 候选地址 #${candNo}: 上游返回格式无效`)
        continue
      }
      const data = normalizeCatalog(raw)
      data.source = url
      if (catalogScore(data) <= 0) {
        if (!emptyCandidate) emptyCandidate = data
        errors.push(`${storeLabel} 候选地址 #${candNo}: 上游返回格式无效`)
        continue
      }
      rememberCatalogCache({
        at: Date.now(),
        storeId: store.id,
        storeUrl: store.url,
        source: data.source,
        data,
      }, genToken)
      return {
        ok: true,
        store,
        data,
        source: data.source,
        cached: false,
        stale: false,
        localFallback: false,
        refreshed: Boolean(force),
        error: '',
        details: [],
      }
    } catch (e) {
      errors.push(`${storeLabel} 候选地址 #${candNo}: ${classifyControlledErrorReason(e, '网络请求失败')}`)
    }
  }

  // 第三方商店若远端明确返回规范空目录（plugins: []），按成功空列表处理
  if (!isOfficial && emptyCandidate) {
    rememberCatalogCache({
      at: Date.now(),
      storeId: store.id,
      storeUrl: store.url,
      source: emptyCandidate.source,
      data: emptyCandidate,
    }, genToken)
    return {
      ok: true,
      store,
      data: emptyCandidate,
      source: emptyCandidate.source,
      cached: false,
      stale: false,
      localFallback: false,
      refreshed: Boolean(force),
      error: '',
      details: [],
    }
  }

  if (isOfficial && local && catalogScore(local) > 0) {
    rememberCatalogCache({
      at: Date.now(),
      storeId: store.id,
      storeUrl: store.url,
      source: local.source,
      data: local,
    }, genToken)
    return {
      ok: true,
      store,
      data: local,
      source: local.source,
      cached: false,
      stale: false,
      localFallback: true,
      refreshed: Boolean(force),
      error: '',
      details: [],
    }
  }

  // 远端拉取失败（包括 force=true 强刷遇瞬时网络故障）：安全降级到同源已有内存/磁盘缓存（标注 stale: true）
  const liveMem = isCacheGenerationCurrent(store.id, genToken)
    ? memEntry
    : storeCacheMap.get(store.id)
  const staleEntry = (liveMem && liveMem.storeUrl === store.url && Array.isArray(liveMem.data?.plugins))
    ? liveMem
    : readDiskCatalogCache(store.id, store.url, { allowExpired: true })
  if (staleEntry && (!isOfficial || catalogScore(staleEntry.data) > 0)) {
    return {
      ok: true,
      store,
      data: staleEntry.data,
      source: staleEntry.source,
      cached: true,
      stale: true,
      localFallback: false,
      refreshed: false,
      error: '',
      details: [],
    }
  }

  if (isOfficial && local) {
    rememberCatalogCache({
      at: Date.now(),
      storeId: store.id,
      storeUrl: store.url,
      source: local.source,
      data: local,
    }, genToken)
    return {
      ok: true,
      store,
      data: local,
      source: local.source,
      cached: false,
      stale: false,
      localFallback: true,
      refreshed: Boolean(force),
      error: '',
      details: [],
    }
  }

  const firstReason = errors.length
    ? String(errors[0]).replace(/^(?:源\s+[A-Za-z0-9._-]{1,64}(?:\s+(?:候选地址|候选包)\s*#\d{1,3})?|(?:候选地址|候选包|候选)\s*#\d{1,3}|本地目录):\s*/, '').trim()
    : '网络请求失败'
  return {
    ok: false,
    store,
    data: null,
    source: '',
    cached: false,
    stale: false,
    localFallback: false,
    refreshed: Boolean(force),
    error: classifyControlledErrorReason(firstReason, '网络请求失败'),
    details: sanitizeErrorDetails(errors, 4) || [],
  }
}

/**
 * 拉取在线插件目录（默认并行聚合官方商店 + 所有已启用第三方商店；也支持按 storeId 单源查询）。
 * force=true：绕过缓存直接拉远端，成功后覆盖缓存，若瞬时失败则安全降级返回 stale 缓存；官方源与本机 catalog 比新。
 * force=false：官方源读本机 plugin-packs/catalog.json 秒开；第三方源按源分桶缓存（TTL 1 天）。
 * 单源失败不阻断其它源展示；仅当所有目标源全部失败且无可用缓存/本机目录时抛出 CATALOG_FETCH_FAILED。
 * @param {{ force?: boolean, storeId?: string }} [opts]
 */
export async function fetchOnlinePluginCatalog(opts = {}) {
  const force = Boolean(opts.force)
  const wantStoreId = String(opts.storeId || '').trim()
  const info = getPluginStoreCatalogInfo()

  let targetStores = []
  let singleStore = null
  if (wantStoreId) {
    singleStore = info.stores.find((s) => s.id === wantStoreId) || null
    if (!singleStore) {
      throw Object.assign(new Error('商店不存在'), { code: 'STORE_NOT_FOUND' })
    }
    targetStores = [singleStore]
  } else {
    targetStores = info.stores.filter((s) => s.enabled !== false)
  }

  // 在捕获目标源列表快照的同一同步时刻一并捕获失效代次（全局代次 + 单源代次），
  // 防止排队等待并发槽位期间发生改址/删源/全局失效后，旧快照拿着新代次回填缓存。
  const targetTasks = targetStores.map((store) => ({
    store,
    genToken: getStoreCacheGeneration(store.id),
  }))

  const buckets = await mapWithConcurrency(
    targetTasks,
    MAX_STORE_FETCH_CONCURRENCY,
    ({ store, genToken }) => fetchSingleStoreCatalog(store, { ...opts, genToken }),
  )

  const okBuckets = buckets.filter((b) => b?.ok && b.data)
  const storeResults = buckets.map((b) => ({
    storeId: b.store.id,
    storeName: b.store.name,
    storeCustom: !b.store.builtin,
    ok: Boolean(b.ok),
    count: Array.isArray(b.data?.plugins) ? b.data.plugins.length : 0,
    cached: Boolean(b.cached),
    stale: Boolean(b.stale),
    localFallback: Boolean(b.localFallback),
    updatedAt: String(b.data?.updatedAt || '').trim(),
    error: b.ok ? '' : classifyControlledErrorReason(b.error, '网络请求失败'),
  }))
  const storeErrors = storeResults
    .filter((r) => !r.ok)
    .map((r) => ({
      storeId: r.storeId,
      storeName: r.storeName,
      error: r.error,
    }))

  if (!okBuckets.length) {
    const allDetails = sanitizeErrorDetails(
      buckets.flatMap((b) => (Array.isArray(b.details) ? b.details : [])),
      6,
    ) || []
    throw Object.assign(
      new Error(`无法获取在线插件目录（${storeErrors.length} 个商店源均拉取失败）`),
      {
        code: 'CATALOG_FETCH_FAILED',
        details: allDetails,
        storeResults,
        storeErrors,
      },
    )
  }

  let plugins = mergeMultiSourcePlugins(okBuckets)
  try {
    const { filterOfficialStorePlugins } = await import('../utils/remoteFeatureFlags.js')
    plugins = filterOfficialStorePlugins(plugins, { officialStoreId: OFFICIAL_STORE_ID })
  } catch {}
  let latestUpdatedAt = ''
  let latestMs = -1
  for (const b of okBuckets) {
    const rawUpd = String(b.data?.updatedAt || '').trim()
    if (!rawUpd) continue
    const ms = catalogUpdatedAtMs(b.data)
    if (ms > latestMs || (!latestUpdatedAt && ms === latestMs)) {
      latestMs = ms
      latestUpdatedAt = rawUpd
    }
  }

  const allCached = okBuckets.every((b) => b.cached)
  const anyStale = okBuckets.some((b) => b.stale)
  const allLocalFallback = okBuckets.every((b) => b.localFallback)
  const anyRefreshed = okBuckets.some((b) => b.refreshed)
  const refStore = singleStore || info.stores.find((s) => s.id === info.activeId) || info.stores[0]

  return {
    version: 1,
    updatedAt: latestUpdatedAt,
    source: singleStore ? (okBuckets[0]?.source || '') : (okBuckets.length === 1 ? okBuckets[0].source : 'multi-source'),
    plugins,
    cached: allCached,
    stale: anyStale,
    localFallback: allLocalFallback,
    refreshed: anyRefreshed,
    multiSource: !wantStoreId,
    enabledStoreCount: info.enabledCount,
    storeResults,
    storeErrors,
    // 向后兼容字段
    storeId: singleStore ? singleStore.id : info.activeId,
    storeName: refStore.name,
    storeUrl: refStore.url,
    storeCustom: Boolean(refStore.id !== OFFICIAL_STORE_ID),
    storeDefaultUrl: info.defaultUrl,
    stores: info.stores,
  }
}

function zipDownloadCandidates(zipUrl, extraUrls = []) {
  const origin = String(zipUrl || '').trim()
  // 若已是加速链，还原出原始 GitHub URL 再统一展开，避免套娃代理
  let base = origin
  const proxied = origin.match(/^https?:\/\/[^/]+\/(https?:\/\/(?:raw\.githubusercontent\.com|github\.com|objects\.githubusercontent\.com)\/.+)$/i)
  if (proxied) base = proxied[1]

  const expanded = expandPluginZipUrls(base)
  // 非 GitHub：忽略目录里可能残留的加速候选，只直连
  if (!expanded.github) {
    return [...new Set([
      expanded.origin || base || origin,
      origin,
    ].filter(Boolean))]
  }

  const extras = (Array.isArray(extraUrls) ? extraUrls : [])
    .map(String)
    .map((u) => u.trim())
    .filter(Boolean)
    // 额外候选也必须是 GitHub 或其已知代理包装，避免混入无关加速链
    .filter((u) => {
      if (isGithubOriginUrl(u)) return true
      return /^https?:\/\/[^/]+\/(https?:\/\/(?:raw\.githubusercontent\.com|github\.com|objects\.githubusercontent\.com)\/.+)$/i.test(u)
    })

  return [...new Set([
    ...expanded.urls,
    ...extras,
    origin,
  ].filter(Boolean))]
}

/**
 * 仅允许官方仓库（jia070310/lemon-music）下的预置 plugin-packs/*.zip 命中本机离线包，
 * 且严格校验单层文件名与非符号链接，防止第三方商店同名路径误用本机预置包或目录穿越。
 */
export function tryLocalZipForUrl(zipUrl) {
  const u = normalizeStoreCatalogUrl(zipUrl)
  if (!u) return ''
  let parsed
  try {
    parsed = new URL(u)
  } catch {
    return ''
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return ''
  const host = parsed.hostname.toLowerCase()
  let pathname = ''
  try {
    pathname = decodeURIComponent(parsed.pathname || '')
  } catch {
    return ''
  }
  let file = ''
  if (host === 'raw.githubusercontent.com') {
    const m = pathname.match(/^\/jia070310\/lemon-music\/[^/]+\/plugin-packs\/([^/]+\.zip)$/i)
    if (m) file = m[1]
  } else if (host === 'github.com') {
    const m = pathname.match(/^\/jia070310\/lemon-music\/(?:raw|blob)\/[^/]+\/plugin-packs\/([^/]+\.zip)$/i)
    if (m) file = m[1]
  } else if (/(?:^|\.)jsdelivr\.net$/i.test(host)) {
    const m = pathname.match(/^\/gh\/jia070310\/lemon-music@[^/]+\/plugin-packs\/([^/]+\.zip)$/i)
    if (m) file = m[1]
  }
  if (!file || path.basename(file) !== file || file.includes('..') || file.includes('\\')) return ''
  const local = path.resolve(PLUGIN_PACKS_DIR, file)
  if (!local.startsWith(PLUGIN_PACKS_DIR + path.sep)) return ''
  try {
    const st = fs.lstatSync(local)
    if (!st.isFile() || st.isSymbolicLink()) return ''
    return local
  } catch {
    return ''
  }
}

/**
 * 逐跳 SSRF 校验 + 流式体积硬上限写入临时文件，超限立即中止并删除临时文件。
 */
async function downloadUrlToFileWithLimit(url, dest, {
  maxBytes = MAX_ONLINE_ZIP_BYTES,
  maxRedirects = 5,
  openTimeout = 20000,
  responseTimeout = 60000,
  headers = { 'User-Agent': 'lemon-music-plugin-store' },
  assertUrlFn = assertPublicHttpUrl,
} = {}) {
  const { default: needle } = await import('needle')
  let current = String(url || '').trim()
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const validated = await assertUrlFn(current)
    const pinnedAgent = createPinnedAgent(validated)
    const pinnedLookup = pinnedAgent?.options?.lookup
    const outcome = await new Promise((resolve, reject) => {
      const stream = needle.get(validated.href, {
        follow_max: 0,
        parse_response: false,
        open_timeout: openTimeout,
        response_timeout: responseTimeout,
        headers,
        ...(pinnedAgent ? { agent: pinnedAgent } : {}),
        ...(pinnedLookup ? { lookup: pinnedLookup } : {}),
      })
      let settled = false
      let ws = null
      let written = 0

      const cleanupStreams = (unlinkFile) => {
        // 只销毁底层 ClientRequest；勿在 header 回调内同步 destroy(stream)，避免 needle 内部 pipeline 抛 ERR_STREAM_UNABLE_TO_PIPE
        try { stream.request?.destroy?.() } catch {}
        try { stream.request?.abort?.() } catch {}
        try { stream.resume?.() } catch {}
        if (ws) {
          const w = ws
          ws = null
          try { w.destroy() } catch {}
        }
        if (unlinkFile) {
          try { fs.unlinkSync(dest) } catch {}
        }
      }

      const fail = (err) => {
        if (settled) return
        settled = true
        cleanupStreams(true)
        reject(err)
      }

      const succeed = (val) => {
        if (settled) return
        settled = true
        resolve(val)
      }

      stream.on('header', (code, hdrs) => {
        if (settled) return
        const statusCode = Number(code) || 0
        const respHeaders = hdrs || {}
        if (statusCode >= 300 && statusCode < 400) {
          const loc = String(respHeaders.location || '').trim()
          cleanupStreams(false)
          if (!loc) return fail(new SafeHttpUrlError('重定向缺少 Location'))
          try {
            return succeed({ redirect: new URL(loc, validated).href })
          } catch {
            return fail(new SafeHttpUrlError('重定向 Location 无效'))
          }
        }
        if (statusCode < 200 || statusCode >= 400) {
          return fail(new Error(`HTTP ${statusCode || 'UNKNOWN'}`))
        }
        const contentLen = Number(respHeaders['content-length'])
        if (Number.isFinite(contentLen) && contentLen > maxBytes) {
          return fail(Object.assign(
            new Error(`插件包体积超过上限（最大 ${Math.max(1, Math.round(maxBytes / (1024 * 1024)))} MB）`),
            { code: 'ZIP_TOO_LARGE' },
          ))
        }
        ws = fs.createWriteStream(dest, { mode: 0o600 })
        ws.on('error', (err) => fail(err))
        ws.on('finish', () => succeed({ statusCode, bytes: written }))
      })

      stream.on('data', (chunk) => {
        if (settled || !ws) return
        written += chunk.length
        if (written > maxBytes) {
          return fail(Object.assign(
            new Error(`插件包体积超过上限（最大 ${Math.max(1, Math.round(maxBytes / (1024 * 1024)))} MB）`),
            { code: 'ZIP_TOO_LARGE' },
          ))
        }
        if (!ws.write(chunk)) {
          stream.pause()
          ws.once('drain', () => {
            if (!settled) stream.resume()
          })
        }
      })

      stream.on('end', () => {
        if (settled) return
        if (ws) ws.end()
        else fail(new Error('未收到有效响应体'))
      })

      stream.on('err', (err) => fail(err))
      stream.on('error', (err) => fail(err))
    })

    if (outcome?.redirect) {
      current = outcome.redirect
      continue
    }
    return outcome
  }
  throw new SafeHttpUrlError('重定向次数过多')
}

export async function downloadZipToTemp(zipUrl, extraUrls = [], opts = {}) {
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
    ? opts.maxBytes
    : MAX_ONLINE_ZIP_BYTES
  const assertUrlFn = typeof opts.assertUrlFn === 'function'
    ? opts.assertUrlFn
    : assertPublicHttpUrl

  const normalizedZipUrl = assertHttpUrl(zipUrl, '插件包地址')
  // 使用默认 SSRF 校验器时，若主地址字面量即为私网/本机则立即拒绝，避免借 extraUrls 绕过
  if (assertUrlFn === assertPublicHttpUrl && !isLikelyPublicHttpUrl(normalizedZipUrl)) {
    await assertPublicStoreUrl(normalizedZipUrl, '插件包地址')
  }

  const dest = path.join(
    getPluginUploadDir(),
    `online-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.zip`,
  )
  fs.mkdirSync(path.dirname(dest), { recursive: true })

  // 仅当主地址本身属于官方预置包路径时，才允许离线命中本机 plugin-packs/*.zip
  const localZip = tryLocalZipForUrl(normalizedZipUrl)
  if (localZip) {
    const st = fs.statSync(localZip)
    if (st.size > maxBytes) {
      throw Object.assign(
        new Error(`插件包体积超过上限（最大 ${Math.max(1, Math.round(maxBytes / (1024 * 1024)))} MB）`),
        { code: 'ZIP_TOO_LARGE' },
      )
    }
    fs.copyFileSync(localZip, dest)
    return dest
  }

  // 非本地预置包：入口先强制执行完整公网 SSRF 校验（含 DNS 解析），与 installPluginFromOnline 对齐
  if (assertUrlFn === assertPublicHttpUrl) {
    await assertPublicStoreUrl(normalizedZipUrl, '插件包地址')
  } else {
    await assertUrlFn(normalizedZipUrl)
  }

  const errors = []
  const candidates = zipDownloadCandidates(normalizedZipUrl, extraUrls)
  for (let i = 0; i < candidates.length; i += 1) {
    const url = candidates[i]
    try {
      await downloadUrlToFileWithLimit(url, dest, {
        maxBytes,
        maxRedirects: 5,
        assertUrlFn,
      })
      const st = fs.statSync(dest)
      if (st.size > maxBytes) {
        throw Object.assign(
          new Error(`插件包体积超过上限（最大 ${Math.max(1, Math.round(maxBytes / (1024 * 1024)))} MB）`),
          { code: 'ZIP_TOO_LARGE' },
        )
      }
      if (!st.size || st.size < 64) throw new Error('下载文件过小，可能不是 zip')
      // 简单魔数：PK
      const fd = fs.openSync(dest, 'r')
      const buf = Buffer.alloc(2)
      fs.readSync(fd, buf, 0, 2, 0)
      fs.closeSync(fd)
      if (buf[0] !== 0x50 || buf[1] !== 0x4b) {
        throw new Error('下载内容不是 zip')
      }
      return dest
    } catch (e) {
      try { fs.unlinkSync(dest) } catch {}
      if (e?.code === 'ZIP_TOO_LARGE') throw e
      errors.push(`候选包 #${i + 1}: ${classifyControlledErrorReason(e, '网络请求失败')}`)
    }
  }

  throw Object.assign(
    new Error(`下载插件包失败（已尝试 ${errors.length} 个地址）`),
    { code: 'ZIP_DOWNLOAD_FAILED', details: sanitizeErrorDetails(errors, 4) || [] },
  )
}

/**
 * 按在线目录项或直接 zipUrl 安装并启用。
 * - 目录安装模式（传 id，可选 storeId）：严禁信任请求传入的 zipUrl/zipUrls，仅使用服务端从目标源/聚合目录查到的候选地址，未命中直接拒绝，并在导入前校验 zip 内 manifest.id === id。
 * - 直链安装模式（仅未传 id 时）：使用传入的 zipUrl/zipUrls（经公网 SSRF 与体积硬上限校验）。
 * @param {{ id?: string, storeId?: string, zipUrl?: string, zipUrls?: string[] }} opts
 */
export async function installPluginFromOnline(opts = {}) {
  const wantId = String(opts.id || '').trim()
  const wantStoreId = String(opts.storeId || '').trim()
  const importFn = typeof opts.importPluginZipFn === 'function' ? opts.importPluginZipFn : importPluginZip
  let zipUrl = ''
  let zipUrls = []

  if (wantId) {
    // 目录安装模式：严禁信任调用方传入的 zipUrl / zipUrls
    const fetchOpts = {
      ...(wantStoreId ? { storeId: wantStoreId } : {}),
      ...(typeof opts.fetchJsonFn === 'function' ? { fetchJsonFn: opts.fetchJsonFn } : {}),
      ...(typeof opts.assertUrlFn === 'function' ? { assertUrlFn: opts.assertUrlFn } : {}),
      ...(typeof opts.readLocalCatalogFn === 'function' ? { readLocalCatalogFn: opts.readLocalCatalogFn } : {}),
    }
    const catalog = await fetchOnlinePluginCatalog(fetchOpts)
    const hit = catalog.plugins.find((p) => p.id === wantId)
    if (!hit) {
      throw Object.assign(new Error(`在线目录中未找到插件：${wantId}`), { code: 'PLUGIN_NOT_IN_CATALOG' })
    }
    zipUrl = String(hit.zipUrlOrigin || hit.zipUrl || '').trim()
    zipUrls = Array.isArray(hit.zipUrls) ? hit.zipUrls : []
    if (!zipUrl) {
      throw Object.assign(new Error(`在线目录中的插件缺少安装包地址：${wantId}`), { code: 'PLUGIN_NOT_IN_CATALOG' })
    }
  } else {
    // 直链安装模式（仅未传 id 时允许）
    zipUrl = String(opts.zipUrl || '').trim()
    zipUrls = Array.isArray(opts.zipUrls) ? opts.zipUrls : []
  }
  if (!zipUrl) {
    throw Object.assign(new Error('缺少 zipUrl 或插件 id'), { code: 'MISSING_ZIP_URL' })
  }
  if (!/^https?:\/\//i.test(zipUrl)) {
    throw Object.assign(new Error('仅支持 http(s) 插件包链接'), { code: 'INVALID_ZIP_URL' })
  }

  const downloadOpts = opts.downloadOpts && typeof opts.downloadOpts === 'object' ? opts.downloadOpts : {}
  const tmp = await downloadZipToTemp(zipUrl, zipUrls, downloadOpts)
  try {
    const data = wantId
      ? await importFn(tmp, { expectedPluginId: wantId })
      : await importFn(tmp)
    return data
  } finally {
    try { fs.unlinkSync(tmp) } catch {}
  }
}

/** 合并本机状态，便于商店展示「已安装 / 可更新」 */
export async function getOnlineCatalogWithLocal(opts = {}) {
  const online = await fetchOnlinePluginCatalog(opts)
  const local = listPluginCatalog({ includeAdminOnly: opts.includeAdminOnly !== false })
  const byId = new Map((local.plugins || []).map((p) => [p.id, p]))
  return {
    ...online,
    plugins: online.plugins.map((p) => {
      const loc = byId.get(p.id)
      const localVer = String(loc?.version || '')
      const remoteVer = String(p.version || '')
      const sources = Array.isArray(p.sources)
        ? p.sources.map((s) => ({
          ...s,
          updateAvailable: Boolean(loc && isRemoteVersionNewer(s?.version, localVer)),
        }))
        : p.sources
      return {
        ...p,
        sources,
        installed: Boolean(loc),
        enabled: Boolean(loc?.enabled),
        bundled: Boolean(loc?.bundled),
        localVersion: localVer,
        updateAvailable: Boolean(loc && isRemoteVersionNewer(remoteVer, localVer)),
      }
    }),
  }
}

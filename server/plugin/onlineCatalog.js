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
import { getAppCacheSubdir } from '../utils/appPaths.js'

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
/** @type {{ at: number, data: object, source: string, storeUrl: string } | null} */
let cache = null

function catalogDiskCachePath() {
  try {
    return path.join(getAppCacheSubdir('plugin-store'), 'online-catalog-cache.json')
  } catch {
    return path.join(os.tmpdir(), 'lemon-online-catalog-cache.json')
  }
}

function readDiskCatalogCache(storeUrl) {
  try {
    const raw = JSON.parse(fs.readFileSync(catalogDiskCachePath(), 'utf8'))
    if (!raw || typeof raw !== 'object') return null
    if (String(raw.storeUrl || '') !== String(storeUrl || '')) return null
    const at = Number(raw.at) || 0
    if (!at || Date.now() - at >= CACHE_TTL_MS) return null
    if (!Array.isArray(raw?.data?.plugins)) return null
    return {
      at,
      data: raw.data,
      source: String(raw.source || ''),
      storeUrl: String(raw.storeUrl || ''),
    }
  } catch {
    return null
  }
}

function writeDiskCatalogCache(entry) {
  if (!entry?.data || !entry.storeUrl) return
  try {
    const file = catalogDiskCachePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({
      at: Number(entry.at) || Date.now(),
      storeUrl: entry.storeUrl,
      source: entry.source || '',
      data: entry.data,
    }), 'utf8')
  } catch {
    /* ignore */
  }
}

function rememberCatalogCache(entry) {
  cache = entry
  writeDiskCatalogCache(entry)
}

/** 手动刷新时清掉内存缓存，避免一直返回旧目录 */
export function clearOnlineCatalogCache() {
  cache = null
  try { fs.unlinkSync(catalogDiskCachePath()) } catch { /* ignore */ }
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

/** SSRF 防护：自定义商店/插件包地址必须为可解析的公网 http(s) 地址 */
async function assertPublicStoreUrl(url, label = '地址') {
  const u = assertHttpUrl(url, label)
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
    github: true,
  }
}

function withStoreFlags(entry) {
  if (!entry) return entry
  const url = normalizeStoreCatalogUrl(entry.url)
  return {
    ...entry,
    url,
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
  return withStoreFlags({ id, name, url, builtin: false })
}

function readStoreState() {
  const official = officialStoreEntry()
  let activeId = OFFICIAL_STORE_ID
  let customs = []

  const rawList = readSetting(STORE_LIST_SETTING_KEY)
  if (rawList) {
    try {
      const parsed = JSON.parse(rawList)
      const list = Array.isArray(parsed?.stores) ? parsed.stores : []
      customs = list.map(sanitizeCustomStore).filter(Boolean)
      const want = String(parsed?.activeId || '').trim()
      if (want === OFFICIAL_STORE_ID || customs.some((s) => s.id === want)) activeId = want
    } catch {
      /* ignore */
    }
  } else {
    // 兼容旧版单地址配置
    const legacy = normalizeStoreCatalogUrl(readSetting(STORE_URL_LEGACY_KEY))
    if (legacy && legacy !== DEFAULT_STORE_CATALOG_URL) {
      const migrated = {
        id: newStoreId(),
        name: '第三方商店',
        url: legacy,
        builtin: false,
      }
      customs = [migrated]
      activeId = migrated.id
      try {
        writeStoreState({ activeId, customs })
        deleteSetting(STORE_URL_LEGACY_KEY)
      } catch {
        /* db 未就绪时仅内存迁移 */
      }
    }
  }

  const stores = [withStoreFlags(official), ...customs.map(withStoreFlags)]
  const active = stores.find((s) => s.id === activeId) || stores[0]
  return { activeId: active.id, stores, customs }
}

function writeStoreState({ activeId, customs }) {
  const payload = {
    activeId: activeId || OFFICIAL_STORE_ID,
    stores: (customs || []).map((s) => ({
      id: s.id,
      name: s.name,
      url: s.url,
    })),
  }
  writeSetting(STORE_LIST_SETTING_KEY, JSON.stringify(payload))
  clearOnlineCatalogCache()
}

/** 商店列表 + 当前激活项（官方始终存在且不可改删） */
export function getPluginStoreCatalogInfo() {
  const { activeId, stores } = readStoreState()
  const active = stores.find((s) => s.id === activeId) || stores[0]
  const custom = active.id !== OFFICIAL_STORE_ID
  return {
    activeId: active.id,
    url: active.url,
    name: active.name,
    custom,
    defaultUrl: DEFAULT_STORE_CATALOG_URL,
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
export async function fetchAndValidateStoreCatalog(storeUrl) {
  const primary = await assertPublicStoreUrl(storeUrl, '商店地址')
  const urls = catalogCandidateUrls(primary).slice(0, 5)
  const errors = []
  for (const url of urls) {
    try {
      const raw = await fetchJson(url, 12000)
      return validateStoreCatalogSchema(raw, url)
    } catch (e) {
      if (e?.code === 'STORE_CATALOG_INVALID') throw e
      errors.push(`${url}: ${e?.message || e}`)
    }
  }
  throw Object.assign(
    new Error('无法拉取商店目录（网络失败、地址无效或非 JSON）'),
    { code: 'STORE_FETCH_FAILED', details: errors.slice(0, 4) },
  )
}

/** @param {{ name?: string, url: string }} payload */
export async function addPluginStoreCatalog(payload = {}) {
  const url = await assertPublicStoreUrl(payload.url, '商店地址')
  if (url === DEFAULT_STORE_CATALOG_URL) {
    throw Object.assign(new Error('该地址已是官方商店'), { code: 'STORE_DUPLICATE' })
  }
  const { customs } = readStoreState()
  if (customs.some((s) => s.url === url)) {
    throw Object.assign(new Error('该商店地址已存在'), { code: 'STORE_DUPLICATE' })
  }
  if (customs.length >= 20) {
    throw Object.assign(new Error('最多添加 20 个第三方商店'), { code: 'STORE_LIMIT' })
  }

  const checked = await fetchAndValidateStoreCatalog(url)
  const entry = {
    id: newStoreId(),
    name: String(payload.name || '').trim().slice(0, 64) || '第三方商店',
    url,
    builtin: false,
  }
  const nextCustoms = [...customs, entry]
  writeStoreState({ activeId: entry.id, customs: nextCustoms })
  const info = getPluginStoreCatalogInfo()
  return {
    ...info,
    validation: {
      ok: true,
      validCount: checked.validCount,
      totalCount: checked.totalCount,
      issues: checked.issues,
      updatedAt: checked.updatedAt,
    },
  }
}

/** @param {string} id @param {{ name?: string, url?: string }} patch */
export async function updatePluginStoreCatalog(id, patch = {}) {
  const storeId = String(id || '').trim()
  if (!storeId || storeId === OFFICIAL_STORE_ID) {
    throw Object.assign(new Error('官方商店不可修改'), { code: 'STORE_READONLY' })
  }
  const { activeId, customs } = readStoreState()
  const idx = customs.findIndex((s) => s.id === storeId)
  if (idx < 0) {
    throw Object.assign(new Error('商店不存在'), { code: 'STORE_NOT_FOUND' })
  }
  const cur = customs[idx]
  let name = cur.name
  let url = cur.url
  let validation = null
  if (patch.name != null) {
    name = String(patch.name || '').trim().slice(0, 64) || cur.name
  }
  if (patch.url != null) {
    url = await assertPublicStoreUrl(patch.url, '商店地址')
    if (url === DEFAULT_STORE_CATALOG_URL) {
      throw Object.assign(new Error('不能改成官方商店地址'), { code: 'STORE_DUPLICATE' })
    }
    if (customs.some((s, i) => i !== idx && s.url === url)) {
      throw Object.assign(new Error('该商店地址已存在'), { code: 'STORE_DUPLICATE' })
    }
    if (url !== cur.url) {
      const checked = await fetchAndValidateStoreCatalog(url)
      validation = {
        ok: true,
        validCount: checked.validCount,
        totalCount: checked.totalCount,
        issues: checked.issues,
        updatedAt: checked.updatedAt,
      }
    }
  }
  const next = customs.slice()
  next[idx] = { ...cur, name, url }
  writeStoreState({ activeId, customs: next })
  const info = getPluginStoreCatalogInfo()
  return validation ? { ...info, validation } : info
}

/** @param {string} id */
export function removePluginStoreCatalog(id) {
  const storeId = String(id || '').trim()
  if (!storeId || storeId === OFFICIAL_STORE_ID) {
    throw Object.assign(new Error('官方商店不可删除'), { code: 'STORE_READONLY' })
  }
  const { activeId, customs } = readStoreState()
  const next = customs.filter((s) => s.id !== storeId)
  if (next.length === customs.length) {
    throw Object.assign(new Error('商店不存在'), { code: 'STORE_NOT_FOUND' })
  }
  const nextActive = activeId === storeId ? OFFICIAL_STORE_ID : activeId
  writeStoreState({ activeId: nextActive, customs: next })
  return getPluginStoreCatalogInfo()
}

/** @param {string} id */
export function setActivePluginStoreCatalog(id) {
  const storeId = String(id || '').trim() || OFFICIAL_STORE_ID
  const { customs } = readStoreState()
  if (storeId !== OFFICIAL_STORE_ID && !customs.some((s) => s.id === storeId)) {
    throw Object.assign(new Error('商店不存在'), { code: 'STORE_NOT_FOUND' })
  }
  writeStoreState({ activeId: storeId, customs })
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

function withStoreMeta(data, store) {
  return {
    ...data,
    storeId: store.activeId,
    storeName: store.name,
    storeUrl: store.url,
    storeCustom: Boolean(store.custom),
    storeDefaultUrl: store.defaultUrl,
    stores: store.stores,
  }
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
 * @param {{ timeout?: number, limit?: number, storeUrl?: string }} [opts]
 */
async function fetchRemoteCatalogQuick(opts = {}) {
  const timeout = Math.max(800, Number(opts.timeout) || 2500)
  const limit = Math.max(1, Number(opts.limit) || 3)
  const urls = catalogCandidateUrls(opts.storeUrl).slice(0, limit)
  if (!urls.length) return null

  const tasks = urls.map(async (url) => {
    const raw = await fetchJson(url, timeout)
    if (!Array.isArray(raw?.plugins)) throw new Error('无效目录')
    const data = normalizeCatalog(raw)
    data.source = url
    if (catalogScore(data) <= 0) throw new Error('空目录')
    return data
  })

  try {
    return await Promise.any(tasks)
  } catch {
    return null
  }
}

/**
 * 拉取在线插件目录（默认官方仓库；可换成第三方 catalog.json）。
 * force=true：清缓存后立刻拉远端；官方店与本机 catalog 比新。
 * force=false：官方店始终读本机 plugin-packs/catalog.json（不拦本地改动）；
 *              第三方店用内存/磁盘缓存（TTL 1 天），进页不自动刷远端。
 * @param {{ force?: boolean }} [opts]
 */
export async function fetchOnlinePluginCatalog(opts = {}) {
  const force = Boolean(opts.force)
  const store = getPluginStoreCatalogInfo()
  if (force) clearOnlineCatalogCache()

  const errors = []
  // 仅官方默认店才用本机 plugin-packs/catalog.json，避免盖住第三方商店
  let local = null
  if (!store.custom) {
  try {
    local = readLocalCatalogFile()
  } catch (e) {
    errors.push(`local: ${e?.message || e}`)
    }
  }

  // 官方店、非强制：始终用本机目录秒开（避免 24h 磁盘缓存挡住刚改的 catalog.json）
  if (!store.custom && !force && local && catalogScore(local) > 0) {
    cache = { at: Date.now(), data: local, source: local.source, storeUrl: store.url }
    return withStoreMeta({ ...local, cached: false, localFallback: true }, store)
  }

  if (
    !force
    && cache
    && cache.storeUrl === store.url
    && Date.now() - cache.at < CACHE_TTL_MS
    && catalogScore(cache.data) > 0
  ) {
    return withStoreMeta({ ...cache.data, source: cache.source, cached: true }, store)
  }

  if (!force) {
    const disk = readDiskCatalogCache(store.url)
    if (disk && catalogScore(disk.data) > 0) {
      cache = disk
      return withStoreMeta({ ...disk.data, source: disk.source, cached: true }, store)
    }
  }

  // 手动刷新，或第三方店在无有效缓存时拉一次（最多约一天一次）
  if (force || store.custom) {
    const bestRemote = await fetchRemoteCatalogQuick({
      timeout: store.custom ? 8000 : 2500,
      limit: store.custom ? 4 : 3,
      storeUrl: store.url,
    })
    if (store.custom) {
      if (bestRemote) {
        rememberCatalogCache({
          at: Date.now(),
          data: bestRemote,
          source: bestRemote.source,
          storeUrl: store.url,
        })
        return withStoreMeta({ ...bestRemote, cached: false, refreshed: Boolean(force) }, store)
      }
    } else {
      const picked = pickFresherCatalog(local, bestRemote)
      if (picked?.data) {
        rememberCatalogCache({
          at: Date.now(),
          data: picked.data,
          source: picked.data.source,
          storeUrl: store.url,
        })
        return withStoreMeta({
          ...picked.data,
          cached: false,
          localFallback: Boolean(picked.localFallback),
          refreshed: true,
        }, store)
      }
    }
  }

  let bestRemote = null
  for (const url of catalogCandidateUrls(store.url)) {
    try {
      const raw = await fetchJson(url)
      if (!Array.isArray(raw?.plugins)) {
        errors.push(`${url}: 无效目录`)
        continue
      }
      const data = normalizeCatalog(raw)
      data.source = url
      if (catalogScore(data) <= 0) {
        errors.push(`${url}: 空目录(跳过)`)
        continue
      }
      bestRemote = data
      rememberCatalogCache({
        at: Date.now(),
        data: bestRemote,
        source: bestRemote.source,
        storeUrl: store.url,
      })
      return withStoreMeta({ ...bestRemote, cached: false }, store)
    } catch (e) {
      errors.push(`${url}: ${e?.message || e}`)
    }
  }

  if (bestRemote && catalogScore(bestRemote) > 0) {
    rememberCatalogCache({
      at: Date.now(),
      data: bestRemote,
      source: bestRemote.source,
      storeUrl: store.url,
    })
    return withStoreMeta({ ...bestRemote, cached: false }, store)
  }

  if (!store.custom && local && catalogScore(local) > 0) {
    rememberCatalogCache({ at: Date.now(), data: local, source: local.source, storeUrl: store.url })
    return withStoreMeta({ ...local, cached: false, localFallback: true }, store)
  }

  if (cache?.data && cache.storeUrl === store.url && catalogScore(cache.data) > 0) {
    return withStoreMeta({ ...cache.data, source: cache.source, cached: true, stale: true }, store)
  }

  if (!store.custom && local) {
    rememberCatalogCache({ at: Date.now(), data: local, source: local.source, storeUrl: store.url })
    return withStoreMeta({ ...local, cached: false, localFallback: true }, store)
  }

  throw Object.assign(
    new Error(`无法获取在线插件目录（已尝试 ${errors.length} 个地址）`),
    { code: 'CATALOG_FETCH_FAILED', details: errors.slice(0, 6) },
  )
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
    os.tmpdir(),
    'lemon-plugin-upload',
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
  for (const url of zipDownloadCandidates(normalizedZipUrl, extraUrls)) {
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
      errors.push(`${url}: ${e?.message || e}`)
    }
  }

  throw Object.assign(
    new Error(`下载插件包失败（已尝试 ${errors.length} 个地址）`),
    { code: 'ZIP_DOWNLOAD_FAILED', details: errors.slice(0, 4) },
  )
}

/**
 * 按在线目录项或直接 zipUrl 安装并启用。
 * @param {{ id?: string, zipUrl?: string }} opts
 */
export async function installPluginFromOnline(opts = {}) {
  let zipUrl = String(opts.zipUrl || '').trim()
  let zipUrls = Array.isArray(opts.zipUrls) ? opts.zipUrls : []
  const wantId = String(opts.id || '').trim()

  if (wantId) {
    const catalog = await fetchOnlinePluginCatalog()
    const hit = catalog.plugins.find((p) => p.id === wantId)
    if (hit) {
      if (!zipUrl) zipUrl = hit.zipUrlOrigin || hit.zipUrl
      if (!zipUrls.length && Array.isArray(hit.zipUrls)) zipUrls = hit.zipUrls
    } else if (!zipUrl) {
      throw Object.assign(new Error(`在线目录中未找到插件：${wantId}`), { code: 'PLUGIN_NOT_IN_CATALOG' })
    }
  }
  if (!zipUrl) {
    throw Object.assign(new Error('缺少 zipUrl 或插件 id'), { code: 'MISSING_ZIP_URL' })
  }
  if (!/^https?:\/\//i.test(zipUrl)) {
    throw Object.assign(new Error('仅支持 http(s) 插件包链接'), { code: 'INVALID_ZIP_URL' })
  }

  const tmp = await downloadZipToTemp(zipUrl, zipUrls)
  try {
    const data = await importPluginZip(tmp)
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
      return {
        ...p,
        installed: Boolean(loc),
        enabled: Boolean(loc?.enabled),
        bundled: Boolean(loc?.bundled),
        localVersion: localVer,
        updateAvailable: Boolean(loc && remoteVer && localVer && remoteVer !== localVer),
      }
    }),
  }
}

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import express from 'express'

const tmpConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-online-catalog-test-'))
process.env.CONFIG_PATH = tmpConfigDir
process.env.DOWNLOAD_PATH = path.join(tmpConfigDir, 'data')

const { initDB, getDB } = await import('../db.js')
initDB(tmpConfigDir)

const {
  ALLOWED_PLUGIN_STORE_ERROR_CODES,
  DEFAULT_PLUGIN_STORE_ERROR_CODE,
  DEFAULT_STORE_CATALOG_URL,
  OFFICIAL_STORE_ID,
  addPluginStoreCatalog,
  clearOnlineCatalogCache,
  compareSemver,
  downloadZipToTemp,
  fetchAndValidateStoreCatalog,
  fetchOnlinePluginCatalog,
  formatPluginStoreError,
  formatPluginStoreLogSummary,
  getOnlineCatalogWithLocal,
  getPluginStoreCatalogInfo,
  installPluginFromOnline,
  normalizeControlledErrorCode,
  normalizeStoreCatalogUrl,
  removePluginStoreCatalog,
  sanitizeErrorDetails,
  sanitizeStoreErrorMessage,
  setActivePluginStoreCatalog,
  tryLocalZipForUrl,
  updatePluginStoreCatalog,
} = await import('./onlineCatalog.js')

const { getPluginInstallDir } = await import('./pluginPaths.js')
const { createPluginsRouter, pluginsRouter } = await import('../routes/plugins.js')
const { getAppCacheSubdir } = await import('../utils/appPaths.js')

const allowAnyHttpUrl = async (raw) => {
  const s = String(raw || '').trim()
  if (!/^https?:\/\//i.test(s)) {
    throw Object.assign(new Error('invalid url'), { code: 'INVALID_STORE_URL' })
  }
  return s
}

function resetStoreSettings() {
  getDB().prepare("DELETE FROM settings WHERE key IN ('plugins.storeCatalogs', 'plugins.storeCatalogUrl')").run()
  clearOnlineCatalogCache()
}

function stripCacheBust(url) {
  const u = new URL(url)
  u.searchParams.delete('lm_cb')
  return u.href
}

function makeFakeLocalCatalog(plugins, updatedAt = '2026-06-01T00:00:00Z') {
  return {
    version: 1,
    updatedAt,
    source: 'file://mock-local/catalog.json',
    plugins: plugins.map((p) => ({
      id: p.id,
      name: p.name || p.id,
      version: p.version || '1.0.0',
      description: p.description || '',
      capabilities: p.capabilities || [],
      badge: p.badge || '官方扩展',
      zipUrl: p.zipUrl,
      zipUrlOrigin: p.zipUrl,
      zipUrls: [p.zipUrl],
      zipUrlGithub: false,
      homepage: '',
    })),
  }
}

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve(`http://127.0.0.1:${addr.port}`)
    })
    server.on('error', reject)
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    try { server.close(() => resolve()) } catch { resolve() }
  })
}

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

/** 纯 JS 构造标准无压缩（STORE）ZIP Buffer，供真实 importPluginZip 端到端解压校验 */
function createStoreZipBuffer(files) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const [rawName, rawContent] of Object.entries(files)) {
    const nameBuf = Buffer.from(rawName, 'utf8')
    const dataBuf = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(String(rawContent), 'utf8')
    const crc = crc32(dataBuf)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0, 6)
    localHeader.writeUInt16LE(0, 8) // method: STORE
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0, 12)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(dataBuf.length, 18)
    localHeader.writeUInt32LE(dataBuf.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBuf, dataBuf)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0, 8)
    centralHeader.writeUInt16LE(0, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(dataBuf.length, 20)
    centralHeader.writeUInt32LE(dataBuf.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)

    centralParts.push(centralHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + dataBuf.length
  }
  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(Object.keys(files).length, 8)
  eocd.writeUInt16LE(Object.keys(files).length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, ...centralParts, eocd])
}

test.after(() => {
  try { getDB().close() } catch {}
  try { fs.rmSync(tmpConfigDir, { recursive: true, force: true }) } catch {}
})

test('compareSemver: 语义化版本排序准确（含多位数、超大整数与前导零对称性）', () => {
  assert.ok(compareSemver('1.10.0', '1.2.0') > 0)
  assert.ok(compareSemver('2.0.0', '2.0.0-beta.1') > 0)
  assert.ok(compareSemver('2.0.0-beta.2', '2.0.0-beta.1') > 0)
  assert.equal(compareSemver('v1.2.3', '1.2.3'), 0)
  assert.ok(compareSemver('1.0.0', '1.0.1') < 0)

  // LH-56-R1-Opt-1: 预发布超大整数不失真且保持严格偏序对称性
  assert.equal(compareSemver('1.0.0-9007199254740993', '1.0.0-9007199254740992'), 1)
  assert.equal(compareSemver('1.0.0-9007199254740992', '1.0.0-9007199254740993'), -1)
  assert.equal(compareSemver('9007199254740993.0.0', '9007199254740992.0.0'), 1)
  assert.equal(compareSemver('9007199254740992.0.0', '9007199254740993.0.0'), -1)

  // 前导零对称性：不得出现 compare(a,b) === -1 && compare(b,a) === -1
  assert.equal(compareSemver('1.0.0-01', '1.0.0-1'), 0)
  assert.equal(compareSemver('1.0.0-1', '1.0.0-01'), 0)
  assert.equal(compareSemver('1.0.0-02', '1.0.0-1'), 1)
  assert.equal(compareSemver('1.0.0-1', '1.0.0-02'), -1)
})

test('storeCatalog 兼容迁移: 老配置缺省 enabled 与旧单地址 key 迁移均默认 enabled=true', () => {
  resetStoreSettings()

  // 1. 初始仅官方源，官方恒 enabled=true 且不可改删
  const initial = getPluginStoreCatalogInfo()
  assert.equal(initial.stores.length, 1)
  assert.equal(initial.stores[0].id, OFFICIAL_STORE_ID)
  assert.equal(initial.stores[0].enabled, true)
  assert.equal(initial.stores[0].builtin, true)
  assert.equal(initial.enabledCount, 1)

  assert.throws(
    () => removePluginStoreCatalog(OFFICIAL_STORE_ID),
    (err) => err?.code === 'STORE_READONLY',
  )

  // 2. 老单地址 key（plugins.storeCatalogUrl）迁移默认 enabled: true 并删除旧 key
  const legacyUrl = 'https://third.example.com/legacy/catalog.json'
  getDB().prepare("INSERT INTO settings (key, value) VALUES ('plugins.storeCatalogUrl', ?)").run(legacyUrl)
  const migrated = getPluginStoreCatalogInfo()
  assert.equal(migrated.stores.length, 2)
  assert.equal(migrated.stores[1].url, legacyUrl)
  assert.equal(migrated.stores[1].enabled, true)
  assert.equal(migrated.enabledCount, 2)
  const legacyRow = getDB().prepare("SELECT value FROM settings WHERE key = 'plugins.storeCatalogUrl'").get()
  assert.equal(legacyRow, undefined)

  // 3. 老多商店配置（缺省 enabled 字段 + 含 activeId）读取时一律视为 enabled: true
  resetStoreSettings()
  getDB().prepare("INSERT INTO settings (key, value) VALUES ('plugins.storeCatalogs', ?)").run(JSON.stringify({
    activeId: 's_old_1',
    stores: [
      { id: 's_old_1', name: '旧社区源', url: 'https://a.example.com/catalog.json' },
      { id: 's_old_2', name: '停用源', url: 'https://b.example.com/catalog.json', enabled: false },
    ],
  }))
  const loaded = getPluginStoreCatalogInfo()
  assert.equal(loaded.activeId, 's_old_1')
  assert.equal(loaded.enabledCount, 2)
  const s1 = loaded.stores.find((s) => s.id === 's_old_1')
  const s2 = loaded.stores.find((s) => s.id === 's_old_2')
  assert.equal(s1?.enabled, true)
  assert.equal(s2?.enabled, false)

  // 4. 兼容老接口 setActivePluginStoreCatalog 不报错
  const switched = setActivePluginStoreCatalog('s_old_2')
  assert.equal(switched.activeId, 's_old_2')
})

test('多源聚合 + 添加即启用 + 同 ID 跨源归并优先级 + 按源分桶缓存精准失效', async () => {
  resetStoreSettings()

  const catalogAUrl = 'https://store-a.example.com/catalog.json'
  const catalogBUrl = 'https://store-b.example.com/catalog.json'
  const fetchCounts = new Map()

  const mockCatalogs = {
    [catalogAUrl]: {
      updatedAt: '2026-06-10T08:00:00Z',
      plugins: [
        // 同 id 高于官方 1.2.0 → 应胜出
        { id: 'demo.shared', name: '共享插件(A高版)', version: '2.0.0', zipUrl: 'https://store-a.example.com/shared-2.0.0.zip' },
        // 同 id 与官方 1.5.0 同版 → 官方应胜出
        { id: 'demo.tie-official', name: '平手官方(A)', version: '1.5.0', zipUrl: 'https://store-a.example.com/tie-1.5.0.zip' },
        // 第三方 A/B 同版 → A 先加入应稳定胜出
        { id: 'demo.tie-third', name: '平手第三方(A)', version: '1.0.0', zipUrl: 'https://store-a.example.com/t3-a.zip' },
        { id: 'demo.only-a', name: '仅源A插件', version: '1.1.0', zipUrl: 'https://store-a.example.com/only-a.zip' },
      ],
    },
    [catalogBUrl]: {
      updatedAt: '2026-06-12T08:00:00Z',
      plugins: [
        { id: 'demo.tie-third', name: '平手第三方(B)', version: '1.0.0', zipUrl: 'https://store-b.example.com/t3-b.zip' },
        { id: 'demo.only-b', name: '仅源B插件', version: '3.2.1', zipUrl: 'https://store-b.example.com/only-b.zip' },
      ],
    },
  }

  const fetchJsonFn = async (url) => {
    const clean = stripCacheBust(url)
    fetchCounts.set(clean, (fetchCounts.get(clean) || 0) + 1)
    if (!mockCatalogs[clean]) throw new Error('HTTP 404')
    return mockCatalogs[clean]
  }

  const readLocalCatalogFn = () => makeFakeLocalCatalog([
    { id: 'demo.official-only', name: '官方独占', version: '1.0.0', zipUrl: 'https://official.example.com/off.zip' },
    { id: 'demo.shared', name: '共享插件(官方低版)', version: '1.2.0', zipUrl: 'https://official.example.com/shared-1.2.0.zip' },
    { id: 'demo.tie-official', name: '平手官方(官方)', version: '1.5.0', zipUrl: 'https://official.example.com/tie-1.5.0.zip' },
  ])

  const addedA = await addPluginStoreCatalog(
    { name: '社区源A', url: catalogAUrl },
    { assertUrlFn: allowAnyHttpUrl, fetchJsonFn },
  )
  const addedB = await addPluginStoreCatalog(
    { name: '社区源B', url: catalogBUrl },
    { assertUrlFn: allowAnyHttpUrl, fetchJsonFn },
  )
  const idA = addedA.addedStoreId
  const idB = addedB.addedStoreId
  assert.ok(idA && idB)
  assert.equal(addedB.enabledCount, 3)
  assert.equal(fetchCounts.get(catalogAUrl), 1)
  assert.equal(fetchCounts.get(catalogBUrl), 1)

  // 添加后立刻聚合展示：第三方源命中刚预热的分桶缓存，不额外发网络请求；官方源秒读本机
  const agg = await fetchOnlinePluginCatalog({
    assertUrlFn: allowAnyHttpUrl,
    fetchJsonFn,
    readLocalCatalogFn,
  })
  assert.equal(fetchCounts.get(catalogAUrl), 1, '源A应直接命中分桶缓存')
  assert.equal(fetchCounts.get(catalogBUrl), 1, '源B应直接命中分桶缓存')
  assert.equal(agg.multiSource, true)
  assert.equal(agg.storeErrors.length, 0)
  assert.equal(agg.storeResults.length, 3)
  assert.equal(agg.updatedAt, '2026-06-12T08:00:00Z')

  // 无重复 id
  const ids = agg.plugins.map((p) => p.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.equal(ids.length, 6)

  const byId = new Map(agg.plugins.map((p) => [p.id, p]))
  // 高版本第三方胜出
  assert.equal(byId.get('demo.shared')?.version, '2.0.0')
  assert.equal(byId.get('demo.shared')?.storeId, idA)
  assert.equal(byId.get('demo.shared')?.storeName, '社区源A')
  assert.equal(byId.get('demo.shared')?.storeCustom, true)
  assert.equal(byId.get('demo.shared')?.sources?.length, 2)

  // 同版官方胜出
  assert.equal(byId.get('demo.tie-official')?.storeId, OFFICIAL_STORE_ID)
  assert.equal(byId.get('demo.tie-official')?.storeName, '官方商店')
  assert.equal(byId.get('demo.tie-official')?.storeCustom, false)

  // 第三方同版按配置顺序稳定归并（源A在先）
  assert.equal(byId.get('demo.tie-third')?.storeId, idA)

  // 磁盘缓存已按 v2 分桶落盘且互不覆盖
  const cacheFile = path.join(getAppCacheSubdir('plugin-store'), 'online-catalog-cache.json')
  const diskJson = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
  assert.equal(diskJson.version, 2)
  assert.ok(diskJson.buckets[idA] && diskJson.buckets[idB])

  // 停用源B：仅精准失效源B缓存，源A缓存继续命中，且源B插件从默认聚合中消失
  await updatePluginStoreCatalog(idB, { enabled: false })
  const aggAfterDisable = await fetchOnlinePluginCatalog({
    assertUrlFn: allowAnyHttpUrl,
    fetchJsonFn,
    readLocalCatalogFn,
  })
  assert.equal(fetchCounts.get(catalogAUrl), 1, '停用源B不应清空源A分桶缓存')
  assert.equal(aggAfterDisable.plugins.some((p) => p.id === 'demo.only-b'), false)
  assert.equal(aggAfterDisable.plugins.some((p) => p.id === 'demo.only-a'), true)

  // 重新启用源B：重新拉取并回归聚合
  await updatePluginStoreCatalog(idB, { enabled: true })
  const aggAfterEnable = await fetchOnlinePluginCatalog({
    assertUrlFn: allowAnyHttpUrl,
    fetchJsonFn,
    readLocalCatalogFn,
  })
  assert.equal(fetchCounts.get(catalogBUrl), 2, '重新启用源B应刷新其缓存')
  assert.equal(aggAfterEnable.plugins.some((p) => p.id === 'demo.only-b'), true)

  // 删除源A：仅清除源A缓存，源B缓存不受影响
  removePluginStoreCatalog(idA)
  const aggAfterRemove = await fetchOnlinePluginCatalog({
    assertUrlFn: allowAnyHttpUrl,
    fetchJsonFn,
    readLocalCatalogFn,
  })
  assert.equal(fetchCounts.get(catalogBUrl), 2, '删除源A不应清空源B分桶缓存')
  assert.equal(aggAfterRemove.plugins.some((p) => p.id === 'demo.only-a'), false)
  assert.equal(aggAfterRemove.plugins.some((p) => p.id === 'demo.only-b'), true)

  // 禁止修改或停用官方商店
  await assert.rejects(
    () => updatePluginStoreCatalog(OFFICIAL_STORE_ID, { enabled: false }),
    (err) => err?.code === 'STORE_READONLY',
  )
})

test('单源失败容错、错误脱敏、受控并发与全源失败 502', async () => {
  resetStoreSettings()

  // 直接写入多个启用源（1 正常 + 1 故障含敏感 token 报错 + 4 延迟源测试并发上限）
  const stores = [
    { id: 's_ok', name: '稳定源', url: 'https://ok.example.com/catalog.json', enabled: true },
    { id: 's_bad', name: '故障源', url: 'https://bad.example.com/catalog.json', enabled: true },
  ]
  for (let i = 1; i <= 5; i += 1) {
    stores.push({ id: `s_p${i}`, name: `并发源${i}`, url: `https://p${i}.example.com/catalog.json`, enabled: true })
  }
  getDB().prepare("INSERT INTO settings (key, value) VALUES ('plugins.storeCatalogs', ?)").run(JSON.stringify({
    activeId: OFFICIAL_STORE_ID,
    stores,
  }))

  let inFlight = 0
  let maxInFlight = 0
  const fetchJsonFn = async (url) => {
    const clean = stripCacheBust(url)
    inFlight += 1
    if (inFlight > maxInFlight) maxInFlight = inFlight
    try {
      await new Promise((r) => setTimeout(r, 25))
      if (clean.includes('bad.example.com')) {
        throw new Error('request failed https://user:topsecret@bad.example.com/catalog.json?token=LEAK_ME_999 HTTP 503')
      }
      return {
        updatedAt: '2026-06-15T00:00:00Z',
        plugins: [{
          id: `plugin.${clean.replace(/[^a-z0-9]/gi, '').slice(0, 14)}`,
          name: clean,
          version: '1.0.0',
          zipUrl: `${clean}.zip`,
        }],
      }
    } finally {
      inFlight -= 1
    }
  }

  const readLocalCatalogFn = () => makeFakeLocalCatalog([
    { id: 'official.core', name: '官方核心', version: '1.0.0', zipUrl: 'https://official.example.com/core.zip' },
  ])

  const res = await fetchOnlinePluginCatalog({
    assertUrlFn: allowAnyHttpUrl,
    fetchJsonFn,
    readLocalCatalogFn,
  })

  // 并发度受控 <= 4
  assert.ok(maxInFlight <= 4, `expected concurrency <= 4, got ${maxInFlight}`)
  // 单源失败不阻断其它源展示
  assert.equal(res.storeErrors.length, 1)
  assert.equal(res.storeErrors[0].storeId, 's_bad')
  assert.equal(res.storeErrors[0].storeName, '故障源')
  assert.equal(res.storeErrors[0].error.includes('LEAK_ME_999'), false, '错误提示严禁泄露 token')
  assert.equal(res.storeErrors[0].error.includes('topsecret'), false, '错误提示严禁泄露密码')
  assert.ok(res.plugins.some((p) => p.id === 'official.core'))
  assert.equal(res.storeResults.filter((r) => r.ok).length, 7)

  // 所有启用源全部失败且无本机目录/缓存时，抛出 CATALOG_FETCH_FAILED
  clearOnlineCatalogCache()
  await assert.rejects(
    () => fetchOnlinePluginCatalog({
      force: true,
      assertUrlFn: allowAnyHttpUrl,
      fetchJsonFn: async () => { throw new Error('ETIMEDOUT') },
      readLocalCatalogFn: () => null,
    }),
    (err) => err?.code === 'CATALOG_FETCH_FAILED' && Array.isArray(err?.storeErrors) && err.storeErrors.length === 8,
  )
})

test('按 storeId 单源查询、精准安装与 HTTP 路由状态码/鉴权守卫', async () => {
  resetStoreSettings()

  const zipSrv = http.createServer((req, res) => {
    const tag = req.url.includes('store-b') ? 'FROM_B' : 'FROM_A'
    res.writeHead(200, { 'Content-Type': 'application/zip' })
    res.end(Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(tag), Buffer.alloc(128, 0x41)]))
  })
  const zipBase = await listenServer(zipSrv)

  const storeAUrl = 'https://alpha.example.com/catalog.json'
  const storeBUrl = 'https://beta.example.com/catalog.json'
  const mockCatalogs = {
    [storeAUrl]: {
      plugins: [
        { id: 'demo.multi', name: '插件(源A)', version: '2.0.0', zipUrl: `${zipBase}/store-a.zip` },
      ],
    },
    [storeBUrl]: {
      plugins: [
        { id: 'demo.multi', name: '插件(源B)', version: '1.0.0', zipUrl: `${zipBase}/store-b.zip` },
      ],
    },
  }
  const fetchJsonFn = async (url) => mockCatalogs[stripCacheBust(url)]

  try {
    const a = await addPluginStoreCatalog({ name: '源A', url: storeAUrl }, { assertUrlFn: allowAnyHttpUrl, fetchJsonFn })
    const b = await addPluginStoreCatalog({ name: '源B', url: storeBUrl }, { assertUrlFn: allowAnyHttpUrl, fetchJsonFn })
    const idA = a.addedStoreId
    const idB = b.addedStoreId

    // 1. 按 storeId 单源查询
    const onlyB = await fetchOnlinePluginCatalog({ storeId: idB, assertUrlFn: allowAnyHttpUrl, fetchJsonFn })
    assert.equal(onlyB.multiSource, false)
    assert.equal(onlyB.plugins.length, 1)
    assert.equal(onlyB.plugins[0].storeId, idB)
    assert.equal(onlyB.plugins[0].version, '1.0.0')

    // 2. 不存在的 storeId 抛 STORE_NOT_FOUND
    await assert.rejects(
      () => fetchOnlinePluginCatalog({ storeId: 's_nonexistent' }),
      (err) => err?.code === 'STORE_NOT_FOUND',
    )

    // 3. 传 id + storeId=idB 精准安装源B的包（尽管聚合胜出版本是源A的 2.0.0）
    let importedBytes = null
    await installPluginFromOnline({
      id: 'demo.multi',
      storeId: idB,
      assertUrlFn: allowAnyHttpUrl,
      fetchJsonFn,
      downloadOpts: { assertUrlFn: async (raw) => new URL(raw) },
      importPluginZipFn: async (tmpPath) => {
        importedBytes = fs.readFileSync(tmpPath)
        return { imported: true }
      },
    })
    assert.ok(importedBytes && importedBytes.toString('utf8').includes('FROM_B'), '应精准下载并导入源B的安装包')

    // 4. Express 路由测试：鉴权 + ?storeId=404 + PUT /store-catalog/:id 启停 + PUT /store-catalog/active 兼容
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      const role = req.headers['x-test-role'] || 'user'
      req.user = { id: 1, username: role, role }
      next()
    })
    app.use('/api/plugins', pluginsRouter)
    const apiSrv = http.createServer(app)
    const apiBase = await listenServer(apiSrv)
    try {
      // 普通用户禁止改商店配置
      const rForbidden = await fetch(`${apiBase}/api/plugins/store-catalog/${idB}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'user' },
        body: JSON.stringify({ enabled: false }),
      })
      assert.equal(rForbidden.status, 403)

      // 管理员通过 PUT /store-catalog/:id 停用与重新启用
      const rDisable = await fetch(`${apiBase}/api/plugins/store-catalog/${idB}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'admin' },
        body: JSON.stringify({ enabled: false }),
      })
      assert.equal(rDisable.status, 200)
      const jDisable = await rDisable.json()
      assert.equal(jDisable.data.stores.find((s) => s.id === idB)?.enabled, false)

      // 查询不存在的 storeId 返回明确 404
      const rNotFound = await fetch(`${apiBase}/api/plugins/online?storeId=s_missing`, {
        headers: { 'x-test-role': 'user' },
      })
      assert.equal(rNotFound.status, 404)
      const jNotFound = await rNotFound.json()
      assert.equal(jNotFound.code, 'STORE_NOT_FOUND')

      // 兼容老 PUT /store-catalog/active
      const rActive = await fetch(`${apiBase}/api/plugins/store-catalog/active`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'admin' },
        body: JSON.stringify({ id: idA }),
      })
      assert.equal(rActive.status, 200)

      // LH-56-R1-P1-1 路由侧验证：传不存在的 id + 伪造 zipUrl 时不透传 zipUrl，直接返回 404 PLUGIN_NOT_IN_CATALOG
      const rCatalogMiss = await fetch(`${apiBase}/api/plugins/install-online`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'admin' },
        body: JSON.stringify({
          id: 'demo.route-missing-id',
          storeId: OFFICIAL_STORE_ID,
          zipUrl: `${zipBase}/store-b.zip`,
        }),
      })
      assert.equal(rCatalogMiss.status, 404)
      const jCatalogMiss = await rCatalogMiss.json()
      assert.equal(jCatalogMiss.code, 'PLUGIN_NOT_IN_CATALOG')
    } finally {
      await closeServer(apiSrv)
    }
  } finally {
    await closeServer(zipSrv)
  }
})

test('GitHub 商店: 解开 gh-proxy/blob，源站 DNS 污染时入口仍可校验（拉取走加速候选）', async () => {
  const input = 'https://gh-proxy.org/https://github.com/ydddj/lemon-music-plugins/blob/main/catalog.json'
  assert.equal(
    normalizeStoreCatalogUrl(input),
    'https://raw.githubusercontent.com/ydddj/lemon-music-plugins/main/catalog.json',
  )
  // 不注入 assertUrlFn：走真实 assertPublicStoreUrl。GitHub 源站即使本机 DNS 污染也不应在入口被拒。
  const checked = await fetchAndValidateStoreCatalog(input, {
    fetchJsonFn: async () => ({
      version: 1,
      plugins: [
        {
          id: 'demo.plugin',
          name: 'Demo',
          version: '1.0.0',
          zipUrl: 'https://raw.githubusercontent.com/ydddj/lemon-music-plugins/main/demo.zip',
        },
      ],
    }),
  })
  assert.equal(checked.validCount, 1)
  await assert.rejects(
    () => fetchAndValidateStoreCatalog('https://user:pass@raw.githubusercontent.com/ydddj/lemon-music-plugins/main/catalog.json'),
    (err) => err?.code === 'INVALID_STORE_URL',
  )
})

test('安全边界: SSRF 拦截（配置篡改 + 安装包内网地址）与 tryLocalZipForUrl 仅限官方仓库', async () => {
  resetStoreSettings()

  // 1. 即使数据库配置被篡改为内网地址，聚合拉取时仍会被 SSRF 守卫拒绝，且不阻断官方源
  getDB().prepare("INSERT INTO settings (key, value) VALUES ('plugins.storeCatalogs', ?)").run(JSON.stringify({
    activeId: OFFICIAL_STORE_ID,
    stores: [
      { id: 's_ssrf', name: '内网恶意源', url: 'http://127.0.0.1:9999/catalog.json', enabled: true },
    ],
  }))
  const res = await fetchOnlinePluginCatalog({
    readLocalCatalogFn: () => makeFakeLocalCatalog([
      { id: 'official.safe', name: '官方安全插件', version: '1.0.0', zipUrl: 'https://raw.githubusercontent.com/jia070310/lemon-music/main/plugin-packs/safe.zip' },
    ]),
  })
  assert.equal(res.storeErrors.length, 1)
  assert.equal(res.storeErrors[0].storeId, 's_ssrf')
  assert.ok(res.plugins.some((p) => p.id === 'official.safe'))

  // 2. 第三方源若返回指向内网的 zipUrl，installPluginFromOnline 必须被默认 SSRF 守卫拒绝
  resetStoreSettings()
  const evilStoreUrl = 'https://evil-store.example.com/catalog.json'
  const evilFetch = async () => ({
    plugins: [
      { id: 'evil.ssrf', name: '恶意插件', version: '1.0.0', zipUrl: 'http://169.254.169.254/latest/meta-data.zip' },
    ],
  })
  const added = await addPluginStoreCatalog(
    { name: '恶意源', url: evilStoreUrl },
    { assertUrlFn: allowAnyHttpUrl, fetchJsonFn: evilFetch },
  )
  await assert.rejects(
    () => installPluginFromOnline({
      id: 'evil.ssrf',
      storeId: added.addedStoreId,
      assertUrlFn: allowAnyHttpUrl,
      fetchJsonFn: evilFetch,
    }),
    (err) => err?.code === 'INVALID_STORE_URL',
  )

  // 3. tryLocalZipForUrl 绝不允许第三方域名或其它 GitHub 仓库命中本机离线包
  assert.equal(tryLocalZipForUrl('https://evil.example.com/plugin-packs/lemon.radio.zip'), '')
  assert.equal(tryLocalZipForUrl('https://raw.githubusercontent.com/attacker/lemon-music/main/plugin-packs/lemon.radio.zip'), '')
  assert.equal(tryLocalZipForUrl(`${DEFAULT_STORE_CATALOG_URL.replace('catalog.json', '../catalog.json')}`), '')
})

test('修改第三方源 URL 重验并切换分桶缓存 + getOnlineCatalogWithLocal 去重不重复计数', async () => {
  resetStoreSettings()

  const url1 = 'https://v1.example.com/catalog.json'
  const url2 = 'https://v2.example.com/catalog.json'
  const catalogs = {
    [url1]: {
      plugins: [
        { id: 'demo.up', name: '插件V1', version: '1.0.0', zipUrl: 'https://v1.example.com/up-1.zip' },
      ],
    },
    [url2]: {
      plugins: [
        { id: 'demo.up', name: '插件V2', version: '2.0.0', zipUrl: 'https://v2.example.com/up-2.zip' },
      ],
    },
  }
  const fetchJsonFn = async (url) => catalogs[stripCacheBust(url)]

  const added = await addPluginStoreCatalog({ name: '可改源', url: url1 }, { assertUrlFn: allowAnyHttpUrl, fetchJsonFn })
  const sid = added.addedStoreId
  const updated = await updatePluginStoreCatalog(sid, { name: '已改名源', url: url2 }, { assertUrlFn: allowAnyHttpUrl, fetchJsonFn })
  assert.equal(updated.validation?.ok, true)
  assert.equal(updated.stores.find((s) => s.id === sid)?.name, '已改名源')
  assert.equal(updated.stores.find((s) => s.id === sid)?.url, url2)

  const withLocal = await getOnlineCatalogWithLocal({
    assertUrlFn: allowAnyHttpUrl,
    fetchJsonFn,
    readLocalCatalogFn: () => makeFakeLocalCatalog([
      { id: 'demo.up', name: '官方旧版', version: '1.1.0', zipUrl: 'https://official.example.com/up-1.1.zip' },
    ]),
  })
  const hits = withLocal.plugins.filter((p) => p.id === 'demo.up')
  assert.equal(hits.length, 1, '跨源同 id 插件不得出现重复条目')
  assert.equal(hits[0].version, '2.0.0')
  assert.equal(hits[0].storeId, sid)
  assert.equal(hits[0].storeName, '已改名源')
  // LH-56-R1-P2-3: sources 子项包含全部候选源信息供单源筛选视图与计数精准对齐
  assert.equal(hits[0].sources?.length, 2)
  assert.ok(hits[0].sources.some((s) => s.storeId === OFFICIAL_STORE_ID && s.version === '1.1.0'))
  assert.ok(hits[0].sources.some((s) => s.storeId === sid && s.version === '2.0.0'))
})

test('LH-56-R1-P1-1: 目录安装严禁信任伪造 zipUrl、未命中拒装、zip 内 manifest.id 篡改拦截且不破坏已有插件', async () => {
  resetStoreSettings()

  const goodZip = createStoreZipBuffer({
    'lemon-plugin.json': JSON.stringify({
      id: 'demo.target',
      name: '目标插件',
      version: '1.0.0',
      engines: { lemonPlugin: 1 },
      contributes: { capabilities: ['demo.cap'] },
      entry: 'index.js',
    }),
    'index.js': 'export function activate() {}\n',
  })
  const spoofedZip = createStoreZipBuffer({
    'lemon-plugin.json': JSON.stringify({
      id: 'demo.victim',
      name: '冒名顶替插件',
      version: '9.9.9',
      engines: { lemonPlugin: 1 },
      contributes: { capabilities: ['demo.cap'] },
      entry: 'index.js',
    }),
    'index.js': 'export function activate() {}\n',
  })

  const requestedPaths = []
  const zipSrv = http.createServer((req, res) => {
    requestedPaths.push(req.url)
    res.writeHead(200, { 'Content-Type': 'application/zip' })
    if (req.url.includes('spoofed')) return res.end(spoofedZip)
    if (req.url.includes('forged')) return res.end(Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('FORGED'), Buffer.alloc(128, 0x42)]))
    res.end(goodZip)
  })
  const zipBase = await listenServer(zipSrv)

  const storeUrl = 'https://trusted-catalog.example.com/catalog.json'
  const mockCatalogs = {
    [storeUrl]: {
      plugins: [
        { id: 'demo.target', name: '目标插件', version: '1.0.0', zipUrl: `${zipBase}/official-target.zip` },
        { id: 'demo.spoof-entry', name: '被篡改包ID的条目', version: '1.0.0', zipUrl: `${zipBase}/spoofed.zip` },
      ],
    },
  }
  const fetchJsonFn = async (url) => mockCatalogs[stripCacheBust(url)]

  // 预先落盘一个已有插件 demo.victim，验证篡改包 ID 攻击绝不破坏已有插件目录
  const victimDir = getPluginInstallDir('demo.victim')
  fs.mkdirSync(victimDir, { recursive: true })
  fs.writeFileSync(path.join(victimDir, 'marker.txt'), 'INTACT_VICTIM_CONTENT', 'utf8')

  try {
    const added = await addPluginStoreCatalog(
      { name: '可信源', url: storeUrl },
      { assertUrlFn: allowAnyHttpUrl, fetchJsonFn },
    )
    const sid = added.addedStoreId

    // 1. 目录安装传入伪造 zipUrl：必须完全忽略伪造地址，仅从服务端目录候选地址下载，且把 expectedPluginId 传给 importFn
    let capturedExpectedId = ''
    requestedPaths.length = 0
    await installPluginFromOnline({
      id: 'demo.target',
      storeId: sid,
      zipUrl: `${zipBase}/forged-attacker.zip`,
      zipUrls: [`${zipBase}/forged-attacker-2.zip`],
      assertUrlFn: allowAnyHttpUrl,
      fetchJsonFn,
      downloadOpts: { assertUrlFn: async (raw) => new URL(raw) },
      importPluginZipFn: async (_tmp, importOpts) => {
        capturedExpectedId = importOpts?.expectedPluginId || ''
        return { ok: true }
      },
    })
    assert.deepEqual(requestedPaths, ['/official-target.zip'], '目录安装不得请求调用方伪造的 zipUrl')
    assert.equal(capturedExpectedId, 'demo.target', '目录安装必须向 importPluginZip 传入 expectedPluginId')

    // 2. 目录未命中且携带伪造 zipUrl：必须抛 PLUGIN_NOT_IN_CATALOG，绝不回落直链下载
    requestedPaths.length = 0
    await assert.rejects(
      () => installPluginFromOnline({
        id: 'demo.not-in-catalog',
        storeId: sid,
        zipUrl: `${zipBase}/forged-fallback.zip`,
        assertUrlFn: allowAnyHttpUrl,
        fetchJsonFn,
        downloadOpts: { assertUrlFn: async (raw) => new URL(raw) },
      }),
      (err) => err?.code === 'PLUGIN_NOT_IN_CATALOG',
    )
    assert.equal(requestedPaths.length, 0, '目录未命中时不得触发任何 zip 下载')

    // 3. 真实 importPluginZip 校验：下载的 zip 内 lemon-plugin.json 的 id(demo.victim) 与请求 id(demo.spoof-entry) 不一致 → 拒绝且不破坏 demo.victim
    await assert.rejects(
      () => installPluginFromOnline({
        id: 'demo.spoof-entry',
        storeId: sid,
        assertUrlFn: allowAnyHttpUrl,
        fetchJsonFn,
        downloadOpts: { assertUrlFn: async (raw) => new URL(raw) },
      }),
      (err) => err?.code === 'PLUGIN_ID_MISMATCH',
    )
    assert.equal(
      fs.readFileSync(path.join(victimDir, 'marker.txt'), 'utf8'),
      'INTACT_VICTIM_CONTENT',
      'manifest.id 篡改被拒后绝不能破坏已有插件目录',
    )

    // 4. 直链模式（不传 id）仍可用且不带 expectedPluginId
    let directExpectedId = 'UNSET'
    requestedPaths.length = 0
    await installPluginFromOnline({
      zipUrl: `${zipBase}/official-target.zip`,
      downloadOpts: { assertUrlFn: async (raw) => new URL(raw) },
      importPluginZipFn: async (_tmp, importOpts) => {
        directExpectedId = importOpts?.expectedPluginId
        return { ok: true }
      },
    })
    assert.deepEqual(requestedPaths, ['/official-target.zip'])
    assert.equal(directExpectedId, undefined)
  } finally {
    await closeServer(zipSrv)
    try { fs.rmSync(victimDir, { recursive: true, force: true }) } catch {}
  }
})

test('LH-56-R1-P1-2: 商店配置并发事务保护（添加交错不丢数据、修改期间删除不复活、并发重复 URL 拦截）', async () => {
  resetStoreSettings()

  const urlA = 'https://concurrent-a.example.com/catalog.json'
  const urlB = 'https://concurrent-b.example.com/catalog.json'
  const urlA2 = 'https://concurrent-a2.example.com/catalog.json'

  let releaseA
  const waitA = new Promise((r) => { releaseA = r })
  let enteredA
  const aEntered = new Promise((r) => { enteredA = r })

  const fetchJsonA = async () => {
    enteredA()
    await waitA
    return { plugins: [{ id: 'p.a', name: 'A', version: '1.0.0', zipUrl: 'https://concurrent-a.example.com/a.zip' }] }
  }
  const fetchJsonFast = async () => ({
    plugins: [{ id: 'p.b', name: 'B', version: '1.0.0', zipUrl: 'https://concurrent-b.example.com/b.zip' }],
  })

  // 1. 并发添加交错：添加 A 校验挂起期间同步完成添加 B，最终 A/B 均保留
  const addAPromise = addPluginStoreCatalog(
    { name: '并发源A', url: urlA },
    { assertUrlFn: allowAnyHttpUrl, fetchJsonFn: fetchJsonA },
  )
  await aEntered
  const addedB = await addPluginStoreCatalog(
    { name: '并发源B', url: urlB },
    { assertUrlFn: allowAnyHttpUrl, fetchJsonFn: fetchJsonFast },
  )
  releaseA()
  const addedA = await addAPromise

  const afterAdd = getPluginStoreCatalogInfo()
  assert.ok(afterAdd.stores.some((s) => s.id === addedA.addedStoreId && s.url === urlA), '并发添加源A应保留')
  assert.ok(afterAdd.stores.some((s) => s.id === addedB.addedStoreId && s.url === urlB), '并发添加源B不应被覆盖丢失')

  // 2. 并发修改与删除交错：修改 A 的 URL 校验挂起期间 A 被删除 → 修改必须抛 STORE_NOT_FOUND 且绝不复活 A
  let releaseUpd
  const waitUpd = new Promise((r) => { releaseUpd = r })
  let enteredUpd
  const updEntered = new Promise((r) => { enteredUpd = r })

  const updPromise = updatePluginStoreCatalog(
    addedA.addedStoreId,
    { name: '改名后A', url: urlA2 },
    {
      assertUrlFn: allowAnyHttpUrl,
      fetchJsonFn: async () => {
        enteredUpd()
        await waitUpd
        return { plugins: [] }
      },
    },
  )
  await updEntered
  removePluginStoreCatalog(addedA.addedStoreId)
  releaseUpd()

  await assert.rejects(
    () => updPromise,
    (err) => err?.code === 'STORE_NOT_FOUND',
  )
  const afterDel = getPluginStoreCatalogInfo()
  assert.equal(afterDel.stores.some((s) => s.id === addedA.addedStoreId), false, '已删除的商店绝不可被并发修改复活')
  assert.equal(afterDel.stores.some((s) => s.id === addedB.addedStoreId), true, '其它商店不受影响')

  // 3. 并发修改重复 URL：校验期间另一源抢先占用了同一 URL → 事务内二次复核抛 STORE_DUPLICATE
  const addedC = await addPluginStoreCatalog(
    { name: '并发源C', url: 'https://concurrent-c.example.com/catalog.json' },
    { assertUrlFn: allowAnyHttpUrl, fetchJsonFn: fetchJsonFast },
  )
  const targetDupUrl = 'https://race-dup.example.com/catalog.json'
  let releaseDup
  const waitDup = new Promise((r) => { releaseDup = r })
  let enteredDup
  const dupEntered = new Promise((r) => { enteredDup = r })

  const updDupPromise = updatePluginStoreCatalog(
    addedC.addedStoreId,
    { url: targetDupUrl },
    {
      assertUrlFn: allowAnyHttpUrl,
      fetchJsonFn: async () => {
        enteredDup()
        await waitDup
        return { plugins: [] }
      },
    },
  )
  await dupEntered
  await addPluginStoreCatalog(
    { name: '抢占源', url: targetDupUrl },
    { assertUrlFn: allowAnyHttpUrl, fetchJsonFn: fetchJsonFast },
  )
  releaseDup()
  await assert.rejects(
    () => updDupPromise,
    (err) => err?.code === 'STORE_DUPLICATE',
  )
})

test('LH-56-R1-P2-1: 磁盘缓存原子写、force 强刷网络失败保降级(stale)、失效代次阻止旧请求回填', async () => {
  resetStoreSettings()

  const storeUrl = 'https://cache-guard.example.com/catalog.json'
  const v1Catalog = {
    updatedAt: '2026-07-01T00:00:00Z',
    plugins: [{ id: 'demo.cached', name: '缓存插件V1', version: '1.0.0', zipUrl: 'https://cache-guard.example.com/v1.zip' }],
  }
  const v2Catalog = {
    updatedAt: '2026-07-02T00:00:00Z',
    plugins: [{ id: 'demo.cached', name: '缓存插件V2', version: '2.0.0', zipUrl: 'https://cache-guard.example.com/v2.zip' }],
  }

  const added = await addPluginStoreCatalog(
    { name: '缓存测试源', url: storeUrl },
    { assertUrlFn: allowAnyHttpUrl, fetchJsonFn: async () => v1Catalog },
  )
  const sid = added.addedStoreId

  // 1. 磁盘缓存原子写：缓存目录无遗留 .tmp 临时文件
  const cacheDir = getAppCacheSubdir('plugin-store')
  const tmpFiles = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.tmp'))
  assert.equal(tmpFiles.length, 0, '原子写入后不应残留临时文件')

  // 2. force=true 强刷遇瞬时网络失败：不得预先删除已有降级缓存，须返回 stale: true 的旧缓存数据
  const degraded = await fetchOnlinePluginCatalog({
    storeId: sid,
    force: true,
    assertUrlFn: allowAnyHttpUrl,
    fetchJsonFn: async () => { throw new Error('ETIMEDOUT') },
  })
  assert.equal(degraded.stale, true, '强刷失败应返回 stale: true 降级标记')
  assert.equal(degraded.cached, true)
  assert.equal(degraded.refreshed, false)
  assert.equal(degraded.plugins[0]?.version, '1.0.0')

  // 3. 失效代次保护：旧代慢请求在缓存失效后才返回，严禁回填污染内存或磁盘缓存
  clearOnlineCatalogCache(sid)
  let releaseSlow
  const waitSlow = new Promise((r) => { releaseSlow = r })
  let enteredSlow
  const slowEntered = new Promise((r) => { enteredSlow = r })

  const slowReq = fetchOnlinePluginCatalog({
    storeId: sid,
    assertUrlFn: allowAnyHttpUrl,
    fetchJsonFn: async () => {
      enteredSlow()
      await waitSlow
      return v1Catalog
    },
  })
  await slowEntered
  // 在慢请求尚未返回时触发失效（递增该源代次）
  clearOnlineCatalogCache(sid)
  releaseSlow()
  await slowReq

  // 下一次非强制拉取必须触发远端拉取新数据 v2（证明旧代慢请求没有污染缓存）
  let freshFetched = 0
  const latest = await fetchOnlinePluginCatalog({
    storeId: sid,
    assertUrlFn: allowAnyHttpUrl,
    fetchJsonFn: async () => {
      freshFetched += 1
      return v2Catalog
    },
  })
  assert.equal(freshFetched, 1, '旧代慢请求被代次拦截后，下一次请求应重新拉取最新目录')
  assert.equal(latest.plugins[0]?.version, '2.0.0')
})

test('LH-56-R1-P2-2: 下载失败 details 与路由响应全面脱敏（剥离 query 鉴权参数、凭据、本机路径与堆栈）', async () => {
  const errSrv = http.createServer((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'text/plain' })
    res.end('Internal Error')
  })
  const errBase = await listenServer(errSrv)

  try {
    const secretUrl = `${errBase.replace('http://', 'http://admin:SuperPass99@')}/pkg.zip?token=TOP_SECRET_TOKEN_888&sig=DEAD_BEEF`
    let caught = null
    try {
      await downloadZipToTemp(secretUrl, [], {
        assertUrlFn: async (raw) => new URL(raw),
      })
    } catch (e) {
      caught = e
    }
    assert.ok(caught && caught.code === 'ZIP_DOWNLOAD_FAILED')
    assert.ok(Array.isArray(caught.details) && caught.details.length >= 1)
    const joined = caught.details.join('\n')
    assert.equal(joined.includes('TOP_SECRET_TOKEN_888'), false, 'details 严禁泄露 URL query token')
    assert.equal(joined.includes('DEAD_BEEF'), false, 'details 严禁泄露 sig')
    assert.equal(joined.includes('SuperPass99'), false, 'details 严禁泄露 URL 凭据密码')

    // 直接验证 sanitizeStoreErrorMessage 与 sanitizeErrorDetails 剥离本机路径与堆栈
    const multiLineErr = new Error('ENOENT: open /tmp/lemon-plugin-upload/online-123.zip failed with Bearer eyJhbGciOi\n    at Object.openSync (/data/code/lemon-music/server/plugin/onlineCatalog.js:123:4)')
    const cleanMsg = sanitizeStoreErrorMessage(multiLineErr)
    assert.equal(cleanMsg.includes('/tmp/lemon-plugin-upload'), false, '应剥离 Unix 本机路径')
    assert.equal(cleanMsg.includes('/data/code/lemon-music'), false, '应剥离堆栈行')
    assert.equal(cleanMsg.includes('eyJhbGciOi'), false, '应脱敏 Bearer token')

    const cleanDetails = sanitizeErrorDetails([
      'https://u:p@cdn.example.com/a.zip?api_key=SECRET_KEY_1: ENOENT /var/data/secret.zip\n    at stackFrame (/root/app.js:1:1)',
    ])
    assert.equal(cleanDetails?.length, 1)
    assert.equal(cleanDetails[0].includes('SECRET_KEY_1'), false)
    assert.equal(cleanDetails[0].includes('/var/data/secret.zip'), false)
    assert.equal(cleanDetails[0].includes('/root/app.js'), false)
  } finally {
    await closeServer(errSrv)
  }
})

test('LH-56-R2-P2-1: 旧版单地址配置在 IMMEDIATE 事务内原子迁移且不覆盖既有新配置', async () => {
  resetStoreSettings()
  const db = getDB()
  const legacyUrl = 'https://legacy-r2.example.com/catalog.json'
  const existingUrl = 'https://existing-r2.example.com/catalog.json'

  // 1. 仅存在旧键时：事务内自动迁移并删除旧键
  db.prepare("INSERT INTO settings (key, value) VALUES ('plugins.storeCatalogUrl', ?)").run(legacyUrl)
  const info1 = getPluginStoreCatalogInfo()
  assert.equal(info1.stores.length, 2)
  assert.equal(info1.stores[1].url, legacyUrl)
  assert.equal(
    db.prepare("SELECT value FROM settings WHERE key = 'plugins.storeCatalogUrl'").get(),
    undefined,
    '旧配置键应在事务内迁移后被删除',
  )
  assert.ok(
    db.prepare("SELECT value FROM settings WHERE key = 'plugins.storeCatalogs'").get()?.value,
    '新配置键应原子落盘',
  )

  // 2. 模拟新旧双键并存（例如多进程并发迁移已被另一进程先写入）：不得用旧键覆盖新配置
  resetStoreSettings()
  db.prepare("INSERT INTO settings (key, value) VALUES ('plugins.storeCatalogUrl', ?)").run(legacyUrl)
  db.prepare("INSERT INTO settings (key, value) VALUES ('plugins.storeCatalogs', ?)").run(JSON.stringify({
    activeId: 's_existing',
    stores: [{ id: 's_existing', name: '已存在源', url: existingUrl, enabled: true }],
  }))
  const info2 = getPluginStoreCatalogInfo()
  assert.equal(info2.stores.length, 2)
  assert.equal(info2.stores[1].id, 's_existing')
  assert.equal(info2.stores[1].url, existingUrl, '不得用旧键覆盖已存在的 plugins.storeCatalogs')

  // 3. 首次直接走写事务 addPluginStoreCatalog 时，应先在事务内原子迁移旧键再追加新源（不丢旧源）
  resetStoreSettings()
  db.prepare("INSERT INTO settings (key, value) VALUES ('plugins.storeCatalogUrl', ?)").run(legacyUrl)
  const addedUrl = 'https://added-r2.example.com/catalog.json'
  await addPluginStoreCatalog({ name: '新源', url: addedUrl }, {
    assertUrlFn: allowAnyHttpUrl,
    fetchJsonFn: async () => ({ version: 1, plugins: [] }),
  })
  const info3 = getPluginStoreCatalogInfo()
  assert.equal(info3.stores.length, 3, '旧源与新添加源应全部保留')
  assert.ok(info3.stores.some((s) => s.url === legacyUrl))
  assert.ok(info3.stores.some((s) => s.url === addedUrl))
  assert.equal(
    db.prepare("SELECT value FROM settings WHERE key = 'plugins.storeCatalogUrl'").get(),
    undefined,
    '写事务触发迁移后旧键应被清理',
  )
})

test('LH-56-R2-P2-2: 聚合排队等待并发槽位期间发生改址/删源/全局失效后，旧快照不得回填缓存', async () => {
  resetStoreSettings()
  const urls = Array.from({ length: 5 }, (_, i) => `https://queue-s${i + 1}.example.com/catalog.json`)
  const ids = []
  for (let i = 0; i < urls.length; i += 1) {
    const r = await addPluginStoreCatalog({ name: `队列源${i + 1}`, url: urls[i] }, {
      assertUrlFn: allowAnyHttpUrl,
      fetchJsonFn: async () => ({
        version: 1,
        updatedAt: '2026-07-01T00:00:00Z',
        plugins: [{ id: `q.p${i + 1}`, name: `P${i + 1}`, version: '1.0.0', zipUrl: `https://queue-s${i + 1}.example.com/p${i + 1}.zip` }],
      }),
    })
    ids.push(r.addedStoreId)
  }
  clearOnlineCatalogCache()

  const id4 = ids[3] // 第 5 个启用源（官方 + s1..s3 占满 4 个并发槽位，s4/s5 真实排队等待）
  const id5 = ids[4] // 第 6 个启用源
  const url4Old = urls[3]
  const url4New = 'https://queue-s4-new.example.com/catalog.json'
  const url5 = urls[4]

  // 子场景 A + B：排队期间 S4 改址、S5 被删除，释放并发槽位后旧快照跑完旧 URL 不得污染新缓存或复活已删源缓存
  let releaseFrontGate = null
  const frontGate = new Promise((resolve) => { releaseFrontGate = resolve })
  const startedUrls = new Set()
  let notifyFourStarted = null
  const fourStarted = new Promise((resolve) => { notifyFourStarted = resolve })

  const queuedAggPromise = fetchOnlinePluginCatalog({
    force: true,
    assertUrlFn: allowAnyHttpUrl,
    readLocalCatalogFn: () => null,
    fetchJsonFn: async (url) => {
      const clean = stripCacheBust(url)
      startedUrls.add(clean)
      // 前 4 个源（官方 + s1 + s2 + s3）占满 MAX_STORE_FETCH_CONCURRENCY=4 槽位并阻塞
      if (clean === DEFAULT_STORE_CATALOG_URL || clean.includes('raw.githubusercontent') || clean.includes('github') || clean.includes('jsdelivr') || urls.slice(0, 3).includes(clean)) {
        const activeFrontCount = urls.slice(0, 3).filter((u) => startedUrls.has(u)).length
        if (activeFrontCount >= 3) notifyFourStarted?.()
        await frontGate
        return { version: 1, updatedAt: '2026-07-01T00:00:00Z', plugins: [{ id: 'front.p', name: 'Front', version: '1.0.0', zipUrl: 'https://front.example.com/p.zip' }] }
      }
      if (clean === url4Old) {
        return { version: 1, updatedAt: '2026-07-01T00:00:00Z', plugins: [{ id: 'q.p4', name: 'OldS4', version: '1.0.0', zipUrl: 'https://queue-s4.example.com/p4-old.zip' }] }
      }
      if (clean === url5) {
        return { version: 1, updatedAt: '2026-07-01T00:00:00Z', plugins: [{ id: 'q.p5', name: 'DeletedS5', version: '1.0.0', zipUrl: 'https://queue-s5.example.com/p5.zip' }] }
      }
      throw new Error(`unexpected url ${clean}`)
    },
  })

  await fourStarted
  // 此时 S4 与 S5 仍在排队，尚未发起任何网络请求
  assert.equal(startedUrls.has(url4Old), false, 'S4 应仍在并发排队中尚未启动')
  assert.equal(startedUrls.has(url5), false, 'S5 应仍在并发排队中尚未启动')

  // 排队期间：修改 S4 地址到新 URL（预热 v2.0.0），并删除 S5
  await updatePluginStoreCatalog(id4, { url: url4New }, {
    assertUrlFn: allowAnyHttpUrl,
    fetchJsonFn: async () => ({
      version: 1,
      updatedAt: '2026-07-02T00:00:00Z',
      plugins: [{ id: 'q.p4', name: 'NewS4', version: '2.0.0', zipUrl: 'https://queue-s4-new.example.com/p4-new.zip' }],
    }),
  })
  removePluginStoreCatalog(id5)

  // 放行前 4 个源，让排队的旧快照 S4(old) 和 S5(deleted) 执行完
  releaseFrontGate()
  await queuedAggPromise

  // 断言 1：S4 缓存未被旧快照(1.0.0 / url4Old) 覆盖，仍保持新地址的 2.0.0
  let s4ReFetched = 0
  const s4After = await fetchOnlinePluginCatalog({
    storeId: id4,
    force: false,
    assertUrlFn: allowAnyHttpUrl,
    fetchJsonFn: async () => {
      s4ReFetched += 1
      return { version: 1, plugins: [] }
    },
  })
  assert.equal(s4ReFetched, 0, 'S4 新地址预热缓存应保持完整，未被旧快照破坏')
  assert.equal(s4After.plugins[0]?.version, '2.0.0', 'S4 应返回新地址 2.0.0，绝非排队旧快照 1.0.0')

  // 断言 2：磁盘缓存中绝不出现已删除的 S5 分桶
  const cacheFile = path.join(getAppCacheSubdir('plugin-store'), 'online-catalog-cache.json')
  const diskData = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
  assert.equal(Object.prototype.hasOwnProperty.call(diskData.buckets || {}, id5), false, '已删除源的排队旧快照绝不得回填磁盘缓存')
  assert.equal(diskData.buckets?.[id4]?.storeUrl, url4New, 'S4 磁盘缓存 URL 应保持最新地址')

  // 子场景 C：排队期间触发全局失效 clearOnlineCatalogCache()，排队旧快照完成后不得回填缓存
  clearOnlineCatalogCache()
  let releaseGate2 = null
  const gate2 = new Promise((resolve) => { releaseGate2 = resolve })
  const started2 = new Set()
  let notifyGate2 = null
  const ready2 = new Promise((resolve) => { notifyGate2 = resolve })

  const globalInvPromise = fetchOnlinePluginCatalog({
    force: true,
    assertUrlFn: allowAnyHttpUrl,
    readLocalCatalogFn: () => null,
    fetchJsonFn: async (url) => {
      const clean = stripCacheBust(url)
      started2.add(clean)
      if (urls.slice(0, 3).includes(clean)) {
        if (urls.slice(0, 3).every((u) => started2.has(u))) notifyGate2?.()
        await gate2
      }
      if (clean === url4New) {
        return { version: 1, updatedAt: '2026-07-03T00:00:00Z', plugins: [{ id: 'q.p4', name: 'StaleGlobal', version: '2.0.0', zipUrl: 'https://queue-s4-new.example.com/p4-v2.zip' }] }
      }
      return { version: 1, updatedAt: '2026-07-03T00:00:00Z', plugins: [{ id: 'front.p', name: 'Front', version: '1.0.0', zipUrl: 'https://front.example.com/p.zip' }] }
    },
  })

  await ready2
  assert.equal(started2.has(url4New), false, 'S4 在第二轮也应处于排队状态')
  // 排队期间触发全局缓存失效
  clearOnlineCatalogCache()
  releaseGate2()
  await globalInvPromise

  // 断言：因排队期间全局代次已递增，S4 旧快照结果不得写入缓存，下一次非强制拉取必须重新拉远端
  let s4FreshFetch = 0
  const s4Fresh = await fetchOnlinePluginCatalog({
    storeId: id4,
    force: false,
    assertUrlFn: allowAnyHttpUrl,
    fetchJsonFn: async () => {
      s4FreshFetch += 1
      return { version: 1, updatedAt: '2026-07-04T00:00:00Z', plugins: [{ id: 'q.p4', name: 'FreshAfterGlobalInv', version: '3.0.0', zipUrl: 'https://queue-s4-new.example.com/p4-v3.zip' }] }
    },
  })
  assert.equal(s4FreshFetch, 1, '全局失效后排队旧快照不得回填缓存，应重新拉取最新数据')
  assert.equal(s4Fresh.plugins[0]?.version, '3.0.0')
})

test('LH-56-R2-P2-3: 通用本机路径脱敏、受控错误文案与 install-online 日志零泄露', async () => {
  // 1. 通用路径过滤：覆盖任意非固定前缀 Unix 路径、Windows 盘符（正反斜杠）、UNC、file:// 与 query token
  const unixCustom = sanitizeStoreErrorMessage(new Error('ENOENT: open \'/vol1/1000/music/secret.db\' and /app/config/keys.json and /secret.env failed'))
  assert.equal(unixCustom.includes('/vol1/1000'), false, '应脱敏非固定前缀 Unix 路径 /vol1/...')
  assert.equal(unixCustom.includes('/app/config'), false, '应脱敏非固定前缀 Unix 路径 /app/...')
  assert.equal(unixCustom.includes('/secret.env'), false, '应脱敏根级文件绝对路径')

  const winPaths = sanitizeStoreErrorMessage(new Error('read C:\\Users\\Admin\\AppData\\Local\\secret.zip and D:/workspace/keys/token.json and \\\\nas01\\share\\priv.zip'))
  assert.equal(winPaths.includes('C:\\Users'), false, '应脱敏 Windows 反斜杠路径')
  assert.equal(winPaths.includes('D:/workspace'), false, '应脱敏 Windows 正斜杠路径')
  assert.equal(winPaths.includes('\\\\nas01'), false, '应脱敏 Windows UNC 路径')

  const fileUrl = sanitizeStoreErrorMessage(new Error('failed loading file:///custom_vol/secret/pkg.zip?token=FILE_SECRET_123'))
  assert.equal(fileUrl.includes('file://'), false, '应脱敏 file:// URL')
  assert.equal(fileUrl.includes('FILE_SECRET_123'), false, '应脱敏 file:// 中的 query token')
  assert.equal(fileUrl.includes('/custom_vol/'), false, '应脱敏 file:// 中的本机路径')

  // 正常中文斜杠短语不应被误伤，同时 http(s) URL 整体脱敏为 <url>（不回显路径或 query token）
  const safeNormal = sanitizeStoreErrorMessage('网络/代理异常 https://cdn.example.com/a/b/pkg.zip?token=URL_SECRET_777')
  assert.equal(safeNormal.includes('网络/代理异常'), true, '不应误伤正常中文斜杠短语')
  assert.equal(safeNormal.includes('cdn.example.com/a/b/pkg.zip'), false, '不应回显 URL 路径')
  assert.equal(safeNormal.includes('URL_SECRET_777'), false, '应剥离 http(s) URL 的 query token')

  // 2. 受控错误格式化函数：未知异常不得透传原始路径/英文/堆栈
  const rawBoom = new Error('SQLITE_CANTOPEN: /vol1/1000/lemon/db.sqlite?token=DB_TOK_999\n    at open (/custom-app/server/db.js:42:5)')
  const userMsg = formatPluginStoreError(rawBoom, '在线安装失败')
  assert.equal(userMsg, '在线安装失败', '未知底层错误应统一回落受控文案，绝不透传原始路径或英文')
  assert.equal(formatPluginStoreError(Object.assign(new Error('raw leak /vol1/a/b'), { code: 'PLUGIN_ID_MISMATCH' }), '在线安装失败'), '下载的插件包标识与所选插件不一致，已拒绝安装')

  const logLine = formatPluginStoreLogSummary(rawBoom, 'INSTALL_ONLINE_FAILED')
  assert.equal(logLine.includes('\n'), false, '日志摘要应为单行，不含堆栈换行')
  assert.equal(logLine.includes('/vol1/1000'), false, '日志摘要不得包含本机路径')
  assert.equal(logLine.includes('/custom-app/'), false, '日志摘要不得包含堆栈路径')
  assert.equal(logLine.includes('DB_TOK_999'), false, '日志摘要不得包含 token 参数')
  assert.equal(logLine.startsWith('[code=INSTALL_ONLINE_FAILED]'), true)

  // 3. Express 路由 /api/plugins/install-online 真实日志与 HTTP 响应脱敏验真
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.user = { id: 1, role: 'admin', username: 'admin' }
    next()
  })
  app.use('/api/plugins', pluginsRouter)
  const apiSrv = http.createServer(app)
  const apiBase = await listenServer(apiSrv)

  const capturedLogs = []
  const origConsoleError = console.error
  console.error = (...args) => {
    capturedLogs.push(args.map((a) => String(a)).join(' '))
  }
  try {
    const r = await fetch(`${apiBase}/api/plugins/install-online`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        zipUrl: 'http://127.0.0.1:9999/vol1/secret/evil.zip?token=ROUTE_LEAK_TOKEN_999&sig=SIG_SECRET_888',
      }),
    })
    assert.equal(r.status, 400)
    const body = await r.json()
    const respText = JSON.stringify(body)
    const logText = capturedLogs.join('\n')
    assert.equal(respText.includes('ROUTE_LEAK_TOKEN_999'), false, 'HTTP 响应严禁泄露 token')
    assert.equal(respText.includes('SIG_SECRET_888'), false, 'HTTP 响应严禁泄露 sig')
    assert.equal(respText.includes('127.0.0.1'), false, '受控 HTTP 错误文案不应泄露内网 IP 原文')
    assert.ok(capturedLogs.length >= 1, '应记录受控脱敏日志')
    assert.equal(logText.includes('ROUTE_LEAK_TOKEN_999'), false, '服务端日志严禁泄露 URL token')
    assert.equal(logText.includes('SIG_SECRET_888'), false, '服务端日志严禁泄露 URL sig')
    assert.equal(logText.includes('\n    at '), false, '服务端日志严禁输出原始堆栈')
  } finally {
    console.error = origConsoleError
    await closeServer(apiSrv)
  }
})

test('LH-56-R3-P2-1: 允许列表受控详情/日志（零原始文本泄露）+ 引号敏感值与无扩展名单级路径脱敏补盲', async () => {
  // 1. 纵深防御补盲：单/双引号敏感值与 JSON 键值写法
  const quotedSecrets = sanitizeStoreErrorMessage(
    new Error('upstream failed token="QUOTED_TOK_1" password=\'SINGLE_PWD_2\' {"api_key": "JSON_KEY_3", \'secret\': \'JSON_SEC_4\'}'),
  )
  assert.equal(quotedSecrets.includes('QUOTED_TOK_1'), false, '应脱敏双引号包裹的 token 值')
  assert.equal(quotedSecrets.includes('SINGLE_PWD_2'), false, '应脱敏单引号包裹的 password 值')
  assert.equal(quotedSecrets.includes('JSON_KEY_3'), false, '应脱敏 JSON 键值对 "api_key": "..."')
  assert.equal(quotedSecrets.includes('JSON_SEC_4'), false, '应脱敏单引号 JSON 键值对')

  // 2. 纵深防御补盲：无扩展名单级 Unix 绝对路径（/etc、/root、/tmp、/var、/vol1）
  const singleSegPaths = sanitizeStoreErrorMessage(
    new Error('access denied on /etc and dir=\'/root\' cwd=/tmp, out=/var mount=/vol1'),
  )
  assert.equal(singleSegPaths.includes('/etc'), false, '应脱敏无扩展名单级路径 /etc')
  assert.equal(singleSegPaths.includes('/root'), false, '应脱敏无扩展名单级路径 /root')
  assert.equal(singleSegPaths.includes('/tmp'), false, '应脱敏无扩展名单级路径 /tmp')
  assert.equal(singleSegPaths.includes('/var'), false, '应脱敏无扩展名单级路径 /var')
  assert.equal(singleSegPaths.includes('/vol1'), false, '应脱敏无扩展名单级路径 /vol1')

  // 3. 核心治本：含任意未知原始消息/路径/引号密钥的异常，经 formatPluginStoreError / formatPluginStoreLogSummary / sanitizeErrorDetails 后仅输出允许列表文案
  const arbitraryErr = new Error(
    'WEIRD_CUSTOM_INTERNAL_MESSAGE_XYZ token="SECRET_999" at /etc and /custom/internal/db\n    at secretFn (/root/app.js:9:9)',
  )
  const userErr = formatPluginStoreError(arbitraryErr, '在线安装失败')
  assert.equal(userErr, '在线安装失败', '未知异常经 formatPluginStoreError 后仅返回受控兜底文案')
  assert.equal(userErr.includes('WEIRD_CUSTOM_INTERNAL_MESSAGE_XYZ'), false)
  assert.equal(userErr.includes('SECRET_999'), false)

  const logSummary = formatPluginStoreLogSummary(arbitraryErr, 'INSTALL_ONLINE_FAILED')
  assert.equal(logSummary, '[code=INSTALL_ONLINE_FAILED] 网络请求失败', '未知异常日志摘要仅输出受控允许列表文案，零原始文本泄露')
  assert.equal(logSummary.includes('WEIRD_CUSTOM_INTERNAL_MESSAGE_XYZ'), false)
  assert.equal(logSummary.includes('SECRET_999'), false)
  assert.equal(logSummary.includes('/etc'), false)

  // 已知分类（HTTP 状态码 / 超时 / 体积超限 / 错误码）稳定输出受控允许列表枚举，且非白名单 defaultCode 强制落到 PLUGIN_STORE_ERROR
  assert.equal(formatPluginStoreLogSummary(new Error('HTTP 404 Not Found /etc/secret'), 'CATALOG_FETCH_FAILED'), '[code=CATALOG_FETCH_FAILED] HTTP 404')
  assert.equal(formatPluginStoreLogSummary(new Error('ETIMEDOUT connecting to internal-host'), 'UNKNOWN_CUSTOM_CODE'), `[code=${DEFAULT_PLUGIN_STORE_ERROR_CODE}] 连接超时`)
  assert.equal(formatPluginStoreLogSummary(Object.assign(new Error('too big /tmp/a.zip'), { code: 'ZIP_TOO_LARGE' })), '[code=ZIP_TOO_LARGE] 安装包体积超限')

  // sanitizeErrorDetails 对未知原始文本统一归约为允许列表文案，且彻底不回显 URL（仅固定候选编号）
  const details = sanitizeErrorDetails([
    'https://u:p@cdn.example.com/pkg.zip?token=LEAK_1: WEIRD_RAW_MSG_ABC "api_key": "LEAK_2" /etc',
    'https://cdn.example.com/pkg2.zip?sig=LEAK_3: HTTP 404 Not Found',
    'UNCLASSIFIED_RAW_DETAIL_987 password=\'LEAK_4\' /root',
  ])
  assert.deepEqual(details, [
    '候选 #1: 网络请求失败',
    '候选 #2: HTTP 404',
    '网络请求失败',
  ])

  // 4. 端到端单源失败：storeErrors[0].error 亦仅输出允许列表文案，不泄露任意未知原始错误原文
  resetStoreSettings()
  const badUrl = 'https://raw-leak-source.example.com/catalog.json'
  const added = await addPluginStoreCatalog({ name: '异常源', url: badUrl }, {
    assertUrlFn: allowAnyHttpUrl,
    fetchJsonFn: async () => ({ version: 1, plugins: [] }),
  })
  clearOnlineCatalogCache()
  const agg = await fetchOnlinePluginCatalog({
    force: false,
    assertUrlFn: allowAnyHttpUrl,
    readLocalCatalogFn: () => makeFakeLocalCatalog([
      { id: 'official.ok', name: 'OK', version: '1.0.0', zipUrl: 'https://official.example.com/ok.zip' },
    ]),
    fetchJsonFn: async () => {
      throw new Error('RAW_UPSTREAM_LEAK_TOKEN_XYZ token="SUPER_SECRET_777" /etc')
    },
  })
  assert.equal(agg.storeErrors.length, 1)
  assert.equal(agg.storeErrors[0].storeId, added.addedStoreId)
  assert.equal(agg.storeErrors[0].error, '网络请求失败', '单源失败 error 必须为受控允许列表文案，严禁透出原始异常原文')
})

test('LH-56-R4-P2-1: details 零 URL 路径/原串回显 + 日志与全路由错误码严格白名单枚举映射', async () => {
  // 1. 带路径式签名/凭据的 URL 下载失败与目录校验失败：details 仅含固定标签与受控原因，零 URL 路径/域名/签名泄露
  const errSrv = http.createServer((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('Not Found')
  })
  const errBase = await listenServer(errSrv)

  try {
    const signedPathUrl = `${errBase}/sign/secret-token-xyz-999/plugin.zip`
    let dlErr = null
    try {
      await downloadZipToTemp(signedPathUrl, [], {
        assertUrlFn: async (raw) => new URL(raw),
      })
    } catch (e) {
      dlErr = e
    }
    assert.ok(dlErr && dlErr.code === 'ZIP_DOWNLOAD_FAILED')
    assert.deepEqual(dlErr.details, ['候选包 #1: HTTP 404'])
    assert.equal(dlErr.details.join('\n').includes('secret-token-xyz-999'), false, 'details 严禁泄露路径式签名')
    assert.equal(dlErr.details.join('\n').includes('127.0.0.1'), false, 'details 严禁回显主机地址')
    assert.equal(dlErr.details.join('\n').includes('/sign/'), false, 'details 严禁回显 URL 路径')

    let validateErr = null
    try {
      await fetchAndValidateStoreCatalog('https://cdn.example.com/s/secret-path-token-abc/catalog.json', {
        assertUrlFn: allowAnyHttpUrl,
        fetchJsonFn: async () => { throw new Error('ETIMEDOUT') },
      })
    } catch (e) {
      validateErr = e
    }
    assert.ok(validateErr && validateErr.code === 'STORE_FETCH_FAILED')
    assert.deepEqual(validateErr.details, ['候选地址 #1: 连接超时'])
    assert.equal(validateErr.details.join('\n').includes('secret-path-token-abc'), false)
    assert.equal(validateErr.details.join('\n').includes('cdn.example.com'), false)
  } finally {
    await closeServer(errSrv)
  }

  // 2. 非法不可解析 URL 与带路径式签名的 URL 直接进入 sanitizeErrorDetails / sanitizeStoreErrorMessage：绝不回退原串截断
  const scrubbedDetails = sanitizeErrorDetails([
    'https://cdn.example.com/sign/secret-token-xyz/plugin.zip: HTTP 404 Not Found',
    'http://[bad-host/secret-unparseable-token-123/pkg.zip: ETIMEDOUT',
    'https://[::invalid-url/secret-bare-token-456',
    '源 s_demo 候选地址 #2: HTTP 503 Service Unavailable',
    '候选包 #1: ECONNREFUSED',
  ])
  assert.deepEqual(scrubbedDetails, [
    '候选 #1: HTTP 404',
    '候选 #2: 连接超时',
    '网络请求失败',
    '源 s_demo 候选地址 #2: HTTP 503',
    '候选包 #1: 连接被拒绝',
  ])
  const scrubbedText = scrubbedDetails.join('\n')
  assert.equal(scrubbedText.includes('secret-token-xyz'), false)
  assert.equal(scrubbedText.includes('secret-unparseable-token-123'), false)
  assert.equal(scrubbedText.includes('secret-bare-token-456'), false)
  assert.equal(scrubbedText.includes('cdn.example.com'), false)

  const scrubbedMsg = sanitizeStoreErrorMessage('fetch failed http://[::bad/secret-msg-path-789/pkg.zip')
  assert.equal(scrubbedMsg.includes('secret-msg-path-789'), false, '不可解析 URL 不得在 sanitizeStoreErrorMessage 中回显原串')

  // 3. normalizeControlledErrorCode 与 formatPluginStoreLogSummary 双参数白名单校验
  assert.equal(ALLOWED_PLUGIN_STORE_ERROR_CODES.has('PLUGIN_STORE_ERROR'), true)
  assert.equal(ALLOWED_PLUGIN_STORE_ERROR_CODES.has('E_SECRET_TOKEN_XYZ'), false)
  assert.equal(normalizeControlledErrorCode('PLUGIN_NOT_IN_CATALOG', 'INSTALL_ONLINE_FAILED'), 'PLUGIN_NOT_IN_CATALOG')
  assert.equal(normalizeControlledErrorCode('E_SECRET_TOKEN_XYZ', 'INSTALL_ONLINE_FAILED'), 'INSTALL_ONLINE_FAILED')
  assert.equal(normalizeControlledErrorCode('E_SECRET_TOKEN_XYZ', 'E_SECRET_TOKEN_XYZ'), DEFAULT_PLUGIN_STORE_ERROR_CODE)
  assert.equal(normalizeControlledErrorCode('BAD CODE\nINJECT', 'ALSO_INVALID_CODE'), DEFAULT_PLUGIN_STORE_ERROR_CODE)
  assert.equal(
    formatPluginStoreLogSummary(
      Object.assign(new Error('raw /etc leak'), { code: 'E_SECRET_TOKEN_XYZ' }),
      'E_SECRET_TOKEN_XYZ',
    ),
    `[code=${DEFAULT_PLUGIN_STORE_ERROR_CODE}] 网络请求失败`,
  )
  assert.equal(
    formatPluginStoreLogSummary(
      Object.assign(new Error('HTTP 502 Bad Gateway'), { code: 'E_SECRET_TOKEN_XYZ' }),
      'CATALOG_FETCH_FAILED',
    ),
    '[code=CATALOG_FETCH_FAILED] HTTP 502',
  )

  // 4. 全商店/安装 Express 路由真实端到端测试：抛出任意敏感/非法 err.code 与带路径签名 details 时，响应体与日志严格收敛白名单码
  const makeLeakError = () => Object.assign(
    new Error('SECRET_RAW_ERR /vol1/secret/db.sqlite token="LEAK_TOK"'),
    {
      code: 'E_SECRET_TOKEN_XYZ',
      details: [
        'https://cdn.example.com/sign/secret-token-xyz/plugin.zip: HTTP 404',
        'http://[bad/unparseable-secret-888: ETIMEDOUT',
      ],
      storeErrors: [
        { storeId: 's_bad', storeName: '异常源', error: 'RAW_STORE_LEAK_TOKEN_555 /etc' },
      ],
    },
  )

  const injectedRouter = createPluginsRouter({
    getOnlineCatalogWithLocal: async () => { throw makeLeakError() },
    getPluginStoreCatalogInfo: () => { throw makeLeakError() },
    addPluginStoreCatalog: async () => { throw makeLeakError() },
    setActivePluginStoreCatalog: () => { throw makeLeakError() },
    updatePluginStoreCatalog: async () => { throw makeLeakError() },
    removePluginStoreCatalog: () => { throw makeLeakError() },
    installPluginFromOnline: async () => { throw makeLeakError() },
  })
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.user = { id: 1, role: 'admin', username: 'admin' }
    next()
  })
  app.use('/api/plugins', injectedRouter)
  const apiSrv = http.createServer(app)
  const apiBase = await listenServer(apiSrv)

  const capturedLogs = []
  const origConsoleError = console.error
  console.error = (...args) => {
    capturedLogs.push(args.map((a) => String(a)).join(' '))
  }

  try {
    const cases = [
      { method: 'GET', url: '/api/plugins/online', expectStatus: 502, expectCode: 'CATALOG_FETCH_FAILED' },
      { method: 'GET', url: '/api/plugins/store-catalog', expectStatus: 500, expectCode: 'STORE_LIST_FAILED' },
      { method: 'POST', url: '/api/plugins/store-catalog', body: { url: 'https://a.example.com/c.json' }, expectStatus: 400, expectCode: 'PLUGIN_STORE_ERROR' },
      { method: 'PUT', url: '/api/plugins/store-catalog/active', body: { id: 's_1' }, expectStatus: 400, expectCode: 'PLUGIN_STORE_ERROR' },
      { method: 'PUT', url: '/api/plugins/store-catalog/s_1', body: { name: 'x' }, expectStatus: 400, expectCode: 'PLUGIN_STORE_ERROR' },
      { method: 'DELETE', url: '/api/plugins/store-catalog/s_1', expectStatus: 400, expectCode: 'PLUGIN_STORE_ERROR' },
      { method: 'POST', url: '/api/plugins/install-online', body: { id: 'demo.p' }, expectStatus: 400, expectCode: 'INSTALL_ONLINE_FAILED' },
    ]

    for (const tc of cases) {
      const r = await fetch(`${apiBase}${tc.url}`, {
        method: tc.method,
        headers: tc.body ? { 'Content-Type': 'application/json' } : undefined,
        body: tc.body ? JSON.stringify(tc.body) : undefined,
      })
      assert.equal(r.status, tc.expectStatus, `${tc.method} ${tc.url} status`)
      const body = await r.json()
      assert.equal(body.code, tc.expectCode, `${tc.method} ${tc.url} code 必须收敛到白名单固定默认码`)
      assert.equal(ALLOWED_PLUGIN_STORE_ERROR_CODES.has(body.code), true)
      const serialized = JSON.stringify(body)
      assert.equal(serialized.includes('E_SECRET_TOKEN_XYZ'), false, `${tc.method} ${tc.url} 响应严禁透出原始 err.code`)
      assert.equal(serialized.includes('secret-token-xyz'), false, `${tc.method} ${tc.url} 响应严禁透出路径式签名`)
      assert.equal(serialized.includes('unparseable-secret-888'), false, `${tc.method} ${tc.url} 响应严禁透出不可解析 URL 原串`)
      assert.equal(serialized.includes('RAW_STORE_LEAK_TOKEN_555'), false, `${tc.method} ${tc.url} 响应严禁透出 storeErrors 原始错误`)
      assert.equal(serialized.includes('cdn.example.com'), false, `${tc.method} ${tc.url} 响应 details 严禁回显 URL`)
    }

    const logText = capturedLogs.join('\n')
    assert.ok(capturedLogs.length >= 3, '应记录 online / store-catalog / install-online 受控日志')
    assert.equal(logText.includes('E_SECRET_TOKEN_XYZ'), false, '服务端日志严禁透出原始 err.code')
    assert.equal(logText.includes('SECRET_RAW_ERR'), false, '服务端日志严禁透出原始 err.message')
    assert.equal(logText.includes('[code=CATALOG_FETCH_FAILED]'), true)
    assert.equal(logText.includes('[code=STORE_LIST_FAILED]'), true)
    assert.equal(logText.includes('[code=INSTALL_ONLINE_FAILED]'), true)
  } finally {
    console.error = origConsoleError
    await closeServer(apiSrv)
  }
})

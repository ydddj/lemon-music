import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import express from 'express'

const tmpConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-lh12-guards-'))
process.env.CONFIG_PATH = tmpConfigDir
process.env.DOWNLOAD_PATH = path.join(tmpConfigDir, 'data')

const { initDB, getDB } = await import('../db.js')
initDB(tmpConfigDir)

const {
  canPreferDirectPlay,
  createPlayProxyHandler,
  getActivePlayProxyCount,
  resolvePlayProxyRedirects,
} = await import('../routes/play.js')
const { SafeHttpUrlError } = await import('./safeHttpUrl.js')
const { probeImageSize } = await import('./fetchPic.js')
const {
  DEFAULT_STORE_CATALOG_URL,
  MAX_ONLINE_ZIP_BYTES,
  catalogCandidateUrls,
  downloadZipToTemp,
  tryLocalZipForUrl,
} = await import('../plugin/onlineCatalog.js')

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
    try {
      server.close(() => resolve())
    } catch {
      resolve()
    }
  })
}

test.after(() => {
  try {
    getDB().close()
  } catch {}
  try {
    fs.rmSync(tmpConfigDir, { recursive: true, force: true })
  } catch {}
})

test('HOST-LH12-001: 预跟跳期间客户端反复断开不泄漏 activePlayProxies 且不触发 503', async () => {
  let abortedSignals = 0
  const proxyHandler = createPlayProxyHandler({
    isAllowedUrlFn: () => true,
    assertUrlFn: async (raw) => new URL(raw),
    resolveRedirectsFn: async (startUrl, _headers, { signal } = {}) => new Promise((resolve, reject) => {
      if (signal?.aborted) {
        abortedSignals += 1
        return reject(Object.assign(new Error('ABORTED'), { code: 'ABORTED' }))
      }
      const timer = setTimeout(() => resolve(startUrl), 5000)
      signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        abortedSignals += 1
        reject(Object.assign(new Error('ABORTED'), { code: 'ABORTED' }))
      }, { once: true })
    }),
  })

  const app = express()
  app.get('/proxy', proxyHandler)
  const server = http.createServer(app)
  const baseUrl = await listenServer(server)

  try {
    assert.equal(getActivePlayProxyCount(), 0)

    // 连续 10 次（超过 MAX_PLAY_PROXIES = 8）在跟跳期间客户端断开，不得泄漏并发槽位
    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => {
        const req = http.get(`${baseUrl}/proxy?url=${encodeURIComponent(`http://127.0.0.1:9/song-${i}.mp3`)}`)
        req.on('error', () => {})
        setTimeout(() => {
          req.destroy()
          setTimeout(resolve, 25)
        }, 20)
      })
    }

    await new Promise((r) => setTimeout(r, 80))
    assert.equal(getActivePlayProxyCount(), 0, 'all aborted proxy slots must be released')
    assert.ok(abortedSignals >= 10, `redirect probes should be aborted on disconnect (got ${abortedSignals})`)
  } finally {
    await closeServer(server)
  }
})

test('HOST-LH12-001: 302 跳转内网返 400 并清缓存，3xx 落点拒接返 502 并清缓存', async () => {
  const upstreamSrv = http.createServer((req, res) => {
    if (req.url === '/to-private') {
      res.writeHead(302, { Location: 'http://127.0.0.1:9999/secret.mp3' })
      res.end()
      return
    }
    if (req.url === '/broken-302') {
      res.writeHead(302, { 'Content-Type': 'application/octet-stream' })
      res.end('redirect without location')
      return
    }
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' })
    res.end('ID3-ok-audio')
  })
  const upstreamBase = await listenServer(upstreamSrv)

  const clearedKeys = []
  const proxyHandler = createPlayProxyHandler({
    isAllowedUrlFn: () => true,
    // 放行测试上游自身，但对跳转目标 127.0.0.1:9999 抛出真实 SafeHttpUrlError
    assertUrlFn: async (raw) => {
      const u = new URL(raw)
      if (u.port === '9999') {
        const err = new SafeHttpUrlError('禁止访问内网 IP')
        err.status = 400
        throw err
      }
      return u
    },
    clearCacheFn: (k) => clearedKeys.push(k),
  })

  const app = express()
  app.get('/proxy', proxyHandler)
  const proxySrv = http.createServer(app)
  const proxyBase = await listenServer(proxySrv)

  try {
    // 1. 302 跳向内网 IP → 立即返 400 且失效缓存
    const r1 = await fetch(`${proxyBase}/proxy?url=${encodeURIComponent(`${upstreamBase}/to-private`)}&ck=ck-ssrf`)
    assert.equal(r1.status, 400)
    const j1 = await r1.json()
    assert.equal(j1.code, 'URL_NOT_PUBLIC')
    assert.ok(clearedKeys.includes('ck-ssrf'))

    // 2. 302 缺 Location 落点 → 拒接 3xx 返 502 且失效缓存
    const r2 = await fetch(`${proxyBase}/proxy?url=${encodeURIComponent(`${upstreamBase}/broken-302`)}&ck=ck-3xx`)
    assert.equal(r2.status, 502)
    assert.ok(clearedKeys.includes('ck-3xx'))

    // 3. 正常 200 音频仍正常透传并释放槽位
    const r3 = await fetch(`${proxyBase}/proxy?url=${encodeURIComponent(`${upstreamBase}/ok.mp3`)}`)
    assert.equal(r3.status, 200)
    assert.equal(await r3.text(), 'ID3-ok-audio')

    await new Promise((r) => setTimeout(r, 40))
    assert.equal(getActivePlayProxyCount(), 0)
  } finally {
    await closeServer(proxySrv)
    await closeServer(upstreamSrv)
  }
})

test('HOST-LH12-001: resolvePlayProxyRedirects 收到响应头即中止，不缓冲大响应体', async () => {
  let chunksWritten = 0
  let serverSawClose = false
  const bigSrv = http.createServer((req, res) => {
    // 模拟忽略 Range 直接吐超大 200 流的 CDN
    res.writeHead(200, { 'Content-Type': 'audio/flac' })
    res.flushHeaders()
    const chunk = Buffer.alloc(64 * 1024, 0x41)
    const timer = setInterval(() => {
      if (res.destroyed || res.writableEnded || chunksWritten >= 100) {
        clearInterval(timer)
        if (!res.writableEnded) res.end()
        return
      }
      chunksWritten += 1
      res.write(chunk)
    }, 10)
    req.on('close', () => {
      serverSawClose = true
      clearInterval(timer)
    })
  })
  const bigBase = await listenServer(bigSrv)

  try {
    const t0 = Date.now()
    const resolved = await resolvePlayProxyRedirects(`${bigBase}/big.flac`, {}, {
      assertUrlFn: async (raw) => new URL(raw),
    })
    const elapsed = Date.now() - t0
    assert.equal(resolved, `${bigBase}/big.flac`)
    assert.ok(elapsed < 1000, `probe should resolve immediately on header, took ${elapsed}ms`)
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(serverSawClose, true, 'server should observe aborted probe connection')
    assert.ok(chunksWritten < 10, `probe should not buffer full body (chunksWritten=${chunksWritten})`)
  } finally {
    await closeServer(bigSrv)
  }
})

test('HOST-LH12-003: canPreferDirectPlay 仅对公网 HTTPS 非电台/播客地址启用直连', () => {
  assert.equal(canPreferDirectPlay('https://cdn.example.com/track.mp3', 'wy'), true)
  assert.equal(canPreferDirectPlay('http://cdn.example.com/track.mp3', 'wy'), false)
  assert.equal(canPreferDirectPlay('https://cdn.example.com/live.mp3', 'radio'), false)
  assert.equal(canPreferDirectPlay('https://cdn.example.com/ep.m4a', 'podcast'), false)
  assert.equal(canPreferDirectPlay('https://127.0.0.1/track.mp3', 'wy'), false)
  assert.equal(canPreferDirectPlay('https://localhost/track.mp3', 'wy'), false)
  assert.equal(canPreferDirectPlay('https://10.0.0.201/track.mp3', 'wy'), false)
  assert.equal(canPreferDirectPlay('https://192.168.1.10/track.mp3', 'wy'), false)
  assert.equal(canPreferDirectPlay('https://[::1]/track.mp3', 'wy'), false)
  assert.equal(canPreferDirectPlay('https://169.254.169.254/latest', 'wy'), false)
})

test('HOST-LH12-002: 第三方 GitHub 商店 URL 绝不静默混入官方目录，官方商店保留官方兜底', () => {
  const thirdPartyRelease = 'https://github.com/thirdparty/my-plugins/releases/download/v1.0.0/catalog.json'
  const c1 = catalogCandidateUrls(thirdPartyRelease)
  assert.ok(c1.length >= 1)
  assert.ok(
    c1.every((u) => !u.includes('jia070310/lemon-music')),
    `third-party release URL must never fall back to official catalog: ${JSON.stringify(c1)}`,
  )

  const thirdPartyRaw = 'https://raw.githubusercontent.com/thirdparty/my-plugins/main/catalog.json'
  const c2 = catalogCandidateUrls(thirdPartyRaw)
  assert.ok(c2.every((u) => !u.includes('jia070310/lemon-music')))

  const official = catalogCandidateUrls(DEFAULT_STORE_CATALOG_URL)
  assert.ok(official.some((u) => u.includes('github.com/jia070310/lemon-music/raw/main/plugin-packs/catalog.json')))
})

test('HOST-LH12-002: tryLocalZipForUrl 仅允许官方仓库路径且防目录穿越', () => {
  const packsDir = path.resolve('plugin-packs')
  const anyOfficialZip = fs.existsSync(packsDir)
    ? fs.readdirSync(packsDir).find((f) => f.endsWith('.zip'))
    : ''

  // 无论本机是否存在同名 zip，第三方域名、第三方 GitHub 仓库与目录穿越必须全部拒接
  const sampleFile = anyOfficialZip || 'lemon.radio.zip'
  assert.equal(tryLocalZipForUrl(`https://evil.example.com/plugin-packs/${sampleFile}`), '')
  assert.equal(tryLocalZipForUrl(`https://raw.githubusercontent.com/attacker/fork/main/plugin-packs/${sampleFile}`), '')
  assert.equal(tryLocalZipForUrl(`https://github.com/attacker/fork/raw/main/plugin-packs/${sampleFile}`), '')
  assert.equal(tryLocalZipForUrl('https://raw.githubusercontent.com/jia070310/lemon-music/main/plugin-packs/%2e%2e/catalog.json'), '')
  assert.equal(tryLocalZipForUrl('https://raw.githubusercontent.com/jia070310/lemon-music/main/plugin-packs/sub/a.zip'), '')

  if (anyOfficialZip) {
    const hit1 = tryLocalZipForUrl(`https://raw.githubusercontent.com/jia070310/lemon-music/main/plugin-packs/${anyOfficialZip}`)
    const hit2 = tryLocalZipForUrl(`https://github.com/jia070310/lemon-music/raw/main/plugin-packs/${anyOfficialZip}`)
    assert.equal(path.basename(hit1), anyOfficialZip)
    assert.equal(path.basename(hit2), anyOfficialZip)
  }
})

test('HOST-LH12-002: downloadZipToTemp 入口拒接私网 SSRF 且强制流式体积上限并清理临时文件', async () => {
  assert.equal(MAX_ONLINE_ZIP_BYTES, 40 * 1024 * 1024)

  // 1. 入口 SSRF 拒绝（即使 extraUrls 带官方地址也不得绕过）
  await assert.rejects(
    () => downloadZipToTemp(
      'http://127.0.0.1:8080/evil.zip',
      ['https://raw.githubusercontent.com/jia070310/lemon-music/main/plugin-packs/lemon.radio.zip'],
    ),
    (err) => err?.code === 'INVALID_STORE_URL',
  )

  // 2. 流式体积超限（无 Content-Length chunked + 有 Content-Length）均立即中止并删临时文件
  const zipSrv = http.createServer((req, res) => {
    if (req.url === '/too-big-header') {
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(100 * 1024) })
      res.end(Buffer.alloc(1024, 0x50))
      return
    }
    if (req.url === '/too-big-stream') {
      res.writeHead(200, { 'Content-Type': 'application/zip' })
      // 分块推送超过 4KB 上限
      const pkChunk = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(2044, 0x42)])
      res.write(pkChunk)
      res.write(Buffer.alloc(2048, 0x43))
      res.write(Buffer.alloc(2048, 0x44))
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/zip' })
    res.end(Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(128, 0x00)]))
  })
  const zipBase = await listenServer(zipSrv)
  const uploadDir = path.join(os.tmpdir(), 'lemon-plugin-upload')
  const beforeFiles = new Set(fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir) : [])

  try {
    await assert.rejects(
      () => downloadZipToTemp(`${zipBase}/too-big-header`, [], {
        maxBytes: 4096,
        assertUrlFn: async (raw) => new URL(raw),
      }),
      (err) => err?.code === 'ZIP_TOO_LARGE',
    )

    await assert.rejects(
      () => downloadZipToTemp(`${zipBase}/too-big-stream`, [], {
        maxBytes: 4096,
        assertUrlFn: async (raw) => new URL(raw),
      }),
      (err) => err?.code === 'ZIP_TOO_LARGE',
    )

    const afterOversizeFiles = fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir) : []
    const leaked = afterOversizeFiles.filter((f) => !beforeFiles.has(f))
    assert.deepEqual(leaked, [], `oversized downloads must clean up temp files, leaked: ${JSON.stringify(leaked)}`)

    // 3. 合法尺寸 PK zip 正常落盘
    const okPath = await downloadZipToTemp(`${zipBase}/ok.zip`, [], {
      maxBytes: 4096,
      assertUrlFn: async (raw) => new URL(raw),
    })
    try {
      assert.equal(fs.existsSync(okPath), true)
    } finally {
      try { fs.unlinkSync(okPath) } catch {}
    }
  } finally {
    await closeServer(zipSrv)
  }
})

test('HOST-LH12-003: probeImageSize 正确跳过 JPEG 连续 0xff 填充与无长度独立标记', () => {
  // SOI + APP0(len=6) + 连续 0xff 填充 + TEM(0x01) + RST0(0xd0) + 连续 0xff + SOF2(0xc2, 600x400, 8bit) + EOI
  const jpg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46,
    0xff, 0xff, 0x01,
    0xff, 0xd0,
    0xff, 0xff, 0xff, 0xc2, 0x00, 0x0b, 0x08, 0x01, 0x90, 0x02, 0x58, 0x03, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ])
  const info = probeImageSize(jpg)
  assert.deepEqual(info, { width: 600, height: 400, depth: 8 })

  // 仅含 SOS / 截断内容安全返回 null，不抛错不死循环
  const onlySos = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x08, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a])
  assert.equal(probeImageSize(onlySos), null)
})

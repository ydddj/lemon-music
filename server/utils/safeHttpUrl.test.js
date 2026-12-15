import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  assertPublicHttpUrl,
  createPinnedAgent,
  createPinnedFetch,
  createPinnedLookup,
  getPinnedDnsInfo,
  isCrossOriginSensitiveHeader,
  isLikelyPublicHttpUrl,
  isPrivateOrLocalIp,
  parseIpv6Hextets,
  resolvePublicHttpUrl,
  safeNeedleGet,
  SafeHttpUrlError,
} from './safeHttpUrl.js'
import { createPlayProxyHandler } from '../routes/play.js'

test('isPrivateOrLocalIp table-driven IPv4 coverage', () => {
  const cases = [
    // Private / local / reserved -> true
    ['0.0.0.0', true],
    ['0.1.2.3', true],
    ['10.0.0.1', true],
    ['10.255.255.254', true],
    ['100.64.0.1', true],
    ['100.127.255.254', true],
    ['127.0.0.1', true],
    ['127.255.255.254', true],
    ['169.254.169.254', true],
    ['172.16.0.1', true],
    ['172.31.255.254', true],
    ['192.0.0.1', true],
    ['192.0.2.1', true],
    ['192.88.99.1', true],
    ['192.168.0.1', true],
    ['192.168.1.1', true],
    ['198.18.0.1', true],
    ['198.19.255.254', true],
    ['198.51.100.1', true],
    ['203.0.113.1', true],
    ['224.0.0.1', true],
    ['239.255.255.250', true],
    ['240.0.0.1', true],
    ['255.255.255.255', true],
    // Public -> false
    ['1.1.1.1', false],
    ['8.8.8.8', false],
    ['93.184.216.34', false],
    ['100.63.255.255', false],
    ['100.128.0.1', false],
    ['172.15.255.255', false],
    ['172.32.0.1', false],
    ['198.17.255.255', false],
    ['198.20.0.1', false],
    ['223.255.255.254', false],
  ]
  for (const [ip, expected] of cases) {
    assert.equal(isPrivateOrLocalIp(ip), expected, `IPv4 ${ip} expected ${expected}`)
  }
})

test('isPrivateOrLocalIp table-driven IPv6 coverage including hex IPv4-mapped and NAT64', () => {
  const cases = [
    // Unspecified & loopback
    ['::', true],
    ['0:0:0:0:0:0:0:0', true],
    ['::1', true],
    ['0:0:0:0:0:0:0:1', true],
    ['[::1]', true],
    // Deprecated IPv4-compatible ::/96
    ['::127.0.0.1', true],
    ['::7f00:1', true],
    ['::8.8.8.8', true],
    // IPv4-mapped dotted & hex forms
    ['::ffff:127.0.0.1', true],
    ['::ffff:7f00:1', true],
    ['::ffff:7f00:0001', true],
    ['0:0:0:0:0:ffff:7f00:1', true],
    ['::ffff:a00:1', true],
    ['::ffff:a9fe:a9fe', true],
    ['::ffff:c0a8:101', true],
    ['::ffff:ac10:1', true],
    ['::ffff:6440:1', true],
    ['::ffff:0:1', true],
    // IPv4-mapped public IPv4 -> false
    ['::ffff:8.8.8.8', false],
    ['::ffff:808:808', false],
    ['0:0:0:0:0:ffff:5db8:d822', false],
    // IPv4-translated RFC 2765
    ['::ffff:0:127.0.0.1', true],
    ['::ffff:0:7f00:1', true],
    // NAT64 well-known & local-use
    ['64:ff9b::127.0.0.1', true],
    ['64:ff9b::7f00:1', true],
    ['64:ff9b::808:808', true],
    ['0064:ff9b:0:0:0:0:7f00:1', true],
    ['64:ff9b:1::1', true],
    // Discard, Teredo, Benchmarking, ORCHID, Documentation, 6to4
    ['100::1', true],
    ['2001::1', true],
    ['2001:2::1', true],
    ['2001:10::1', true],
    ['2001:20::1', true],
    ['2001:db8::1', true],
    ['2002:7f00:1::1', true],
    ['2002:808:808::1', true],
    ['3fff::1', true],
    // ULA, Link-local, Site-local, Multicast, Zone index
    ['fc00::1', true],
    ['fd12:3456:789a::1', true],
    ['fe80::1', true],
    ['febf::1', true],
    ['fe80::1%eth0', true],
    ['fec0::1', true],
    ['ff00::1', true],
    ['ff02::1', true],
    // Public IPv6 -> false
    ['2001:4860:4860::8888', false],
    ['2606:4700:4700::1111', false],
    ['240e::1', false],
    ['2a00:1450:4001:828::200e', false],
  ]
  for (const [ip, expected] of cases) {
    assert.equal(isPrivateOrLocalIp(ip), expected, `IPv6 ${ip} expected ${expected}`)
  }
  assert.deepEqual(parseIpv6Hextets('::ffff:7f00:1'), [0, 0, 0, 0, 0, 0xffff, 0x7f00, 1])
})

test('isLikelyPublicHttpUrl rejects localhost, private, metadata, and IPv6 hex mapped literals', () => {
  assert.equal(isLikelyPublicHttpUrl('https://example.com/a'), true)
  assert.equal(isLikelyPublicHttpUrl('http://127.0.0.1/secret'), false)
  assert.equal(isLikelyPublicHttpUrl('http://192.168.0.1/x'), false)
  assert.equal(isLikelyPublicHttpUrl('http://localhost/x'), false)
  assert.equal(isLikelyPublicHttpUrl('http://metadata.google.internal/x'), false)
  assert.equal(isLikelyPublicHttpUrl('http://[::ffff:127.0.0.1]/admin'), false)
  assert.equal(isLikelyPublicHttpUrl('http://[::ffff:7f00:1]/admin'), false)
  assert.equal(isLikelyPublicHttpUrl('http://[::ffff:a9fe:a9fe]/latest/meta-data/'), false)
  assert.equal(isLikelyPublicHttpUrl('http://[64:ff9b::7f00:1]/'), false)
  assert.equal(isLikelyPublicHttpUrl('http://[2001:db8::1]/'), false)
  assert.equal(isLikelyPublicHttpUrl('file:///etc/passwd'), false)
  assert.equal(isLikelyPublicHttpUrl('https://user:pass@example.com/'), false)
})

test('assertPublicHttpUrl rejects private IPv4 and IPv6 mapped/reserved URL literals', async () => {
  const blocked = [
    'http://127.0.0.1/admin',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:127.0.0.1]/admin',
    'http://[::ffff:7f00:1]/admin',
    'http://[::ffff:a00:1]/internal',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
    'http://[64:ff9b::7f00:1]/',
    'http://[100::1]/',
    'http://[2001:db8::1]/',
    'http://[ff02::1]/',
    'ftp://example.com/a',
  ]
  for (const raw of blocked) {
    await assert.rejects(
      () => assertPublicHttpUrl(raw),
      (e) => e instanceof SafeHttpUrlError,
      `Expected ${raw} to be rejected`,
    )
  }
})

test('assertPublicHttpUrl accepts normal public IPv4/IPv6 URL shapes and attaches pinned DNS', async () => {
  const u4 = await assertPublicHttpUrl('https://8.8.8.8/health')
  assert.equal(u4.hostname, '8.8.8.8')
  assert.equal(getPinnedDnsInfo(u4)?.address, '8.8.8.8')
  assert.equal(getPinnedDnsInfo(u4)?.family, 4)

  const u6 = await assertPublicHttpUrl('https://[2001:4860:4860::8888]/health')
  assert.equal(getPinnedDnsInfo(u6)?.address, '2001:4860:4860::8888')
  assert.equal(getPinnedDnsInfo(u6)?.family, 6)
})

test('resolvePublicHttpUrl & createPinnedLookup pin verified public IP and prevent DNS rebinding', async () => {
  let dnsCalls = 0
  const lookupFn = async () => {
    dnsCalls += 1
    if (dnsCalls === 1) {
      return [{ address: '93.184.216.34', family: 4 }]
    }
    // 模拟二次查询被 DNS Rebinding 劫持到内网
    return [{ address: '127.0.0.1', family: 4 }]
  }

  const resolved = await resolvePublicHttpUrl('https://rebind.example.test/audio.mp3', { lookupFn })
  assert.equal(dnsCalls, 1)
  assert.equal(resolved.address, '93.184.216.34')
  assert.equal(resolved.family, 4)

  const pinnedLookup = createPinnedLookup(resolved.url)
  // 单地址查询固定返回首次校验通过的公网 IP，不触发二次 DNS
  const single = await new Promise((resolve, reject) => {
    pinnedLookup('rebind.example.test', (err, addr, fam) => (err ? reject(err) : resolve({ addr, fam })))
  })
  assert.deepEqual(single, { addr: '93.184.216.34', fam: 4 })

  // Node 20+ autoSelectFamily ({ all: true }) 兼容返回数组
  const allRes = await new Promise((resolve, reject) => {
    pinnedLookup('rebind.example.test', { all: true }, (err, rows) => (err ? reject(err) : resolve(rows)))
  })
  assert.deepEqual(allRes, [{ address: '93.184.216.34', family: 4 }])
  assert.equal(dnsCalls, 1)

  // 主机名不匹配必须拒绝（防止 agent 被误复用到其他域名）
  await assert.rejects(
    () => new Promise((resolve, reject) => {
      pinnedLookup('other.example.test', (err, addr) => (err ? reject(err) : resolve(addr)))
    }),
    (e) => e instanceof SafeHttpUrlError,
  )

  // 若域名解析结果中混入私网/IPv4-mapped IPv6，必须直接拒绝
  await assert.rejects(
    () => resolvePublicHttpUrl('https://mixed.example.test/', {
      lookupFn: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '::ffff:7f00:1', family: 6 },
      ],
    }),
    (e) => e instanceof SafeHttpUrlError,
  )
})

test('safeNeedleGet uses pinned lookup, preserves Host header, strips cross-origin auth, and blocks private redirect', async (t) => {
  const seenRequests = []
  const server = http.createServer((req, res) => {
    seenRequests.push({
      url: req.url,
      host: req.headers.host,
      auth: req.headers.authorization || '',
    })
    if (req.url === '/ok') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('pinned-ok')
      return
    }
    if (req.url === '/redir-to-hop2') {
      res.writeHead(302, { Location: `http://hop2.invalid.test:${port}/ok` })
      res.end()
      return
    }
    if (req.url === '/redir-to-v6-loopback') {
      res.writeHead(302, { Location: 'http://[::ffff:7f00:1]/secret' })
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const { port } = server.address()

  // 构造模拟已校验的 pinned URL：域名为不存在的 *.invalid.test，pinned IP 指向本机测试服务
  // 证明实际连接完全走 pinned lookup 而不查询真实 DNS，且保留原始 Host 头
  const makePinnedTestValidator = () => async (raw) => {
    const u = new URL(raw)
    if (!u.hostname.endsWith('.invalid.test')) {
      return assertPublicHttpUrl(raw)
    }
    Object.defineProperty(u, Symbol.for('lemon.safeHttpUrl.pinnedDns'), {
      value: {
        hostname: u.hostname,
        address: '127.0.0.1',
        family: 4,
        addresses: [{ address: '127.0.0.1', family: 4 }],
      },
      enumerable: false,
      configurable: true,
    })
    return u
  }

  // 1) 直连 + Host 头保真
  const r1 = await safeNeedleGet(
    `http://pinned.invalid.test:${port}/ok`,
    { headers: { Authorization: 'Bearer secret-token' } },
    { assertUrlFn: makePinnedTestValidator() },
  )
  assert.equal(r1.statusCode, 200)
  assert.equal(String(r1.body), 'pinned-ok')
  assert.equal(seenRequests[0].host, `pinned.invalid.test:${port}`)
  assert.equal(seenRequests[0].auth, 'Bearer secret-token')

  // 2) 跨 origin 跳转：每跳独立重新绑定 pinned DNS 且剥离 Authorization
  const r2 = await safeNeedleGet(
    `http://hop1.invalid.test:${port}/redir-to-hop2`,
    { headers: { Authorization: 'Bearer secret-token' } },
    { assertUrlFn: makePinnedTestValidator() },
  )
  assert.equal(r2.statusCode, 200)
  assert.equal(seenRequests[seenRequests.length - 1].host, `hop2.invalid.test:${port}`)
  assert.equal(seenRequests[seenRequests.length - 1].auth, '')

  // 3) 跳转到十六进制 IPv4-mapped IPv6 回环地址，第二跳必须被 assertPublicHttpUrl 立即阻断
  await assert.rejects(
    () => safeNeedleGet(
      `http://hop1.invalid.test:${port}/redir-to-v6-loopback`,
      {},
      { assertUrlFn: makePinnedTestValidator() },
    ),
    (e) => e instanceof SafeHttpUrlError,
  )
})

test('playProxyHandler passes pinned agent/lookup derived from validated URL to upstream stream', async () => {
  let capturedOpts = null
  const fakeAssertUrl = async (raw) => {
    const u = await resolvePublicHttpUrl(raw, {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    return u.url
  }

  const handler = createPlayProxyHandler({
    assertUrlFn: fakeAssertUrl,
    resolveRedirectsFn: async (startUrl, _headers, { assertUrlFn, onValidated }) => {
      const v = await assertUrlFn(startUrl)
      onValidated?.(v)
      return v.href
    },
    getStreamFn: (_targetUrl, opts) => {
      capturedOpts = opts
      return {
        on() {},
        pipe() {},
        request: { destroy() {}, abort() {} },
        resume() {},
      }
    },
  })

  const req = {
    query: { url: 'https://cdn.example.test/song.mp3', source: 'kw' },
    headers: {},
    on() {},
    destroyed: false,
  }
  const res = {
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    on() {},
    status() { return this },
    json() { return this },
    setHeader() {},
  }

  await handler(req, res)
  assert.ok(capturedOpts?.agent, 'playProxyHandler should attach pinned agent')
  assert.equal(typeof capturedOpts?.lookup, 'function', 'playProxyHandler should attach pinned lookup')
  const resolved = await new Promise((resolve, reject) => {
    capturedOpts.lookup('cdn.example.test', (err, addr, fam) => (err ? reject(err) : resolve({ addr, fam })))
  })
  assert.deepEqual(resolved, { addr: '93.184.216.34', fam: 4 })
  assert.ok(createPinnedAgent(await fakeAssertUrl('https://cdn.example.test/a.mp3')))
})

test('createPinnedFetch enforces transport-level pinned DNS, cancels 3xx streams, and preserves Request redirect semantics', async (t) => {
  const seen = []
  let stream3xxClosedEarly = false
  let stream3xxChunks = 0

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8')
      seen.push({
        method: req.method,
        url: req.url,
        host: req.headers.host,
        auth: req.headers.authorization || '',
        cookie: req.headers.cookie || '',
        custom: req.headers['x-custom'] || '',
        body: bodyStr,
      })

      if (req.url === '/echo') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          method: req.method,
          host: req.headers.host,
          auth: req.headers.authorization || '',
          cookie: req.headers.cookie || '',
          custom: req.headers['x-custom'] || '',
          body: bodyStr,
        }))
        return
      }
      if (req.url === '/redir-307-cross') {
        res.writeHead(307, { Location: `http://hop2.invalid.test:${port}/echo` })
        res.end()
        return
      }
      if (req.url === '/redir-302-cross') {
        res.writeHead(302, { Location: `http://hop2.invalid.test:${port}/echo` })
        res.end()
        return
      }
      if (req.url === '/redir-302-stream') {
        res.writeHead(302, { Location: `http://hop2.invalid.test:${port}/echo` })
        res.flushHeaders()
        const bigChunk = Buffer.alloc(64 * 1024, 0x78)
        const timer = setInterval(() => {
          if (res.destroyed || res.writableEnded || stream3xxChunks >= 100) {
            clearInterval(timer)
            if (!res.writableEnded) res.end()
            return
          }
          stream3xxChunks += 1
          res.write(bigChunk)
        }, 10)
        req.on('close', () => {
          stream3xxClosedEarly = true
          clearInterval(timer)
        })
        return
      }
      if (req.url === '/redir-private') {
        res.writeHead(302, { Location: 'http://[::ffff:7f00:1]/secret' })
        res.end()
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const { port } = server.address()

  // 模拟真实 DNS Rebinding：assertUrlFn 为每个域名只查一次且固定绑定 127.0.0.1；
  // 若 transport 层绕过 pinned lookup 二次查系统 DNS，*.invalid.test 必然 ENOTFOUND 失败
  let validateCount = 0
  const pinnedValidator = async (raw) => {
    validateCount += 1
    const u = new URL(raw)
    if (!u.hostname.endsWith('.invalid.test')) {
      return assertPublicHttpUrl(raw)
    }
    Object.defineProperty(u, Symbol.for('lemon.safeHttpUrl.pinnedDns'), {
      value: {
        hostname: u.hostname,
        address: '127.0.0.1',
        family: 4,
        addresses: [{ address: '127.0.0.1', family: 4 }],
      },
      enumerable: false,
      configurable: true,
    })
    return u
  }

  const pinnedFetch = createPinnedFetch({ assertUrlFn: pinnedValidator })

  // 1) Request 对象经 307 跨源重定向：保留 POST / body / X-Custom，剥离 Authorization 与 Cookie，且保留目标 Host
  const req307 = new Request(`http://hop1.invalid.test:${port}/redir-307-cross`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer top-secret',
      Cookie: 'sid=abc',
      'X-Custom': 'keep-me',
      'Content-Type': 'text/plain',
    },
    body: 'hello-307-body',
  })
  const r307 = await pinnedFetch(req307)
  assert.equal(r307.status, 200)
  assert.equal(r307.redirected, true)
  const j307 = await r307.json()
  assert.equal(j307.method, 'POST')
  assert.equal(j307.body, 'hello-307-body')
  assert.equal(j307.custom, 'keep-me')
  assert.equal(j307.auth, '')
  assert.equal(j307.cookie, '')
  assert.equal(j307.host, `hop2.invalid.test:${port}`)

  // 2) Request 对象经 302 跨源重定向：POST 降级为 GET 并清空 body，剥离敏感头
  const req302 = new Request(`http://hop1.invalid.test:${port}/redir-302-cross`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer top-secret',
      Cookie: 'sid=abc',
      'X-Custom': 'keep-302',
    },
    body: 'should-be-dropped',
  })
  const r302 = await pinnedFetch(req302)
  assert.equal(r302.status, 200)
  const j302 = await r302.json()
  assert.equal(j302.method, 'GET')
  assert.equal(j302.body, '')
  assert.equal(j302.custom, 'keep-302')
  assert.equal(j302.auth, '')
  assert.equal(j302.cookie, '')

  // 3) 中间 3xx 流式大响应体立即销毁释放，不缓冲拖挂连接
  const t0 = Date.now()
  const rStream = await pinnedFetch(`http://hop1.invalid.test:${port}/redir-302-stream`)
  assert.equal(rStream.status, 200)
  assert.ok(Date.now() - t0 < 1000, '3xx streaming redirect must not wait for full 3xx body')
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(stream3xxClosedEarly, true, 'intermediate 3xx response stream must be destroyed')
  assert.ok(stream3xxChunks < 15, `3xx body should not be fully buffered (chunks=${stream3xxChunks})`)

  // 4) 重定向到私网/十六进制 IPv4-mapped IPv6 必须被阻断
  await assert.rejects(
    () => pinnedFetch(`http://hop1.invalid.test:${port}/redir-private`),
    /禁止访问/,
  )
  assert.ok(validateCount >= 7)
})

test('cross-origin redirects in safeNeedleGet and createPinnedFetch strip non-standard credential headers (X-API-Key, X-Auth-Token, etc.)', async (t) => {
  // 规则单测：覆盖标准与常见非标准凭据头，同时放行普通业务头
  for (const h of [
    'Authorization', 'Cookie', 'Proxy-Authorization', 'Host',
    'X-API-Key', 'api-key', 'apikey', 'X-Auth-Token', 'X-Access-Token',
    'X-Token', 'X-Secret', 'X-CSRF-Token', 'X-XSRF-Token', 'X-Session-Id',
    'auth_token', 'session_id',
  ]) {
    assert.equal(isCrossOriginSensitiveHeader(h), true, `Expected sensitive header: ${h}`)
  }
  for (const h of ['Accept', 'User-Agent', 'X-Custom', 'X-Request-Id', 'Range']) {
    assert.equal(isCrossOriginSensitiveHeader(h), false, `Expected non-sensitive header: ${h}`)
  }

  const srv = http.createServer((req, res) => {
    if (req.url === '/echo') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        host: req.headers.host || '',
        authorization: req.headers.authorization || '',
        xApiKey: req.headers['x-api-key'] || '',
        xAuthToken: req.headers['x-auth-token'] || '',
        xCsrfToken: req.headers['x-csrf-token'] || '',
        xSessionId: req.headers['x-session-id'] || '',
        xCustom: req.headers['x-custom'] || '',
      }))
      return
    }
    if (req.url === '/redir-cross') {
      res.writeHead(302, { Location: `http://hop2.invalid.test:${port}/echo` })
      res.end()
      return
    }
    if (req.url === '/redir-same') {
      res.writeHead(302, { Location: `http://hop1.invalid.test:${port}/echo` })
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  const { port } = srv.address()

  const pinnedValidator = async (raw) => {
    const u = new URL(raw)
    if (!u.hostname.endsWith('.invalid.test')) return assertPublicHttpUrl(raw)
    Object.defineProperty(u, Symbol.for('lemon.safeHttpUrl.pinnedDns'), {
      value: {
        hostname: u.hostname,
        address: '127.0.0.1',
        family: 4,
        addresses: [{ address: '127.0.0.1', family: 4 }],
      },
      enumerable: false,
      configurable: true,
    })
    return u
  }

  const reqHeaders = {
    Authorization: 'Bearer secret-token',
    'X-API-Key': 'api-key-123',
    'X-Auth-Token': 'auth-token-456',
    'X-CSRF-Token': 'csrf-789',
    'X-Session-Id': 'sess-000',
    'X-Custom': 'keep-me',
  }

  // 1) safeNeedleGet 跨 origin 重定向剥离 X-API-Key / X-Auth-Token 等非标准凭据头，保留 X-Custom
  const nrCross = await safeNeedleGet(
    `http://hop1.invalid.test:${port}/redir-cross`,
    { headers: reqHeaders },
    { assertUrlFn: pinnedValidator },
  )
  assert.equal(nrCross.statusCode, 200)
  const njCross = typeof nrCross.body === 'string' ? JSON.parse(nrCross.body) : nrCross.body
  assert.equal(njCross.host, `hop2.invalid.test:${port}`)
  assert.equal(njCross.authorization, '')
  assert.equal(njCross.xApiKey, '')
  assert.equal(njCross.xAuthToken, '')
  assert.equal(njCross.xCsrfToken, '')
  assert.equal(njCross.xSessionId, '')
  assert.equal(njCross.xCustom, 'keep-me')

  // 2) createPinnedFetch 跨 origin 重定向同样剥离 X-API-Key / X-Auth-Token 等非标准凭据头
  const pinnedFetch = createPinnedFetch({ assertUrlFn: pinnedValidator })
  const frCross = await pinnedFetch(`http://hop1.invalid.test:${port}/redir-cross`, { headers: reqHeaders })
  assert.equal(frCross.status, 200)
  const fjCross = await frCross.json()
  assert.equal(fjCross.host, `hop2.invalid.test:${port}`)
  assert.equal(fjCross.authorization, '')
  assert.equal(fjCross.xApiKey, '')
  assert.equal(fjCross.xAuthToken, '')
  assert.equal(fjCross.xCsrfToken, '')
  assert.equal(fjCross.xSessionId, '')
  assert.equal(fjCross.xCustom, 'keep-me')

  // 3) 同 origin 重定向仍保留合法凭据头
  const frSame = await pinnedFetch(`http://hop1.invalid.test:${port}/redir-same`, { headers: reqHeaders })
  assert.equal(frSame.status, 200)
  const fjSame = await frSame.json()
  assert.equal(fjSame.xApiKey, 'api-key-123')
  assert.equal(fjSame.xAuthToken, 'auth-token-456')
})

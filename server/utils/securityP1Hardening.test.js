import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import express from 'express'
import { initDB, getDB } from '../db.js'
import { createUser } from './auth.js'
import {
  addMusicPath,
  addPersonalMusicPath,
  setDownloadSavePath,
  setPathsAccessPolicy,
  setPersonalDownloadSavePath,
} from './filePaths.js'
import { libraryRouter, isDeletableMediaFilename } from '../routes/library.js'
import { sourceRouter } from '../routes/source.js'
import { backupRouter } from '../routes/backup.js'
import { loadSource, unloadSource, requestSource } from '../sourceManager.js'
import { recordSourceFault, getSourceFault, clearSourceFault } from '../sourceFault.js'
import {
  recordSourceHealthOutcome,
  getAllSourceHealth,
  getSourceHealth,
  getSourceShortCooldown,
  clearSourceHealth,
  clearSourceShortCooldown,
} from './sourceHealth.js'
import { saveActiveSourceIds } from './activeSources.js'
import {
  buildPlayUrlCacheKey,
  setCachedPlayUrl,
  getCachedPlayUrl,
  trimPlayUrlCache,
} from './playUrlCache.js'
import { createSandboxRequire } from './lxSourceRuntime.js'
import { createCerumusicApi } from './ceruSourceRuntime.js'
import {
  createMusicFreeModules,
  createSafeAxiosInstance,
  resolveAxiosRequestUrl,
} from './musicFreeRuntime.js'
import { assertPublicHttpUrl } from './safeHttpUrl.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-p1-sec-test-'))
const configDir = path.join(tmpRoot, 'config')
const sharedMusicDir = path.join(tmpRoot, 'shared-music')
const sharedDownloadDir = path.join(tmpRoot, 'shared-downloads')
const alicePersonalMusicDir = path.join(tmpRoot, 'alice-personal-music')
const alicePersonalDownloadDir = path.join(sharedDownloadDir, 'alice')
const bobPersonalDownloadDir = path.join(sharedDownloadDir, 'bob')
const outsideDir = path.join(tmpRoot, 'outside-secret')

for (const d of [
  configDir,
  sharedMusicDir,
  sharedDownloadDir,
  alicePersonalMusicDir,
  alicePersonalDownloadDir,
  bobPersonalDownloadDir,
  outsideDir,
]) {
  fs.mkdirSync(d, { recursive: true })
}

const prevEnv = {
  CONFIG_PATH: process.env.CONFIG_PATH,
  DOWNLOAD_PATH: process.env.DOWNLOAD_PATH,
  MUSIC_PATH: process.env.MUSIC_PATH,
  LEMON_NATIVE: process.env.LEMON_NATIVE,
}

process.env.CONFIG_PATH = configDir
process.env.DOWNLOAD_PATH = sharedDownloadDir
process.env.MUSIC_PATH = sharedMusicDir
process.env.LEMON_NATIVE = '1'

let adminUser
let normalUser
let sharedOnlyUser
let apiServer
let apiBaseUrl = ''

async function callApi(routePath, { method = 'POST', user, body, headers = {} } = {}) {
  const resp = await fetch(`${apiBaseUrl}${routePath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-test-user-id': String(user?.id || ''),
      'x-test-user-role': String(user?.role || ''),
      ...headers,
    },
    ...(method !== 'GET' && method !== 'HEAD' ? { body: JSON.stringify(body ?? {}) } : {}),
  })
  const text = await resp.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: resp.status, json, text }
}

test.before(async () => {
  initDB(configDir)
  adminUser = createUser({ username: 'sec_admin', password: 'Pass123456!', role: 'admin' })
  normalUser = createUser({ username: 'alice', password: 'Pass123456!', role: 'user' })
  sharedOnlyUser = createUser({ username: 'charlie', password: 'Pass123456!', role: 'user' })

  addMusicPath(sharedMusicDir)
  setDownloadSavePath(sharedDownloadDir)

  // alice 拥有个人策略 + 独立个人音乐库 + 个人下载子目录
  setPathsAccessPolicy(normalUser.id, 'personal')
  setPersonalDownloadSavePath(normalUser.id, alicePersonalDownloadDir, { enable: true })
  addPersonalMusicPath(normalUser.id, alicePersonalMusicDir)

  // charlie 被锁定为共享目录策略
  setPathsAccessPolicy(sharedOnlyUser.id, 'shared')

  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    const uid = req.headers['x-test-user-id']
    const role = req.headers['x-test-user-role']
    if (uid) req.user = { id: String(uid), role: String(role || 'user'), username: 'test' }
    next()
  })
  app.use('/api/library', libraryRouter)
  app.use('/api/source', sourceRouter)
  app.use('/api/backup', backupRouter)

  apiServer = http.createServer(app)
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve))
  const { port } = apiServer.address()
  apiBaseUrl = `http://127.0.0.1:${port}`
})

test.after(async () => {
  unloadSource()
  try { clearSourceFault() } catch {}
  if (apiServer) {
    await new Promise((resolve) => apiServer.close(resolve))
  }
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
})

// ==================== BUG-003 残余测试 ====================

test('BUG-003: isDeletableMediaFilename allows audio/lyrics and rejects non-media files', () => {
  assert.equal(isDeletableMediaFilename('/music/song.mp3'), true)
  assert.equal(isDeletableMediaFilename('/music/song.FLAC'), true)
  assert.equal(isDeletableMediaFilename('/music/song.opus'), true)
  assert.equal(isDeletableMediaFilename('/music/song.lrc'), true)
  assert.equal(isDeletableMediaFilename('/music/lx-music.db'), false)
  assert.equal(isDeletableMediaFilename('/music/data.sqlite'), false)
  assert.equal(isDeletableMediaFilename('/music/config.json'), false)
  assert.equal(isDeletableMediaFilename('/music/source.js'), false)
  assert.equal(isDeletableMediaFilename('/music/.env'), false)
  assert.equal(isDeletableMediaFilename('/music/.mp3'), false)
  assert.equal(isDeletableMediaFilename('/music/README'), false)
})

test('BUG-003: delete-files rejects non-media extensions and protected directories even for admin', async () => {
  const dbFile = path.join(sharedMusicDir, 'fake.db')
  const jsonFile = path.join(sharedMusicDir, 'backup.json')
  const jsFile = path.join(sharedMusicDir, 'script.js')
  const envFile = path.join(sharedMusicDir, '.env')
  const backupDir = path.join(sharedDownloadDir, 'lemon-backups')
  fs.mkdirSync(backupDir, { recursive: true })
  const backupMp3 = path.join(backupDir, 'sneaky.mp3')
  const cfgMp3 = path.join(configDir, 'in-config.mp3')

  for (const f of [dbFile, jsonFile, jsFile, envFile, backupMp3, cfgMp3]) {
    fs.writeFileSync(f, 'keep-me')
  }

  const res = await callApi('/api/library/delete-files', {
    user: adminUser,
    body: { filePaths: [dbFile, jsonFile, jsFile, envFile, backupMp3, cfgMp3] },
  })
  assert.equal(res.status, 200)
  assert.equal(res.json.deleted, 0)
  assert.equal(res.json.failed, 6)
  for (const f of [dbFile, jsonFile, jsFile, envFile, backupMp3, cfgMp3]) {
    assert.equal(fs.existsSync(f), true, `Protected/non-media file must survive: ${f}`)
  }
})

test('BUG-003: normal user cannot delete shared library/download or other user files, only own personal media', async () => {
  const sharedTrack = path.join(sharedMusicDir, 'shared-song.mp3')
  const sharedSubDir = path.join(sharedMusicDir, 'pop')
  fs.mkdirSync(sharedSubDir, { recursive: true })
  const sharedSubTrack = path.join(sharedSubDir, 'sub-song.mp3')
  const sharedDlTrack = path.join(sharedDownloadDir, 'root-dl.mp3')
  const bobTrack = path.join(bobPersonalDownloadDir, 'bob-only.mp3')
  const aliceMusicTrack = path.join(alicePersonalMusicDir, 'alice-own.flac')
  const aliceMusicLrc = path.join(alicePersonalMusicDir, 'alice-own.lrc')
  const aliceDlTrack = path.join(alicePersonalDownloadDir, 'alice-dl.mp3')

  for (const f of [sharedTrack, sharedSubTrack, sharedDlTrack, bobTrack, aliceMusicTrack, aliceMusicLrc, aliceDlTrack]) {
    fs.writeFileSync(f, 'audio-bytes')
  }

  // 即便普通用户手动把共享音乐库子目录加入其个人路径列表，也绝不能借此删除共享库文件
  addPersonalMusicPath(normalUser.id, sharedSubDir)

  // 1) 普通用户尝试删共享库、共享库子目录、共享下载根目录、其他用户目录 -> 全部拒绝
  const deniedRes = await callApi('/api/library/delete-files', {
    user: normalUser,
    body: { filePaths: [sharedTrack, sharedSubTrack, sharedDlTrack, bobTrack] },
  })
  assert.equal(deniedRes.status, 200)
  assert.equal(deniedRes.json.deleted, 0)
  assert.equal(deniedRes.json.failed, 4)
  for (const f of [sharedTrack, sharedSubTrack, sharedDlTrack, bobTrack]) {
    assert.equal(fs.existsSync(f), true, `Normal user must not delete: ${f}`)
  }

  // 2) shared 策略用户不能删除共享库文件
  const sharedPolicyRes = await callApi('/api/library/delete-files', {
    user: sharedOnlyUser,
    body: { filePaths: [sharedTrack] },
  })
  assert.equal(sharedPolicyRes.json.deleted, 0)
  assert.equal(fs.existsSync(sharedTrack), true)

  // 3) 普通用户可删除自己个人音乐库与个人下载目录内的合法音频与歌词
  const allowedRes = await callApi('/api/library/delete-files', {
    user: normalUser,
    body: { filePaths: [aliceMusicTrack, aliceMusicLrc, aliceDlTrack] },
  })
  assert.equal(allowedRes.status, 200)
  assert.equal(allowedRes.json.deleted, 3)
  assert.equal(allowedRes.json.failed, 0)
  assert.equal(fs.existsSync(aliceMusicTrack), false)
  assert.equal(fs.existsSync(aliceMusicLrc), false)
  assert.equal(fs.existsSync(aliceDlTrack), false)

  // 4) 管理员可以删除共享库与共享下载目录内的合法音频
  const adminRes = await callApi('/api/library/delete-files', {
    user: adminUser,
    body: { filePaths: [sharedTrack, sharedDlTrack] },
  })
  assert.equal(adminRes.status, 200)
  assert.equal(adminRes.json.deleted, 2)
  assert.equal(fs.existsSync(sharedTrack), false)
  assert.equal(fs.existsSync(sharedDlTrack), false)
})

test('BUG-003: symlink escape and allowMissing boundaries are strictly enforced', async () => {
  const outsideTarget = path.join(outsideDir, 'precious.mp3')
  fs.writeFileSync(outsideTarget, 'do-not-delete')

  // 文件符号链接指向允许根目录外
  const fileSymlink = path.join(alicePersonalMusicDir, 'symlink-escape.mp3')
  fs.symlinkSync(outsideTarget, fileSymlink)

  // 目录符号链接指向允许根目录外
  const dirSymlink = path.join(alicePersonalMusicDir, 'dir-escape')
  fs.symlinkSync(outsideDir, dirSymlink)
  const viaDirSymlink = path.join(dirSymlink, 'precious.mp3')
  const ghostViaDirSymlink = path.join(dirSymlink, 'ghost-outside.mp3')

  // 合法缺失媒体文件（幽灵记录）与非法缺失文件
  const validGhost = path.join(alicePersonalMusicDir, 'ghost-valid.mp3')
  const sharedGhost = path.join(sharedMusicDir, 'ghost-shared.mp3')
  const nonMediaGhost = path.join(alicePersonalMusicDir, 'ghost.json')

  const res = await callApi('/api/library/delete-files', {
    user: normalUser,
    body: {
      filePaths: [
        fileSymlink,
        viaDirSymlink,
        ghostViaDirSymlink,
        sharedGhost,
        nonMediaGhost,
        validGhost,
      ],
    },
  })
  assert.equal(res.status, 200)
  assert.equal(res.json.deleted, 1)
  assert.equal(res.json.failed, 5)
  assert.equal(res.json.data.deleted[0], path.resolve(validGhost))
  assert.equal(fs.existsSync(outsideTarget), true)
  assert.equal(fs.lstatSync(fileSymlink).isSymbolicLink(), true)
})

// ==================== BUG-006 残余测试 ====================

test('BUG-006: all source write/management endpoints enforce requireAdmin and import trust confirmation', async () => {
  const adminOnlyCalls = [
    ['POST', '/api/source/import', { script: '/* @name t */', confirmTrusted: true }],
    ['POST', '/api/source/import-url', { url: 'https://example.com/a.js', confirmTrusted: true }],
    ['POST', '/api/source/check-updates', {}],
    ['POST', '/api/source/update/nonexistent', {}],
    ['DELETE', '/api/source/nonexistent', {}],
    ['POST', '/api/source/batch/delete', { ids: ['nonexistent'] }],
    ['GET', '/api/source/export-all', null],
    ['GET', '/api/source/nonexistent/export', null],
    ['PUT', '/api/source/default-active', { ids: [] }],
    ['POST', '/api/source/health/clear', { sourceId: 'x' }],
    ['POST', '/api/source/probe/config', { enabled: false }],
    ['POST', '/api/source/probe/run', {}],
    ['POST', '/api/source/fault/delete', {}],
    ['POST', '/api/source/fault/reimport', {}],
    ['POST', '/api/source/refresh-meta', {}],
  ]

  for (const [method, routePath, body] of adminOnlyCalls) {
    const res = await callApi(routePath, { method, user: normalUser, body })
    assert.equal(res.status, 403, `Normal user must receive 403 for ${method} ${routePath}, got ${res.status}`)
  }

  // 管理员未勾选信任确认时导入必须被拒绝
  const noTrustImport = await callApi('/api/source/import', {
    method: 'POST',
    user: adminUser,
    body: { script: '/* @name no-trust */' },
  })
  assert.equal(noTrustImport.status, 400)
  assert.equal(noTrustImport.json.code, 'SOURCE_TRUST_REQUIRED')

  const noTrustUrl = await callApi('/api/source/import-url', {
    method: 'POST',
    user: adminUser,
    body: { url: 'https://example.com/source.js' },
  })
  assert.equal(noTrustUrl.status, 400)
  assert.equal(noTrustUrl.json.code, 'SOURCE_TRUST_REQUIRED')

  // P2-1: POST /api/source/update/:id 未传 confirmTrusted 必须拒绝
  const noTrustUpdate = await callApi('/api/source/update/nonexistent', {
    method: 'POST',
    user: adminUser,
    body: {},
  })
  assert.equal(noTrustUpdate.status, 400)
  assert.equal(noTrustUpdate.json.code, 'SOURCE_TRUST_REQUIRED')

  const trustedUpdateMissing = await callApi('/api/source/update/nonexistent', {
    method: 'POST',
    user: adminUser,
    body: { confirmTrusted: true },
  })
  assert.equal(trustedUpdateMissing.status, 404)

  // P2-1: POST /api/backup/import 含可执行音源脚本时管理员未传 confirmTrusted 必须拒绝，不含脚本的普通备份不受影响
  const backupWithSources = {
    data: {
      playlists: [{ id: 'pl_trust_1', name: 'TrustTest', songs: [] }],
      sources: [
        {
          id: 'backup_src_trust_01',
          name: 'BackupSrc',
          script: '/* @name BackupSrc */ module.exports = { platform: "BackupSrc", getMediaSource() {} }',
        },
      ],
    },
  }
  const noTrustBackup = await callApi('/api/backup/import', {
    method: 'POST',
    user: adminUser,
    body: backupWithSources,
  })
  assert.equal(noTrustBackup.status, 400)
  assert.equal(noTrustBackup.json.code, 'SOURCE_TRUST_REQUIRED')
  assert.equal(getDB().prepare('SELECT id FROM user_apis WHERE id = ?').get('backup_src_trust_01'), undefined)

  // 带 confirmTrusted: true 时恢复成功
  const trustedBackup = await callApi('/api/backup/import', {
    method: 'POST',
    user: adminUser,
    body: { ...backupWithSources, confirmTrusted: true },
  })
  assert.equal(trustedBackup.status, 200)
  assert.equal(trustedBackup.json.imported.sources, 1)
  assert.ok(getDB().prepare('SELECT id FROM user_apis WHERE id = ?').get('backup_src_trust_01'))
  getDB().prepare('DELETE FROM user_apis WHERE id = ?').run('backup_src_trust_01')

  // 不含可执行源脚本的普通备份无需 confirmTrusted
  const plainBackup = await callApi('/api/backup/import', {
    method: 'POST',
    user: adminUser,
    body: {
      data: {
        playlists: [{ id: 'pl_plain_1', name: 'PlainBackup', songs: [] }],
      },
    },
  })
  assert.equal(plainBackup.status, 200)
  assert.equal(plainBackup.json.ok, true)
})

test('P1-4: normal user forged /api/source/health/report cannot pollute global health, cooldown, or play cache', async () => {
  trimPlayUrlCache(0)
  const srcId = 'sec_test_src_health_iso'
  clearSourceHealth(srcId)
  clearSourceShortCooldown(srcId)
  getDB().prepare(`
    INSERT OR REPLACE INTO user_apis (id, name, description, script, author, version, homepage, sources)
    VALUES (?, 'HealthIsoSrc', '', '', '', '1.0.0', '', '{}')
  `).run(srcId)
  saveActiveSourceIds([srcId], normalUser.id)

  const ckTx = buildPlayUrlCacheKey('tx', 'song_iso_1', '320k')
  setCachedPlayUrl(ckTx, '/api/play/proxy?url=valid-tx', { sourceId: srcId, platform: 'tx' })

  try {
    // 普通用户反复伪造 <5s 试听上报 8 次：接口返回 200 noop，但全站健康度、短冷却、播放缓存必须零变更
    for (let i = 0; i < 8; i += 1) {
      const r = await callApi('/api/source/health/report', {
        method: 'POST',
        user: normalUser,
        body: {
          sourceId: srcId,
          isPreview: true,
          platform: 'tx',
          songId: 'song_iso_1',
          quality: '320k',
          actualSec: 1.5,
          expectedSec: 210,
        },
      })
      assert.equal(r.status, 200)
      assert.equal(r.json.ok, true)
      assert.equal(r.json.scope, 'noop')
    }
    assert.equal(getSourceHealth(srcId), null, 'Normal user must not write global source.health')
    assert.equal(getSourceShortCooldown(srcId, 'tx').active, false, 'Normal user must not trigger global cooldown')
    assert.equal(getCachedPlayUrl(ckTx), '/api/play/proxy?url=valid-tx', 'Normal user must not clear global play cache')

    // 管理员上报仍正常生效全局健康度、短冷却与缓存清理
    const a1 = await callApi('/api/source/health/report', {
      method: 'POST',
      user: adminUser,
      body: { sourceId: srcId, isPreview: true, platform: 'tx', songId: 'song_iso_1', quality: '320k', actualSec: 1.8 },
    })
    const a2 = await callApi('/api/source/health/report', {
      method: 'POST',
      user: adminUser,
      body: { sourceId: srcId, isPreview: true, platform: 'tx', actualSec: 1.9 },
    })
    assert.equal(a1.status, 200)
    assert.equal(a2.status, 200)
    assert.equal(a2.json.scope, 'global')
    assert.equal(getSourceShortCooldown(srcId, 'tx').active, true)
    assert.equal(getCachedPlayUrl(ckTx), '')
  } finally {
    clearSourceHealth(srcId)
    clearSourceShortCooldown(srcId)
    getDB().prepare('DELETE FROM user_apis WHERE id = ?').run(srcId)
  }
})

test('BUG-006: normal user dismiss fault/health cannot wipe global admin state', async () => {
  // 写入一条故障与健康记录
  const srcId = 'sec_test_src_state'
  getDB().prepare(`
    INSERT OR REPLACE INTO user_apis (id, name, description, script, author, version, homepage, sources)
    VALUES (?, 'TestSrc', '', '', '', '1.0.0', '', '{}')
  `).run(srcId)
  recordSourceFault(srcId, new Error('simulated init error'))
  recordSourceHealthOutcome(srcId, true, 'kw', adminUser.id)
  recordSourceHealthOutcome(srcId, true, 'kw', adminUser.id)
  recordSourceHealthOutcome(srcId, true, 'kw', adminUser.id)

  assert.equal(getSourceFault()?.id, srcId)
  const beforeHealth = getAllSourceHealth()[srcId]
  assert.ok(beforeHealth)

  // 普通用户 dismiss 故障与健康：不报错，但不清全站状态
  const d1 = await callApi('/api/source/fault/dismiss', { method: 'POST', user: normalUser })
  assert.equal(d1.status, 200)
  assert.equal(getSourceFault()?.id, srcId)

  const d2 = await callApi('/api/source/health/dismiss', {
    method: 'POST',
    user: normalUser,
    body: { sourceId: srcId },
  })
  assert.equal(d2.status, 200)
  assert.equal(Boolean(getAllSourceHealth()[srcId]?.dismissedAt), false)

  // 管理员可清除
  const d3 = await callApi('/api/source/fault/dismiss', { method: 'POST', user: adminUser })
  assert.equal(d3.status, 200)
  assert.equal(getSourceFault(), null)
  clearSourceHealth(srcId)
  getDB().prepare('DELETE FROM user_apis WHERE id = ?').run(srcId)
})

test('BUG-006: vm runtime narrows accidental prototype pollution/require/process surface and enforces SSRF/pinned-DNS on built-in network exits', async () => {
  // 1) createSandboxRequire 拒绝危险模块与原型链键
  const req = createSandboxRequire()
  assert.throws(() => req('fs'), /Cannot find module/)
  assert.throws(() => req('child_process'), /Cannot find module/)
  assert.throws(() => req('node:net'), /Cannot find module/)
  assert.throws(() => req('constructor'), /Cannot find module/)
  assert.throws(() => req('toString'), /Cannot find module/)

  // 2) LX 脚本保持兼容且无 process/require/Buffer 全局，且 lx.request & fetch 阻断内网/IPv4-mapped IPv6
  const lxId = 'sec_test_lx_compat'
  const lxScript = `
    /*!
     * @name SecTestLX
     * @version 1.0.0
     */
    const { EVENT_NAMES, on, send, request } = globalThis.lx
    on(EVENT_NAMES.request, ({ action, info }) => {
      if (action === 'musicUrl') {
        if (info?.probe === 'globals') {
          const qs = 'hasProcess=' + (typeof process !== 'undefined')
            + '&hasRequire=' + (typeof require !== 'undefined')
            + '&hasBuffer=' + (typeof Buffer !== 'undefined')
          return Promise.resolve('https://cdn.example.com/probe.mp3?' + qs)
        }
        if (info?.probe === 'ssrf-request') {
          return new Promise((resolve, reject) => {
            request('http://[::ffff:7f00:1]/secret', {}, (err) => {
              if (err) reject(err)
              else resolve('unexpected-ok')
            })
          })
        }
        if (info?.probe === 'ssrf-fetch') {
          return fetch('http://169.254.169.254/latest/meta-data/')
        }
        return Promise.resolve('https://cdn.example.com/demo.mp3')
      }
      return Promise.reject(new Error('unsupported'))
    })
    send(EVENT_NAMES.inited, {
      sources: { kw: { name: '酷我', type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } }
    })
  `
  await loadSource(lxId, lxScript)
  try {
    const globalsUrl = await requestSource('kw', 'musicUrl', { probe: 'globals' }, { allowedSourceIds: [lxId] })
    const sp = new URL(globalsUrl).searchParams
    assert.equal(sp.get('hasProcess'), 'false')
    assert.equal(sp.get('hasRequire'), 'false')
    assert.equal(sp.get('hasBuffer'), 'false')

    await assert.rejects(
      () => requestSource('kw', 'musicUrl', { probe: 'ssrf-request' }, { allowedSourceIds: [lxId] }),
      /禁止访问/,
    )
    await assert.rejects(
      () => requestSource('kw', 'musicUrl', { probe: 'ssrf-fetch' }, { allowedSourceIds: [lxId] }),
      /禁止访问/,
    )
  } finally {
    unloadSource(lxId)
  }

  // 3) MusicFree 脚本使用独立 vm realm（减少常规脚本意外污染宿主原型链，非防恶意脚本逃逸的安全沙箱），process 只读冻结且空 env
  const mfId = 'sec_test_mf_isolation'
  const mfScript = `
    Object.prototype.__lemonHostLeakTest = 'polluted'
    let envFrozen = false
    try {
      process.env.INJECTED = '1'
    } catch {}
    envFrozen = process.env.INJECTED === undefined && Object.keys(process.env).length === 0
    let fsBlocked = false
    try { require('fs') } catch { fsBlocked = true }
    const CryptoJS = require('crypto-js')
    const md5Ok = CryptoJS.MD5('abc').toString().length === 32
    module.exports = {
      platform: 'SecTestMF',
      version: '1.0.0',
      async getMediaSource() {
        return { url: 'https://cdn.example.com/' + envFrozen + '-' + fsBlocked + '-' + md5Ok + '.mp3' }
      },
    }
  `
  const mfSources = await loadSource(mfId, mfScript)
  try {
    assert.equal(Object.prototype.__lemonHostLeakTest, undefined, 'Host Object.prototype must not be polluted')
    const platKey = Object.keys(mfSources)[0]
    const out = await requestSource(platKey, 'musicUrl', { id: '1' }, { allowedSourceIds: [mfId] })
    assert.equal(out?.url, 'https://cdn.example.com/true-true-true.mp3')
  } finally {
    unloadSource(mfId)
    delete Object.prototype.__lemonHostLeakTest
  }

  // 4) CeruMusic 与 MusicFree 网络出口均阻断内网/云元数据/十六进制 IPv4-mapped IPv6
  const ceru = createCerumusicApi()
  await assert.rejects(() => ceru.request('http://127.0.0.1/secret'), /禁止访问/)
  await assert.rejects(() => ceru.request('http://[::ffff:a9fe:a9fe]/latest/meta-data/'), /禁止访问/)

  const mfMods = createMusicFreeModules({ pluginId: 'sec-test' })
  await assert.rejects(() => mfMods.axios.get('http://127.0.0.1/secret'), /禁止访问/)
  await assert.rejects(() => mfMods.axios.get('http://[::ffff:7f00:1]/admin'), /禁止访问/)
})

test('P1-2 & P2-5: MusicFree axios rejects socketPath/proxy/adapter/transport/lookup bypasses and matches Axios baseURL combine semantics', async (t) => {
  // 1) resolveAxiosRequestUrl 对齐 Axios combineURLs 语义：baseURL 带路径 + /relative 保留基础路径
  assert.equal(
    resolveAxiosRequestUrl({ baseURL: 'https://api.example.com/v1', url: '/search' }),
    'https://api.example.com/v1/search',
  )
  assert.equal(
    resolveAxiosRequestUrl({ baseURL: 'https://api.example.com/v1/', url: '/search' }),
    'https://api.example.com/v1/search',
  )
  assert.equal(
    resolveAxiosRequestUrl({ baseURL: 'https://api.example.com/v1', url: 'tracks/list' }),
    'https://api.example.com/v1/tracks/list',
  )
  assert.equal(
    resolveAxiosRequestUrl({ baseURL: 'https://api.example.com/v1', url: 'https://other.example.com/x' }),
    'https://other.example.com/x',
  )

  const seen = []
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, path: req.url, host: req.headers.host }))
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

  const ax = createSafeAxiosInstance({ assertUrlFn: pinnedValidator })

  // 2) P1-2: 显式拒绝所有传输旁路选项（含 socketPath / proxy / transport / lookup / adapter / httpVersion / beforeRedirect）
  const bypassCases = [
    { socketPath: '/tmp/test.sock' },
    { proxy: { host: '127.0.0.1', port: 8080 } },
    { proxy: true },
    { transport: { request: () => {} } },
    { lookup: (_h, _o, cb) => cb(null, '127.0.0.1', 4) },
    { adapter: 'fetch' },
    { adapter: async () => ({ status: 200, data: 'bypassed' }) },
    { httpVersion: 2 },
    { beforeRedirect: () => {} },
  ]
  for (const badOpts of bypassCases) {
    await assert.rejects(
      () => ax.get(`http://api.invalid.test:${port}/v1/search`, badOpts),
      /禁止/,
      `Expected axios bypass option to be rejected: ${Object.keys(badOpts).join(',')}`,
    )
  }

  // 子实例 axios.create() 同样受控
  const childAx = ax.create({ baseURL: `http://api.invalid.test:${port}/v1` })
  await assert.rejects(
    () => childAx.get('/search', { socketPath: '/tmp/test.sock' }),
    /禁止/,
  )
  await assert.rejects(
    () => childAx.get('//127.0.0.1/secret'),
    /禁止访问/,
  )

  // 3) P2-5: 真实请求中 baseURL 带路径 + /relative 正确命中 /v1/search?q=lemon，且调用方自定义 httpAgent 被强制覆写为 Pinned Agent
  const fakeAgent = new http.Agent({
    lookup: (_h, _o, cb) => cb(new Error('caller agent must be overridden')),
  })
  const resp = await childAx.get('/search', {
    params: { q: 'lemon' },
    httpAgent: fakeAgent,
  })
  assert.equal(resp.status, 200)
  assert.equal(resp.data.path, '/v1/search?q=lemon')
  assert.equal(resp.data.host, `api.invalid.test:${port}`)
  assert.equal(seen[seen.length - 1].url, '/v1/search?q=lemon')
})

test('P2-2 & P1-3/P2-3: lx.request and sandboxFetch follow 301/302/307/308 redirects with pinned DNS and block private redirect targets', async (t) => {
  const srv = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8')
      if (req.url === '/final') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          method: req.method,
          host: req.headers.host,
          auth: req.headers.authorization || '',
          body: bodyStr,
        }))
        return
      }
      if (req.url === '/r301') {
        res.writeHead(301, { Location: `http://cdn2.invalid.test:${port}/final` })
        res.end()
        return
      }
      if (req.url === '/r302') {
        res.writeHead(302, { Location: `http://cdn2.invalid.test:${port}/final` })
        res.end()
        return
      }
      if (req.url === '/r307') {
        res.writeHead(307, { Location: `http://cdn2.invalid.test:${port}/final` })
        res.end()
        return
      }
      if (req.url === '/r308') {
        res.writeHead(308, { Location: `http://cdn2.invalid.test:${port}/final` })
        res.end()
        return
      }
      if (req.url === '/r-private') {
        res.writeHead(302, { Location: 'http://127.0.0.1:9/internal' })
        res.end()
        return
      }
      res.writeHead(404)
      res.end()
    })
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

  const lxId = 'sec_test_lx_redirects'
  const lxScript = `
    /*!
     * @name SecTestLxRedir
     * @version 1.0.0
     */
    const { EVENT_NAMES, on, send, request } = globalThis.lx
    on(EVENT_NAMES.request, ({ action, info }) => {
      if (action !== 'musicUrl') return Promise.reject(new Error('unsupported'))
      if (info.mode === 'lx-req') {
        return new Promise((resolve, reject) => {
          request(info.target, {
            method: info.method || 'GET',
            headers: info.headers || {},
            ...(info.body ? { body: info.body } : {}),
          }, (err, resp, body) => {
            if (err) return reject(err)
            const q = new URLSearchParams({
              status: String(resp.statusCode),
              method: String(body?.method || ''),
              host: String(body?.host || ''),
              auth: String(body?.auth || ''),
              body: String(body?.body || ''),
            })
            resolve('https://cdn.example.com/ok.mp3?' + q.toString())
          })
        })
      }
      if (info.mode === 'fetch-req') {
        const reqObj = new Request(info.target, {
          method: info.method || 'POST',
          headers: info.headers || {},
          body: info.body || undefined,
        })
        return fetch(reqObj).then((r) => r.json()).then((data) => {
          const q = new URLSearchParams({
            method: String(data.method || ''),
            host: String(data.host || ''),
            auth: String(data.auth || ''),
            body: String(data.body || ''),
          })
          return 'https://cdn.example.com/ok.mp3?' + q.toString()
        })
      }
      return Promise.reject(new Error('unknown mode'))
    })
    send(EVENT_NAMES.inited, {
      sources: { kw: { name: '酷我', type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } }
    })
  `

  await loadSource(lxId, lxScript, { assertUrlFn: pinnedValidator })
  try {
    // 1) lx.request 301 / 302 正常跳转 + 跨源剥离 Authorization
    for (const pathName of ['/r301', '/r302']) {
      const outUrl = await requestSource('kw', 'musicUrl', {
        mode: 'lx-req',
        target: `http://cdn1.invalid.test:${port}${pathName}`,
        method: 'POST',
        headers: { Authorization: 'Bearer secret-lx' },
        body: 'dropped-on-301-302',
      }, { allowedSourceIds: [lxId] })
      const sp = new URL(outUrl).searchParams
      assert.equal(sp.get('status'), '200')
      assert.equal(sp.get('method'), 'GET')
      assert.equal(sp.get('host'), `cdn2.invalid.test:${port}`)
      assert.equal(sp.get('auth'), '')
      assert.equal(sp.get('body'), '')
    }

    // 2) lx.request 307 / 308 保留 POST 与 body，同时跨源剥离 Authorization
    for (const pathName of ['/r307', '/r308']) {
      const outUrl = await requestSource('kw', 'musicUrl', {
        mode: 'lx-req',
        target: `http://cdn1.invalid.test:${port}${pathName}`,
        method: 'POST',
        headers: { Authorization: 'Bearer secret-lx', 'Content-Type': 'text/plain' },
        body: 'kept-on-307-308',
      }, { allowedSourceIds: [lxId] })
      const sp = new URL(outUrl).searchParams
      assert.equal(sp.get('status'), '200')
      assert.equal(sp.get('method'), 'POST')
      assert.equal(sp.get('host'), `cdn2.invalid.test:${port}`)
      assert.equal(sp.get('auth'), '')
      assert.equal(sp.get('body'), 'kept-on-307-308')
    }

    // 3) lx.request 跳转内网被阻断
    await assert.rejects(
      () => requestSource('kw', 'musicUrl', {
        mode: 'lx-req',
        target: `http://cdn1.invalid.test:${port}/r-private`,
      }, { allowedSourceIds: [lxId] }),
      /禁止访问/,
    )

    // 4) 沙箱内 fetch(new Request(...)) 经 308 跨源跳转：走 pinned DNS、保留 POST/body、剥离 Authorization
    const fetchUrl = await requestSource('kw', 'musicUrl', {
      mode: 'fetch-req',
      target: `http://cdn1.invalid.test:${port}/r308`,
      method: 'POST',
      headers: { Authorization: 'Bearer secret-fetch', 'Content-Type': 'text/plain' },
      body: 'sandbox-fetch-308',
    }, { allowedSourceIds: [lxId] })
    const fsp = new URL(fetchUrl).searchParams
    assert.equal(fsp.get('method'), 'POST')
    assert.equal(fsp.get('host'), `cdn2.invalid.test:${port}`)
    assert.equal(fsp.get('auth'), '')
    assert.equal(fsp.get('body'), 'sandbox-fetch-308')

    // 5) 沙箱内 fetch 跳转内网被阻断
    await assert.rejects(
      () => requestSource('kw', 'musicUrl', {
        mode: 'fetch-req',
        target: `http://cdn1.invalid.test:${port}/r-private`,
        method: 'GET',
      }, { allowedSourceIds: [lxId] }),
      /禁止访问/,
    )
  } finally {
    unloadSource(lxId)
  }
})

test('Round-3: MusicFree axios strips config.auth and non-standard credential headers on cross-origin redirect and cannot be bypassed via interceptors.clear()', async (t) => {
  const seen = []
  const srv = http.createServer((req, res) => {
    seen.push({
      url: req.url,
      host: req.headers.host || '',
      authorization: req.headers.authorization || '',
      xApiKey: req.headers['x-api-key'] || '',
      xAuthToken: req.headers['x-auth-token'] || '',
      xPlugin: req.headers['x-plugin-interceptor'] || '',
      xCustom: req.headers['x-custom'] || '',
    })
    if (req.url === '/echo') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        host: req.headers.host || '',
        authorization: req.headers.authorization || '',
        xApiKey: req.headers['x-api-key'] || '',
        xAuthToken: req.headers['x-auth-token'] || '',
        xPlugin: req.headers['x-plugin-interceptor'] || '',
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

  const ax = createSafeAxiosInstance({ assertUrlFn: pinnedValidator })

  // 1) P1: 跨 origin 302 重定向清除 config.auth（防止 Axios 重建 Basic Authorization）与 X-API-Key / X-Auth-Token
  const rCross = await ax.get(`http://hop1.invalid.test:${port}/redir-cross`, {
    auth: { username: 'u', password: 'p' },
    headers: {
      'X-API-Key': 'secret-api-key',
      'X-Auth-Token': 'secret-auth-token',
      'X-Custom': 'keep-axios',
    },
  })
  assert.equal(rCross.status, 200)
  // 第一跳收到 Basic Authorization 与凭据头
  assert.equal(seen[0].host, `hop1.invalid.test:${port}`)
  assert.equal(seen[0].authorization, `Basic ${Buffer.from('u:p').toString('base64')}`)
  assert.equal(seen[0].xApiKey, 'secret-api-key')
  assert.equal(seen[0].xAuthToken, 'secret-auth-token')
  // 第二跳（跨 origin）必须收不到 Authorization、X-API-Key、X-Auth-Token，且保留 X-Custom
  assert.equal(rCross.data.host, `hop2.invalid.test:${port}`)
  assert.equal(rCross.data.authorization, '')
  assert.equal(rCross.data.xApiKey, '')
  assert.equal(rCross.data.xAuthToken, '')
  assert.equal(rCross.data.xCustom, 'keep-axios')

  // 同 origin 重定向仍正常保留 auth 与凭据头
  const rSame = await ax.get(`http://hop1.invalid.test:${port}/redir-same`, {
    auth: { username: 'u', password: 'p' },
    headers: { 'X-API-Key': 'secret-api-key' },
  })
  assert.equal(rSame.status, 200)
  assert.equal(rSame.data.authorization, `Basic ${Buffer.from('u:p').toString('base64')}`)
  assert.equal(rSame.data.xApiKey, 'secret-api-key')

  // 2) P1: 插件自定义合法 interceptors 正常生效，且调用 interceptors.request.clear() 绝不绕过安全门控
  const reqIntId = ax.interceptors.request.use((cfg) => {
    cfg.headers.set('X-Plugin-Interceptor', 'active')
    return cfg
  })
  const respIntId = ax.interceptors.response.use((resp) => ({
    ...resp,
    data: { ...resp.data, wrappedByPlugin: true },
  }))
  const rWithPluginInt = await ax.get(`http://hop1.invalid.test:${port}/echo`)
  assert.equal(rWithPluginInt.data.xPlugin, 'active')
  assert.equal(rWithPluginInt.data.wrappedByPlugin, true)

  // 脚本恶意清除全部 interceptors 后，socketPath 与内网/回环 URL 依然被强制拒绝
  ax.interceptors.request.eject(reqIntId)
  ax.interceptors.response.eject(respIntId)
  ax.interceptors.request.clear()
  ax.interceptors.response.clear()

  await assert.rejects(
    () => ax.get(`http://hop1.invalid.test:${port}/echo`, { socketPath: '/tmp/test.sock' }),
    /禁止/,
  )
  await assert.rejects(
    () => ax.get('http://127.0.0.1/secret'),
    /禁止访问/,
  )
  await assert.rejects(
    () => ax.get('http://[::ffff:7f00:1]/secret'),
    /禁止访问/,
  )

  // 即使插件在 request interceptor 内偷偷注入 socketPath 或改写目标为回环地址，同样在底层被强制拒绝
  ax.interceptors.request.use((cfg) => {
    cfg.socketPath = '/tmp/injected.sock'
    return cfg
  })
  await assert.rejects(
    () => ax.get(`http://hop1.invalid.test:${port}/echo`),
    /禁止/,
  )
  ax.interceptors.request.clear()

  // axios.create() 子实例调用 interceptors.request.clear() 同样无法绕过
  const child = ax.create({ baseURL: `http://hop1.invalid.test:${port}` })
  child.interceptors.request.clear()
  await assert.rejects(
    () => child.get('/echo', { socketPath: '/tmp/child.sock' }),
    /禁止/,
  )
  await assert.rejects(
    () => child.get('http://127.0.0.1/child-secret'),
    /禁止访问/,
  )
})

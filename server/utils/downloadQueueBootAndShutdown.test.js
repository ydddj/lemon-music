import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { initDB, getDB } from '../db.js'
import { createUser } from './auth.js'
import { setGlobalSettings } from './userSettings.js'
import { setGlobalDefaultSourceIds } from './activeSources.js'
import { loadSource, unloadSource } from '../sourceManager.js'
import { bindOnlineMedia, unbindOnlineMedia } from '../plugin/onlineMediaRegistry.js'
import { assertPublicHttpUrl } from './safeHttpUrl.js'
import {
  initDownloadQueue,
  markDownloadQueueBootReady,
  waitForDownloadQueueBootReady,
  getDownloadQueueBootState,
  shutdownDownloadQueue,
  enqueueDownloadTasks,
  setDownloadUrlValidatorForTest,
} from '../routes/download.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-lh10-test-'))
const configDir = path.join(tmpRoot, 'config')
const downloadDir = path.join(tmpRoot, 'downloads')
const prevConfigPath = process.env.CONFIG_PATH
process.env.CONFIG_PATH = configDir

// 构造最小合法 MP3（ID3v2.3 头 + 有效帧填充），通过容器检查
function makeFakeMp3Payload(totalBytes = 65536) {
  const buf = Buffer.alloc(totalBytes, 0x55)
  // ID3v2 header: 'ID3' + ver 3.0 + flags 0 + synchsafe size 0
  buf.write('ID3', 0, 'ascii')
  buf[3] = 3
  buf[4] = 0
  buf[5] = 0
  buf[6] = 0
  buf[7] = 0
  buf[8] = 0
  buf[9] = 0
  // MPEG1 Layer3 frame sync header at offset 10
  buf[10] = 0xff
  buf[11] = 0xfb
  buf[12] = 0x90
  buf[13] = 0x00
  return buf
}

const fullPayload = makeFakeMp3Payload(65536)
const slowChunkSize = 16384

let mediaServer
let mediaBaseUrl = ''
let testUser
let rangeRequestsSeen = []
let range416RequestsSeen = []
let openSlowResponses = new Set()
let lyricGateState = { active: false, arrived: false, promise: null, release: null }

function buildMockSourceScript(baseUrl) {
  return `
    /*!
     * @name MockBootSource
     * @version 1.0.0
     */
    const { EVENT_NAMES, on, send } = globalThis.lx
    on(EVENT_NAMES.request, ({ action, info }) => {
      if (action === 'musicUrl') {
        const sid = String(info?.musicInfo?.songId || info?.musicInfo?.songmid || 'fast')
        if (sid.startsWith('slow_')) {
          return Promise.resolve('${baseUrl}/slow/' + sid + '.mp3')
        }
        if (sid.startsWith('hang_url_')) {
          return new Promise((resolve) => {
            setTimeout(() => resolve('${baseUrl}/fast/' + sid + '.mp3'), 260)
          })
        }
        if (sid.startsWith('range416_')) {
          return Promise.resolve('${baseUrl}/range416/' + sid + '.mp3')
        }
        return Promise.resolve('${baseUrl}/fast/' + sid + '.mp3')
      }
      return Promise.reject(new Error('unsupported'))
    })
    send(EVENT_NAMES.inited, {
      sources: {
        tx: { name: 'QQ音乐', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k'] },
      },
    })
  `
}

async function waitFor(predicate, timeoutMs = 6000, intervalMs = 25) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await predicate()
    if (val) return val
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

test.before(async () => {
  fs.mkdirSync(downloadDir, { recursive: true })
  initDB(configDir)
  testUser = createUser({ username: 'lh10_tester', password: 'password123', role: 'admin' })
  setGlobalSettings({
    'download.savePath': downloadDir,
    'download.savePathGroupBy': 'none',
    'download.isEmbedPic': 'false',
    'download.isEmbedLyric': 'false',
    'download.isDownloadLrc': 'false',
    'download.isUseOtherSource': 'false',
    'download.maxConcurrent': '2',
  })

  await new Promise((resolve) => {
    mediaServer = http.createServer((req, res) => {
      if (req.url.startsWith('/fast/')) {
        res.writeHead(200, {
          'Content-Type': 'audio/mpeg',
          'Content-Length': String(fullPayload.length),
          'Accept-Ranges': 'bytes',
        })
        res.end(fullPayload)
        return
      }
      if (req.url.startsWith('/slow/')) {
        const range = String(req.headers.range || '')
        if (range) {
          rangeRequestsSeen.push(range)
          const m = /^bytes=(\d+)-/.exec(range)
          const start = m ? Number(m[1]) : 0
          const slice = fullPayload.subarray(start)
          res.writeHead(206, {
            'Content-Type': 'audio/mpeg',
            'Content-Length': String(slice.length),
            'Content-Range': `bytes ${start}-${fullPayload.length - 1}/${fullPayload.length}`,
            'Accept-Ranges': 'bytes',
          })
          res.end(slice)
          return
        }
        // 首次请求先发送 16KB 后挂起，等待优雅停机中止
        res.writeHead(200, {
          'Content-Type': 'audio/mpeg',
          'Content-Length': String(fullPayload.length),
          'Accept-Ranges': 'bytes',
        })
        res.write(fullPayload.subarray(0, slowChunkSize))
        openSlowResponses.add(res)
        req.on('close', () => openSlowResponses.delete(res))
        return
      }
      if (req.url.startsWith('/range416/')) {
        const range = String(req.headers.range || '')
        range416RequestsSeen.push(range || 'NO_RANGE')
        if (range) {
          const m = /^bytes=(\d+)-/.exec(range)
          const start = m ? Number(m[1]) : 0
          if (start >= fullPayload.length) {
            res.writeHead(416, {
              'Content-Range': `bytes */${fullPayload.length}`,
            })
            res.end()
            return
          }
        }
        res.writeHead(200, {
          'Content-Type': 'audio/mpeg',
          'Content-Length': String(fullPayload.length),
          'Accept-Ranges': 'bytes',
        })
        res.end(fullPayload)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    mediaServer.listen(0, '127.0.0.1', () => {
      const addr = mediaServer.address()
      mediaBaseUrl = `http://127.0.0.1:${addr.port}`
      setDownloadUrlValidatorForTest(async (raw) => {
        if (String(raw || '').startsWith(`${mediaBaseUrl}/`)) return new URL(raw)
        return assertPublicHttpUrl(raw)
      })
      resolve()
    })
  })

  bindOnlineMedia({
    AVAILABLE_SOURCES: {
      tx: { name: 'QQ音乐', key: 'tx' },
    },
    getLyric: async () => {
      if (lyricGateState.active && lyricGateState.promise) {
        lyricGateState.arrived = true
        await lyricGateState.promise
      }
      return { lyric: '[00:00.00]mock lyric' }
    },
  })

  const script = buildMockSourceScript(mediaBaseUrl)
  const sourcesJson = JSON.stringify({
    tx: { name: 'QQ音乐', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k'] },
  })
  getDB().prepare(`
    INSERT OR REPLACE INTO user_apis (id, name, description, script, author, version, homepage, sources)
    VALUES ('src_lh10', 'MockBootSource', '', ?, 'tester', '1.0.0', '', ?)
  `).run(script, sourcesJson)
  setGlobalDefaultSourceIds(['src_lh10'])
})

test.after(async () => {
  shutdownDownloadQueue()
  setDownloadUrlValidatorForTest(null)
  for (const res of openSlowResponses) {
    try { res.destroy() } catch {}
  }
  openSlowResponses.clear()
  unloadSource()
  unbindOnlineMedia()
  if (mediaServer) {
    await new Promise((resolve) => mediaServer.close(resolve))
  }
  if (prevConfigPath === undefined) delete process.env.CONFIG_PATH
  else process.env.CONFIG_PATH = prevConfigPath
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

test('LH-10 #1: 启动时存在 downloading/waiting 任务且音源未就绪时不抢跑失败，手动入队亦等待，就绪后自动完成', async () => {
  const db = getDB()
  unloadSource()
  db.prepare('DELETE FROM download_tasks').run()

  // 模拟重启前遗留：1 条中断的 downloading + 1 条排队中的 waiting
  const insert = db.prepare(`
    INSERT INTO download_tasks (id, user_id, name, singer, source, quality, status, meta)
    VALUES (?, ?, ?, ?, 'tx', '320k', ?, ?)
  `)
  insert.run('dl_boot_stale', testUser.id, '重启恢复曲1', '测试歌手', 'downloading', JSON.stringify({ songId: 'fast_1' }))
  insert.run('dl_boot_wait', testUser.id, '重启恢复曲2', '测试歌手', 'waiting', JSON.stringify({ songId: 'fast_2' }))

  // 以 deferPump 启动：应立刻将 stale downloading 复位为 waiting，且在就绪前绝不抢跑失败
  initDownloadQueue({ deferPump: true, bootTimeoutMs: 5000 })
  assert.equal(getDownloadQueueBootState().bootReady, false)

  const staleAfterReconcile = db.prepare('SELECT status, error FROM download_tasks WHERE id = ?').get('dl_boot_stale')
  assert.equal(staleAfterReconcile.status, 'waiting')
  assert.equal(staleAfterReconcile.error, null)

  // 启动窗口内手动入队第 3 首，同样等待门控不抢跑失败
  const enqueued = enqueueDownloadTasks(
    testUser.id,
    [{ name: '启动期手动入队曲3', singer: '测试歌手', source: 'tx', quality: '320k', songId: 'fast_3' }],
  )
  assert.equal(enqueued.added.length, 1)
  const manualId = enqueued.added[0]

  await new Promise((r) => setTimeout(r, 120))
  const rowsBeforeReady = db.prepare('SELECT id, status, error FROM download_tasks').all()
  assert.equal(rowsBeforeReady.length, 3)
  for (const row of rowsBeforeReady) {
    assert.equal(row.status, 'waiting', `task ${row.id} should remain waiting before boot ready`)
    assert.equal(Boolean(row.error), false, `task ${row.id} should not fail with NO_ACTIVE_SOURCE before boot ready`)
  }

  // 模拟插件与音源加载完成 → 放行队列
  const apiRow = db.prepare("SELECT id, script FROM user_apis WHERE id = 'src_lh10'").get()
  await loadSource(apiRow.id, apiRow.script)
  const released = markDownloadQueueBootReady({ reason: 'boot-ready' })
  assert.equal(released, true)
  assert.equal(getDownloadQueueBootState().bootReady, true)

  // 全部 3 条任务自动拉起并完成落盘
  await waitFor(() => {
    const done = db.prepare("SELECT COUNT(*) AS c FROM download_tasks WHERE status = 'completed'").get().c
    return done === 3
  }, 6000)

  for (const id of ['dl_boot_stale', 'dl_boot_wait', manualId]) {
    const row = db.prepare('SELECT status, file_path FROM download_tasks WHERE id = ?').get(id)
    assert.equal(row.status, 'completed')
    assert.ok(row.file_path && fs.existsSync(row.file_path))
  }
})

test('LH-10 #2: 启动就绪门控超时兜底自动放行，避免坏脚本/坏插件永久阻塞下载队列', async () => {
  initDownloadQueue({ deferPump: true, bootTimeoutMs: 120 })
  assert.equal(getDownloadQueueBootState().bootReady, false)

  const start = Date.now()
  await waitForDownloadQueueBootReady()
  const elapsed = Date.now() - start

  assert.equal(getDownloadQueueBootState().bootReady, true)
  assert.ok(elapsed >= 80 && elapsed < 2000, `expected timeout release around 120ms, got ${elapsed}ms`)
})

test('LH-10 #3: 优雅停机中止进行中下载、保留 .part 断点并复位 waiting，重启后 HTTP Range 无缝续传完成', async () => {
  const db = getDB()
  db.prepare('DELETE FROM download_tasks').run()
  rangeRequestsSeen = []

  // 确保音源已加载并处于正常可下载状态
  const apiRow = db.prepare("SELECT id, script FROM user_apis WHERE id = 'src_lh10'").get()
  await loadSource(apiRow.id, apiRow.script)
  initDownloadQueue({ deferPump: false })

  const { added } = enqueueDownloadTasks(
    testUser.id,
    [{ name: '优雅停机断点曲', singer: '测试歌手', source: 'tx', quality: '320k', songId: 'slow_resume_1' }],
  )
  const slowTaskId = added[0]
  assert.ok(slowTaskId)
  const partFile = path.join(configDir, 'cache', 'download-staging', slowTaskId, 'download.part')

  // 等待流已写入首批 16KB 到 .part 且状态为 downloading
  await waitFor(() => {
    const row = db.prepare('SELECT status FROM download_tasks WHERE id = ?').get(slowTaskId)
    if (row?.status !== 'downloading') return false
    try {
      return fs.existsSync(partFile) && fs.statSync(partFile).size >= slowChunkSize
    } catch {
      return false
    }
  }, 5000)

  // 执行优雅停机
  const shutRes = shutdownDownloadQueue()
  assert.ok(shutRes.abortedCount >= 1)
  assert.ok(shutRes.resetCount >= 1)
  assert.equal(getDownloadQueueBootState().shuttingDown, true)

  // 稍等中止回调收尾，核验 .part 完好保留且 DB 状态为 waiting（绝非 error）
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(fs.existsSync(partFile), true, '.part file must be preserved on graceful shutdown')
  const partBytes = fs.statSync(partFile).size
  assert.ok(partBytes >= slowChunkSize, `expected .part >= ${slowChunkSize}, got ${partBytes}`)

  const afterShutdown = db.prepare('SELECT status, downloaded_size, error FROM download_tasks WHERE id = ?').get(slowTaskId)
  assert.equal(afterShutdown.status, 'waiting')
  assert.equal(Boolean(afterShutdown.error), false)
  assert.ok(Number(afterShutdown.downloaded_size) >= slowChunkSize)

  // 模拟服务重启恢复队列：自动基于保留的 .part 发起 HTTP Range 续传并完成落盘
  initDownloadQueue({ deferPump: false })
  await waitFor(() => {
    const row = db.prepare('SELECT status, file_path FROM download_tasks WHERE id = ?').get(slowTaskId)
    return row?.status === 'completed'
  }, 6000)

  const finished = db.prepare('SELECT status, file_path FROM download_tasks WHERE id = ?').get(slowTaskId)
  assert.equal(finished.status, 'completed')
  assert.ok(finished.file_path && fs.existsSync(finished.file_path))
  assert.ok(fs.statSync(finished.file_path).size >= fullPayload.length)
  assert.ok(
    rangeRequestsSeen.some((r) => r.startsWith(`bytes=${partBytes}-`)),
    `expected HTTP Range resume from bytes=${partBytes}-, saw: ${JSON.stringify(rangeRequestsSeen)}`,
  )
})

test('LH-10 #4 (HOST-LH10-001): 取链挂起与写标签挂起期间优雅停机，不删 .part、不删原文件、不发布、不覆写为 completed', async () => {
  const db = getDB()
  const apiRow = db.prepare("SELECT id, script FROM user_apis WHERE id = 'src_lh10'").get()
  await loadSource(apiRow.id, apiRow.script)

  // (A) 取链挂起（resolveDownloadUrl pending）期间触发停机
  db.prepare('DELETE FROM download_tasks').run()
  setGlobalSettings({
    'download.savePath': downloadDir,
    'download.savePathGroupBy': 'none',
    'download.isEmbedPic': 'false',
    'download.isEmbedLyric': 'false',
    'download.isDownloadLrc': 'false',
    'download.isUseOtherSource': 'false',
    'download.maxConcurrent': '2',
  })
  initDownloadQueue({ deferPump: true, bootTimeoutMs: 5000 })

  const { added: hangAdded } = enqueueDownloadTasks(
    testUser.id,
    [{ name: '取链挂起停机曲', singer: '测试歌手', source: 'tx', quality: '320k', songId: 'hang_url_1', forceRedownload: true }],
  )
  const hangTaskId = hangAdded[0]
  const hangPartFile = path.join(configDir, 'cache', 'download-staging', hangTaskId, 'download.part')
  fs.mkdirSync(path.dirname(hangPartFile), { recursive: true })
  fs.writeFileSync(hangPartFile, Buffer.alloc(8192, 0x33))

  markDownloadQueueBootReady({ reason: 'test-hang-url' })
  await waitFor(() => {
    const r = db.prepare('SELECT status FROM download_tasks WHERE id = ?').get(hangTaskId)
    return r?.status === 'downloading'
  }, 3000)

  // 在 resolveDownloadUrl 挂起（260ms）期间触发停机
  const shutA = shutdownDownloadQueue()
  assert.ok(shutA.abortedCount >= 1)
  assert.ok(shutA.resetCount >= 1)

  // 等待取链 Promise 返回后验证：绝不继续删 .part、绝不发布或改写 completed
  await new Promise((r) => setTimeout(r, 420))
  const rowAfterA = db.prepare('SELECT status, error, file_path FROM download_tasks WHERE id = ?').get(hangTaskId)
  assert.equal(rowAfterA.status, 'waiting', 'task aborted during resolveDownloadUrl must stay waiting')
  assert.equal(Boolean(rowAfterA.error), false)
  assert.equal(fs.existsSync(hangPartFile), true, 'existing .part must not be deleted after shutdown during resolveDownloadUrl')
  assert.equal(fs.statSync(hangPartFile).size, 8192)
  assert.equal(fs.existsSync(path.join(downloadDir, '取链挂起停机曲 - 测试歌手.mp3')), false)

  // (B) 写标签挂起（writeMetaIfNeeded pending）期间触发停机
  db.prepare('DELETE FROM download_tasks').run()
  let releaseLyric = null
  const lyricPromise = new Promise((resolve) => { releaseLyric = resolve })
  lyricGateState = { active: true, arrived: false, promise: lyricPromise, release: releaseLyric }
  setGlobalSettings({
    'download.savePath': downloadDir,
    'download.savePathGroupBy': 'none',
    'download.isEmbedPic': 'false',
    'download.isEmbedLyric': 'true',
    'download.isDownloadLrc': 'false',
    'download.isUseOtherSource': 'false',
    'download.maxConcurrent': '2',
    'paths.music': JSON.stringify([downloadDir]),
  })
  const origUpgradeFile = path.join(downloadDir, '写标签挂起原曲.m4a')
  fs.writeFileSync(origUpgradeFile, 'ORIGINAL-BEFORE-WRITEMETA-SHUTDOWN')

  initDownloadQueue({ deferPump: false })
  const { added: metaAdded } = enqueueDownloadTasks(
    testUser.id,
    [{
      name: '写标签挂起停机曲',
      singer: '测试歌手',
      source: 'tx',
      quality: '320k',
      songId: 'fast_meta_1',
      replacePath: origUpgradeFile,
    }],
  )
  const metaTaskId = metaAdded[0]

  // 等待进入 writeMetaIfNeeded 的歌词拉取异步等待
  await waitFor(() => lyricGateState.arrived === true, 5000)

  // 在 writeMetaIfNeeded 挂起期间执行停机，随后释放歌词 Promise 模拟异步返回
  const shutB = shutdownDownloadQueue()
  assert.ok(shutB.abortedCount >= 1)
  assert.ok(shutB.resetCount >= 1)
  if (typeof lyricGateState.release === 'function') lyricGateState.release()
  lyricGateState.active = false

  await new Promise((r) => setTimeout(r, 260))
  const rowAfterB = db.prepare('SELECT status, error, file_path FROM download_tasks WHERE id = ?').get(metaTaskId)
  assert.equal(rowAfterB.status, 'waiting', 'task aborted during writeMetaIfNeeded must not be overwritten to completed')
  assert.equal(Boolean(rowAfterB.error), false)
  assert.equal(fs.existsSync(origUpgradeFile), true, 'original replacePath must remain intact when aborted during writeMetaIfNeeded')
  assert.equal(fs.readFileSync(origUpgradeFile, 'utf8'), 'ORIGINAL-BEFORE-WRITEMETA-SHUTDOWN')
  assert.equal(fs.existsSync(path.join(downloadDir, '写标签挂起原曲.mp3')), false, 'must not publish staged file after shutdown')
})

test('LH-10 #5 (P2 HTTP 416): 过期/满尺寸 .part 收到 HTTP 416 后自动清理半成品并从 0 干净重下完成', async () => {
  const db = getDB()
  db.prepare('DELETE FROM download_tasks').run()
  range416RequestsSeen = []

  setGlobalSettings({
    'download.savePath': downloadDir,
    'download.savePathGroupBy': 'none',
    'download.isEmbedPic': 'false',
    'download.isEmbedLyric': 'false',
    'download.isDownloadLrc': 'false',
    'download.isUseOtherSource': 'false',
    'download.maxConcurrent': '2',
  })

  const apiRow = db.prepare("SELECT id, script FROM user_apis WHERE id = 'src_lh10'").get()
  await loadSource(apiRow.id, apiRow.script)
  initDownloadQueue({ deferPump: true, bootTimeoutMs: 5000 })

  const { added } = enqueueDownloadTasks(
    testUser.id,
    [{ name: '续传416重置曲', singer: '测试歌手', source: 'tx', quality: '320k', songId: 'range416_1' }],
  )
  const taskId = added[0]
  // 预置一个超出实际文件大小的过期 .part，迫使首次请求触发 HTTP 416
  const partFile = path.join(configDir, 'cache', 'download-staging', taskId, 'download.part')
  fs.mkdirSync(path.dirname(partFile), { recursive: true })
  fs.writeFileSync(partFile, Buffer.alloc(fullPayload.length + 4096, 0x44))

  markDownloadQueueBootReady({ reason: 'test-416' })
  await waitFor(() => {
    const r = db.prepare('SELECT status, file_path FROM download_tasks WHERE id = ?').get(taskId)
    return r?.status === 'completed'
  }, 8000)

  const doneRow = db.prepare('SELECT status, file_path, error FROM download_tasks WHERE id = ?').get(taskId)
  assert.equal(doneRow.status, 'completed')
  assert.equal(Boolean(doneRow.error), false)
  assert.ok(doneRow.file_path && fs.existsSync(doneRow.file_path))
  assert.ok(fs.statSync(doneRow.file_path).size >= fullPayload.length)
  assert.ok(
    range416RequestsSeen.some((r) => r.startsWith(`bytes=${fullPayload.length + 4096}-`)),
    `expected initial Range request triggering 416, saw: ${JSON.stringify(range416RequestsSeen)}`,
  )
  assert.ok(
    range416RequestsSeen.includes('NO_RANGE'),
    `expected clean retry without Range after 416 reset, saw: ${JSON.stringify(range416RequestsSeen)}`,
  )
})

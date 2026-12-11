import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ARTIST_DISPLAY_SEP,
  splitArtists,
  joinArtists,
  normalizeArtistForWrite,
} from './artistTag.js'
import {
  formatArtists as formatArtistsFront,
  splitArtists as splitArtistsFront,
} from '../../src/utils/text.js'
import { initDB, getDB } from '../db.js'
import {
  upsertCacheEntry,
  queryArtists,
  queryCachedTracks,
  clearAllCachedTracksMemo,
  VARIOUS_ARTISTS_NAME,
} from './libraryCache.js'

const SINGLE_CN_ARTISTS = [
  '小娟与山谷里的居民',
  '安与骑兵',
  '神木与瞳',
  '恋与深空',
  '陈与默',
  '汪峰与鲍家街',
  '展展与罗罗',
  '恋与制作人',
  '张与辰',
  '张与桐（阿细）',
  '舒与树',
  '剑与远征',
  'DJ事与愿违',
  '泡泡与茶',
  '上海乐团管弦乐团与合唱团',
  '小田和正',
  '刘和刚',
]

test('HOST-LH11-008: 后端与前端不把中文「和 / 与」误拆为多歌手', () => {
  for (const name of SINGLE_CN_ARTISTS) {
    assert.deepEqual(splitArtists(name), [name], `backend splitArtists must keep ${name}`)
    assert.equal(joinArtists(name), name, `backend joinArtists must keep ${name}`)
    assert.deepEqual(normalizeArtistForWrite(name), { artists: [name], display: name })

    assert.equal(formatArtistsFront(name), name, `frontend formatArtists must keep ${name}`)
    assert.deepEqual(splitArtistsFront(name), [name], `frontend splitArtists must keep ${name}`)
  }

  // 含「与 / 和」的单人组合与其他歌手用标准分隔符合作时，仍正确拆分为两部分
  assert.deepEqual(
    splitArtists('小娟与山谷里的居民 / 小田和正'),
    ['小娟与山谷里的居民', '小田和正'],
  )
  assert.equal(
    formatArtistsFront('小娟与山谷里的居民、小田和正'),
    '小娟与山谷里的居民 / 小田和正',
  )
})

test('HOST-LH11-008: 标准多歌手分隔符、NUL 多值与去重零退化（前后端一致）', () => {
  const cases = [
    ['周杰伦 / 费玉清', ['周杰伦', '费玉清']],
    ['周杰伦/费玉清', ['周杰伦', '费玉清']],
    ['林俊杰、蔡卓妍', ['林俊杰', '蔡卓妍']],
    ['林俊杰，蔡卓妍', ['林俊杰', '蔡卓妍']],
    ['A, B', ['A', 'B']],
    ['A & B', ['A', 'B']],
    ['A \\& B', ['A', 'B']],
    ['A ＆ B', ['A', 'B']],
    ['A × B', ['A', 'B']],
    ['A x B', ['A', 'B']],
    ['A X B', ['A', 'B']],
    ['A;B', ['A', 'B']],
    ['A | B', ['A', 'B']],
    ['A feat. B', ['A', 'B']],
    ['A ft. B', ['A', 'B']],
    ['A featuring B', ['A', 'B']],
    ['A\0B', ['A', 'B']],
    ['刘凤瑶 _ 曾一鸣 _ 张玮', ['刘凤瑶', '曾一鸣', '张玮']],
    ['Jay / jay / 周杰伦', ['Jay', '周杰伦']],
  ]

  for (const [input, expected] of cases) {
    assert.deepEqual(splitArtists(input), expected, `backend splitArtists(${JSON.stringify(input)})`)
    assert.equal(joinArtists(input), expected.join(ARTIST_DISPLAY_SEP))
    assert.deepEqual(normalizeArtistForWrite(input), {
      artists: expected,
      display: expected.join(ARTIST_DISPLAY_SEP),
    })

    assert.equal(formatArtistsFront(input), expected.join(ARTIST_DISPLAY_SEP), `frontend formatArtists(${JSON.stringify(input)})`)
    assert.deepEqual(splitArtistsFront(input), expected, `frontend splitArtists(${JSON.stringify(input)})`)
  }

  // 数组、对象数组与空值边界
  assert.deepEqual(splitArtists([{ name: '小娟与山谷里的居民' }, { name: '陈与默' }]), ['小娟与山谷里的居民', '陈与默'])
  assert.deepEqual(normalizeArtistForWrite(undefined), { artists: undefined, display: undefined })
  assert.deepEqual(normalizeArtistForWrite(''), { artists: [], display: '' })
  assert.deepEqual(splitArtists(null), [])
  assert.equal(formatArtistsFront(''), '')
  assert.deepEqual(splitArtistsFront(''), [])
})

test('HOST-LH11-008: libraryCache 歌手索引与 SQL 筛选（群星与单歌手）同步不误拆「和 / 与」', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-artist-tag-test-'))
  const configDir = path.join(tmpRoot, 'config')
  const musicDir = path.join(tmpRoot, 'music')
  const prevConfigPath = process.env.CONFIG_PATH
  process.env.CONFIG_PATH = configDir
  fs.mkdirSync(musicDir, { recursive: true })

  try {
    initDB(configDir)
    const db = getDB()
    db.prepare('DELETE FROM library_index').run()

    const rows = [
      { file: 'x1.flac', title: '一个人在海边', artist: '小娟与山谷里的居民', album: 'C大调的城' },
      { file: 'c1.flac', title: '慢冷', artist: '陈与默', album: '慢冷' },
      { file: 'w1.flac', title: '晚安北京', artist: '汪峰与鲍家街', album: '鲍家街43号' },
      { file: 'w2.flac', title: '怒放的生命', artist: '汪峰', album: '怒放的生命' },
      { file: 'o1.flac', title: '爱情故事突然发生', artist: '小田和正', album: 'Oh! Yeah!' },
      { file: 'd1.flac', title: '千里之外', artist: '周杰伦 / 费玉清', album: '依然范特西' },
    ]
    for (const r of rows) {
      const fp = path.join(musicDir, r.file)
      fs.writeFileSync(fp, 'mock-flac')
      upsertCacheEntry(fp, Date.now(), 1024, {
        filePath: fp,
        fileName: r.file,
        title: r.title,
        artist: r.artist,
        album: r.album,
        format: 'flac',
        size: 1024,
      })
    }
    clearAllCachedTracksMemo()

    const artistsRes = queryArtists({ dirs: [musicDir], limit: 100 })
    const artistNames = artistsRes.items.map((a) => a.name)
    assert.ok(artistNames.includes('小娟与山谷里的居民'))
    assert.ok(artistNames.includes('陈与默'))
    assert.ok(artistNames.includes('汪峰与鲍家街'))
    assert.ok(artistNames.includes('小田和正'))
    assert.equal(artistNames.includes('小娟'), false)
    assert.equal(artistNames.includes('陈'), false)
    assert.equal(artistNames.includes('默'), false)
    assert.equal(artistNames.includes('小田'), false)

    // 群星 (Various Artists) 仅命中真实多歌手曲目，不误吞含「和 / 与」的单歌手
    const vaTracks = queryCachedTracks({ dirs: [musicDir], artist: VARIOUS_ARTISTS_NAME, limit: 100 })
    assert.deepEqual(
      vaTracks.items.map((t) => t.title),
      ['千里之外'],
    )

    // 点击「汪峰」不误混入「汪峰与鲍家街」
    const wangfengTracks = queryCachedTracks({ dirs: [musicDir], artist: '汪峰', limit: 100 })
    assert.deepEqual(
      wangfengTracks.items.map((t) => t.title),
      ['怒放的生命'],
    )
  } finally {
    if (prevConfigPath === undefined) delete process.env.CONFIG_PATH
    else process.env.CONFIG_PATH = prevConfigPath
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

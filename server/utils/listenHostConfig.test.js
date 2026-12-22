import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  DEFAULT_LISTEN_HOST,
  normalizeListenHost,
  isIpv6ListenHost,
  listenHostFromIpv6Flag,
  readListenHostPreference,
  saveListenIpv6Preference,
  getListenHostPublicStatus,
} from './listenHostConfig.js'

test('默认监听仅为 IPv4，不默认双栈 ::', () => {
  assert.equal(DEFAULT_LISTEN_HOST, '0.0.0.0')
  assert.equal(normalizeListenHost(''), '0.0.0.0')
  assert.equal(normalizeListenHost(undefined), '0.0.0.0')
})

test('normalizeListenHost: 合法值透传', () => {
  assert.equal(normalizeListenHost('0.0.0.0'), '0.0.0.0')
  assert.equal(normalizeListenHost('::'), '::')
  assert.equal(normalizeListenHost('127.0.0.1'), '127.0.0.1')
  assert.equal(normalizeListenHost('*'), '0.0.0.0')
})

test('isIpv6ListenHost / listenHostFromIpv6Flag', () => {
  assert.equal(isIpv6ListenHost('::'), true)
  assert.equal(isIpv6ListenHost('0.0.0.0'), false)
  assert.equal(listenHostFromIpv6Flag(true), '::')
  assert.equal(listenHostFromIpv6Flag(false), '0.0.0.0')
})

test('saveListenIpv6Preference: 开关写入偏好文件，默认关', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-listen-'))
  const prevConfig = process.env.CONFIG_PATH
  const prevListen = process.env.LISTEN_HOST
  const prevNative = process.env.LEMON_NATIVE
  process.env.CONFIG_PATH = dir
  process.env.LISTEN_HOST = '0.0.0.0'
  process.env.LEMON_NATIVE = '1'
  try {
    const off = saveListenIpv6Preference(false)
    assert.equal(off.ipv6, false)
    assert.equal(off.host, '0.0.0.0')
    assert.equal(readListenHostPreference().ipv6, false)

    const on = saveListenIpv6Preference(true)
    assert.equal(on.ipv6, true)
    assert.equal(on.host, '::')
    assert.equal(readListenHostPreference().ipv6, true)
    assert.equal(on.restartRequired, true)

    const st = getListenHostPublicStatus()
    assert.equal(st.native, true)
    assert.equal(st.ipv6, true)
    assert.equal(st.pendingRestart, true)
  } finally {
    if (prevConfig == null) delete process.env.CONFIG_PATH
    else process.env.CONFIG_PATH = prevConfig
    if (prevListen == null) delete process.env.LISTEN_HOST
    else process.env.LISTEN_HOST = prevListen
    if (prevNative == null) delete process.env.LEMON_NATIVE
    else process.env.LEMON_NATIVE = prevNative
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertPublicHttpUrl,
  isLikelyPublicHttpUrl,
  isPrivateOrLocalIp,
  SafeHttpUrlError,
} from './safeHttpUrl.js'

test('isPrivateOrLocalIp covers common private ranges', () => {
  assert.equal(isPrivateOrLocalIp('127.0.0.1'), true)
  assert.equal(isPrivateOrLocalIp('10.0.0.1'), true)
  assert.equal(isPrivateOrLocalIp('192.168.1.1'), true)
  assert.equal(isPrivateOrLocalIp('172.16.5.1'), true)
  assert.equal(isPrivateOrLocalIp('169.254.1.1'), true)
  assert.equal(isPrivateOrLocalIp('100.64.0.1'), true)
  assert.equal(isPrivateOrLocalIp('8.8.8.8'), false)
  assert.equal(isPrivateOrLocalIp('::1'), true)
  assert.equal(isPrivateOrLocalIp('2001:4860:4860::8888'), false)
})

test('isLikelyPublicHttpUrl rejects localhost and private literals', () => {
  assert.equal(isLikelyPublicHttpUrl('https://example.com/a'), true)
  assert.equal(isLikelyPublicHttpUrl('http://127.0.0.1/secret'), false)
  assert.equal(isLikelyPublicHttpUrl('http://192.168.0.1/x'), false)
  assert.equal(isLikelyPublicHttpUrl('http://localhost/x'), false)
  assert.equal(isLikelyPublicHttpUrl('file:///etc/passwd'), false)
  assert.equal(isLikelyPublicHttpUrl('https://user:pass@example.com/'), false)
})

test('assertPublicHttpUrl rejects private IP literals', async () => {
  await assert.rejects(
    () => assertPublicHttpUrl('http://127.0.0.1/admin'),
    (e) => e instanceof SafeHttpUrlError,
  )
  await assert.rejects(
    () => assertPublicHttpUrl('http://169.254.169.254/latest/meta-data/'),
    (e) => e instanceof SafeHttpUrlError,
  )
  await assert.rejects(
    () => assertPublicHttpUrl('ftp://example.com/a'),
    (e) => e instanceof SafeHttpUrlError,
  )
})

test('assertPublicHttpUrl accepts normal public host URL shape', async () => {
  // 不依赖外网：仅校验 IP 字面量公网
  const u = await assertPublicHttpUrl('https://8.8.8.8/health')
  assert.equal(u.hostname, '8.8.8.8')
})

// dsh-plugin-proxy self test — uses only local loopback servers, no external network.
// Run: node test/selftest.mjs

import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(here)

function findUndici() {
  const errors = []
  try {
    return createRequire(path.join(root, 'package.json'))('undici')
  } catch (error) {
    errors.push(error.message)
  }
  const bases = [process.env.DSH_PROFILE_DIR, path.join(os.homedir(), '.dsh', 'profiles', 'desktop')].filter(Boolean)
  for (const base of bases) {
    try {
      return createRequire(path.join(base, 'package.json'))('undici')
    } catch (error) {
      errors.push(error.message)
    }
  }
  throw new Error('cannot find the undici package used by the host: ' + errors.join(' | '))
}

const undici = findUndici()
const plugin = await import(pathToFileURL(path.join(root, 'lib', 'index.js')).href)

const fixtureA = await import(pathToFileURL(path.join(here, 'fixtures', 'node_modules', 'fake-plugin-a', 'index.mjs')).href)
const fixtureB = await import(pathToFileURL(path.join(here, 'fixtures', 'node_modules', 'fake-plugin-b', 'index.mjs')).href)
fixtureA.bindUndici(undici)
fixtureB.bindUndici(undici)

let targetHits = 0
let proxyHits = []
const target = http.createServer((req, res) => {
  targetHits += 1
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end('direct:' + req.url)
})
const proxy = http.createServer((req, res) => {
  proxyHits.push(req.url)
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end('proxied:' + req.url)
})
// undici's ProxyAgent opens a CONNECT tunnel even for plain http targets.
proxy.on('connect', (req, clientSocket, head) => {
  proxyHits.push('CONNECT ' + req.url)
  const [host, port] = String(req.url).split(':')
  const upstream = net.connect(Number(port), host, () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head && head.length) upstream.write(head)
    upstream.pipe(clientSocket)
    clientSocket.pipe(upstream)
  })
  upstream.on('error', () => clientSocket.destroy())
  clientSocket.on('error', () => upstream.destroy())
})
await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve))
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
const targetUrl = `http://127.0.0.1:${target.address().port}/hello`
const proxiedBody = 'direct:/hello'
const proxyUrl = `http://127.0.0.1:${proxy.address().port}`

function makeContext() {
  return {
    services: {},
    cleaners: [],
    effect(fn) {
      const dispose = fn()
      this.cleaners.push(dispose)
      return dispose
    },
    provide(name, value) {
      this.services[name] = value
      return () => {
        if (this.services[name] === value) delete this.services[name]
      }
    },
    logger() {
      return { info() {}, warn() {}, debug() {} }
    },
  }
}

let passed = 0
function ok(name) {
  passed += 1
  console.log('  ok  ' + name)
}

const initialDispatcher = undici.getGlobalDispatcher()
const initialFetch = undici.fetch
const initialGlobalFetch = globalThis.fetch

let currentApi = null

async function expectProxied(action) {
  const before = currentApi.snapshot().stats.proxied
  const text = await action()
  assert.ok(currentApi.snapshot().stats.proxied > before, 'expected request to go through the local proxy')
  assert.equal(text, proxiedBody)
}
async function expectDirect(action) {
  const before = currentApi.snapshot().stats.direct
  const text = await action()
  assert.equal(currentApi.snapshot().stats.direct, before + 1, 'expected request to bypass the local proxy')
  assert.equal(text, proxiedBody)
}

// --- config validation -----------------------------------------------------
{
  const good = plugin.Config['~standard'].validate({ rules: [{ plugin: 'a', proxy: 'http://127.0.0.1:1' }] })
  assert.equal(good.issues, undefined, 'valid config accepted')
  const bad = plugin.Config['~standard'].validate({ rules: [{ plugin: 'a' }] })
  assert.ok(Array.isArray(bad.issues) && bad.issues.length > 0, 'missing proxy rejected')
  const bad2 = plugin.Config['~standard'].validate({ rules: [{ plugin: 'a', proxy: 'socks5://127.0.0.1:1' }] })
  assert.ok(bad2.issues && /http/.test(bad2.issues[0].message), 'non-http proxy rejected')
  ok('Config Standard Schema accepts valid / rejects invalid')
}

// --- basic: only fake-plugin-a is proxied ----------------------------------
{
  proxyHits = []
  const ctx = makeContext()
  plugin.apply(ctx, {
    proxies: { local: proxyUrl },
    rules: [{ plugin: 'fake-plugin-a', proxy: 'local' }],
  })
  currentApi = ctx.services.pluginProxy
  assert.notEqual(undici.getGlobalDispatcher(), initialDispatcher, 'global dispatcher replaced')
  assert.notEqual(undici.fetch, initialFetch, 'undici.fetch wrapped')

  await expectProxied(() => fixtureA.viaGlobalFetch(targetUrl))
  await expectProxied(() => fixtureA.viaUndiciFetch(targetUrl))
  await expectProxied(() => fixtureA.viaUndiciRequest(targetUrl))
  await expectDirect(() => fixtureB.viaGlobalFetch(targetUrl))
  await expectDirect(() => globalThis.fetch(targetUrl).then((r) => r.text()))

  const snap = ctx.services.pluginProxy.snapshot()
  assert.equal(snap.rules[0].hits, 3, 'hit counter is 3')
  assert.equal(snap.stats.proxied, 3)
  assert.ok(snap.stats.direct >= 2)
  assert.equal(ctx.services.pluginProxy.resolve('fake-plugin-a').rule, 'rule-1')
  assert.equal(ctx.services.pluginProxy.resolve('fake-plugin-b'), null)
  ok('per-package routing: fake-plugin-a proxied (global/undici fetch/request), fake-plugin-b direct')

  ctx.cleaners[0]()
  currentApi = null
  assert.equal(undici.getGlobalDispatcher(), initialDispatcher, 'dispatcher restored')
  assert.equal(undici.fetch, initialFetch, 'undici.fetch restored')
  assert.equal(globalThis.fetch, initialGlobalFetch, 'globalThis.fetch restored')
  assert.equal(await fixtureA.viaGlobalFetch(targetUrl), proxiedBody, 'no interception after cleanup')
  ok('cleanup restores everything')
}

// --- explicit per-request dispatcher (dshmarket's marketFetch passes one) ---
{
  proxyHits = []
  const ctx = makeContext()
  plugin.apply(ctx, { proxies: { local: proxyUrl }, rules: [{ plugin: 'fake-plugin-a', proxy: 'local' }] })
  currentApi = ctx.services.pluginProxy
  const ownAgent = new undici.Agent()
  await expectProxied(() => fixtureA.viaExplicitDispatcher(targetUrl, ownAgent))
  const hitsAfterA = proxyHits.length
  assert.ok(hitsAfterA > 0, 'explicit dispatcher call went through the proxy')
  const ownAgentB = new undici.Agent()
  assert.equal(await fixtureB.viaExplicitDispatcher(targetUrl, ownAgentB), proxiedBody)
  assert.equal(proxyHits.length, hitsAfterA, 'unmatched plugin stays direct with its own dispatcher')
  await ownAgent.destroy()
  await ownAgentB.destroy()
  ctx.cleaners[0]()
  currentApi = null
  ok('explicit per-request dispatcher is routed for a matched plugin only')
}

// --- ESM dynamic import('undici') path (dsh-web-fetch-http uses this) -------
{
  const ctx = makeContext()
  plugin.apply(ctx, { rules: [{ plugin: 'fake-plugin-a', proxy: proxyUrl }] })
  currentApi = ctx.services.pluginProxy
  await expectProxied(() => fixtureA.viaDynamicImportUndici(targetUrl))
  ctx.cleaners[0]()
  currentApi = null
  assert.equal(undici.getGlobalDispatcher(), initialDispatcher, 'dispatcher restored after ESM-hook test')
  ok('ESM dynamic import namespace is routed and restored after cleanup')
}

// --- wildcard + noProxy ----------------------------------------------------
{
  proxyHits = []
  const ctx = makeContext()
  plugin.apply(ctx, {
    rules: [{ plugin: 'fake-plugin-*', proxy: proxyUrl, noProxy: '127.0.0.1' }],
  })
  currentApi = ctx.services.pluginProxy
  await expectDirect(() => fixtureA.viaGlobalFetch(targetUrl)) // noProxy host bypasses the proxy
  ctx.cleaners[0]()
  currentApi = null

  const ctx2 = makeContext()
  plugin.apply(ctx2, { rules: [{ plugin: 'fake-plugin-*', proxy: proxyUrl }] })
  currentApi = ctx2.services.pluginProxy
  await expectProxied(() => fixtureA.viaGlobalFetch(targetUrl))
  await expectProxied(() => fixtureB.viaGlobalFetch(targetUrl))
  ctx2.cleaners[0]()
  currentApi = null
  ok('wildcard and noProxy work')
}

// --- defaultProxy only applies to node_modules-owned calls -----------------
{
  const ctx = makeContext()
  plugin.apply(ctx, { proxies: { local: proxyUrl }, rules: [], defaultProxy: 'local' })
  currentApi = ctx.services.pluginProxy
  await expectProxied(() => fixtureA.viaGlobalFetch(targetUrl))
  await expectDirect(() => globalThis.fetch(targetUrl).then((r) => r.text()))
  ctx.cleaners[0]()
  currentApi = null
  ok('defaultProxy covers owned-but-unmatched calls only')
}

// --- invalid config fails loudly and leaves the dispatcher alone -----------
{
  const ctx = makeContext()
  assert.throws(() => plugin.apply(ctx, { rules: [{ plugin: 'x' }] }), /配置错误/)
  assert.equal(undici.getGlobalDispatcher(), initialDispatcher)
  ok('invalid config throws without touching the dispatcher')
}

await new Promise((resolve) => target.close(resolve))
await new Promise((resolve) => proxy.close(resolve))
console.log(`\nall ${passed} self-test groups passed`)

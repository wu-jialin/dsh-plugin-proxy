/**
 * dsh-plugin-proxy — 为 DeepSeek Harness 的插件指定网络代理。
 *
 * 机制：
 *   1. 把 undici 的全局 dispatcher 换成一个路由 dispatcher；
 *   2. 在 undici.fetch / request / stream / pipeline 与 globalThis.fetch 的入口，
 *      用同步调用栈（不含本文件）找出「发起这次请求的归属包」（node_modules/<pkg>）；
 *   3. 用 AsyncLocalStorage 把命中的路由带到同一次调用的 dispatcher.dispatch。
 *
 * 未命中任何规则的请求原样交给进入本插件之前的 dispatcher（不改变既有行为）。
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire, registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

const routeStorage = new AsyncLocalStorage()
const SELF_DIR = path.dirname(fileURLToPath(import.meta.url)).replaceAll('\\', '/').toLowerCase()

let undiciModules = null
let undiciModulePaths = []

let schemaModule = null

// dsh-settings 只认识 schemastery 形状的 Config（有 toJSON）。schemastery 在
// DSH 安装目录的 node_modules 里；按和 undici 相同的几个候选位置找它。
function loadSchemastery() {
  if (schemaModule) return schemaModule
  const candidates = []
  if (process.env.DSH_INSTALL_DIR) candidates.push(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  }
  if (process.execPath) {
    candidates.push(path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  }
  if (process.env.DSH_PROFILE_DIR) candidates.push(path.join(process.env.DSH_PROFILE_DIR, 'package.json'))
  candidates.push(path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'package.json'))
  candidates.push(import.meta.url)
  for (const from of candidates) {
    try {
      const lib = createRequire(from)('@deepseek-ai/schemastery')
      if (lib && typeof lib.object === 'function') {
        schemaModule = lib
        return lib
      }
    } catch {
      /* 试下一个位置 */
    }
  }
  throw new Error('[dsh-plugin-proxy] 找不到 @deepseek-ai/schemastery')
}

// DSH 可能同时存在多份 undici（宿主安装在 app.asar 的 node_modules 里，
// 而 profile 的 node_modules 里也可能有一份）。它们各自导出自己的
// fetch/request/...，所以必须把找到的每一份都包装起来，不能只取第一份。
function loadUndiciModules() {
  if (undiciModules) return undiciModules
  const errors = []
  const found = []
  const add = (loaded) => {
    if (loaded && typeof loaded.setGlobalDispatcher === 'function' && !found.includes(loaded)) found.push(loaded)
    return loaded
  }
  const attempt = (fromFile, id = 'undici') => {
    try {
      return add(createRequire(fromFile)(id))
    } catch (error) {
      errors.push(error && error.message ? error.message : String(error))
      return null
    }
  }

  attempt(import.meta.url)

  const bases = new Set()
  if (process.env.DSH_PROFILE_DIR) bases.add(process.env.DSH_PROFILE_DIR)
  bases.add(path.join(os.homedir(), '.dsh', 'profiles', 'desktop'))
  bases.add(process.cwd())
  // 宿主自身的 undici（dsh-web-fetch-http 等内置包从 app.asar 的 node_modules 解析）。
  if (process.env.DSH_INSTALL_DIR) bases.add(process.env.DSH_INSTALL_DIR)
  if (process.resourcesPath) bases.add(path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  if (process.execPath) bases.add(path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  for (const base of bases) {
    attempt(path.join(base, 'package.json'))
    const dir = path.join(base, 'node_modules', 'undici')
    try {
      if (fs.existsSync(dir)) attempt(path.join(dir, 'index.js'), path.join(dir, 'index.js'))
    } catch {
      /* ignore */
    }
  }

  if (found.length === 0) {
    throw new Error('[dsh-plugin-proxy] 找不到可用的 undici：' + errors.slice(-3).join(' | '))
  }
  try {
    const cache = createRequire(import.meta.url).cache
    const paths = Object.keys(cache).filter((k) => found.includes(cache[k].exports))
    undiciModulePaths = paths
  } catch {
    /* ignore */
  }
  undiciModules = found
  return found
}

// ---------------------------------------------------------------------------
// 配置校验 / 归一化
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function configError(message, where = []) {
  const error = new Error('[dsh-plugin-proxy] 配置错误：' + message)
  error.name = 'PluginProxyConfigError'
  error.path = where
  return error
}

function toPatternList(value, where) {
  const array = Array.isArray(value) ? value : [value]
  if (array.length === 0) throw configError('plugin/plugins 不能为空', where)
  const out = []
  for (const entry of array) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw configError('plugin/plugins 必须是包名字符串或包名字符串数组', where)
    }
    out.push(entry.trim())
  }
  return out
}

function toNoProxy(value, where) {
  if (value === undefined || value === null) return []
  const items = typeof value === 'string' ? [value] : Array.isArray(value) ? value : null
  if (!items) throw configError('noProxy 应为字符串或字符串数组', where)
  const out = []
  for (const item of items) {
    if (typeof item !== 'string') throw configError('noProxy 的每一项必须是字符串', where)
    for (const piece of item.split(/[,\s]+/)) {
      if (piece.trim()) out.push(piece.trim().toLowerCase())
    }
  }
  return out
}

function looksLikeProxyUrl(value) {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
}

function normalizeProxyUrl(value, where) {
  if (typeof value !== 'string' || !value.trim()) throw configError('proxy 需要一个非空 URL', where)
  let url
  try {
    url = new URL(value.trim())
  } catch {
    throw configError('proxy URL 无效：' + value, where)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw configError('proxy 只支持 http:// 或 https://，收到 ' + url.protocol, where)
  }
  if (!url.hostname) throw configError('proxy URL 缺少主机名', where)
  return url.href
}

function resolveProxy(value, named, where, depth = 0) {
  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') throw configError('proxy 不能为空', where)
    if (looksLikeProxyUrl(text)) return { url: normalizeProxyUrl(text, where), noProxy: [] }
    const next = named[text]
    if (next === undefined) {
      throw configError('未知的代理名 "' + text + '"（请先在 proxies 中定义，或直接写 http(s):// URL）', where)
    }
    if (depth >= 4) throw configError('代理名引用嵌套过深', where)
    return resolveProxy(next, named, where, depth + 1)
  }
  if (isPlainObject(value)) {
    const urlValue = value.url === undefined ? value.uri : value.url
    if (urlValue === undefined) throw configError('proxy 对象缺少 url 字段', where)
    return { url: normalizeProxyUrl(urlValue, where), noProxy: toNoProxy(value.noProxy, where) }
  }
  throw configError('proxy 应为代理名、http(s) URL 或 { url, noProxy } 对象', where)
}

function normalizeRule(rule, where, named) {
  if (!isPlainObject(rule)) throw configError(where + ' 必须是对象', [where])
  const hasPlugin = rule.plugin !== undefined
  const hasPlugins = rule.plugins !== undefined
  if (hasPlugin === hasPlugins) throw configError(where + ' 必须有且只有一个 plugin（或 plugins）字段', [where])
  const patterns = toPatternList(hasPlugin ? rule.plugin : rule.plugins, [where, hasPlugin ? 'plugin' : 'plugins'])
  if (rule.proxy === undefined) throw configError(where + ' 缺少 proxy', [where])
  const spec = resolveProxy(rule.proxy, named, [where, 'proxy'])
  const noProxy = [...spec.noProxy, ...toNoProxy(rule.noProxy, [where, 'noProxy'])]
  return { patterns, proxy: { url: spec.url, noProxy } }
}

function normalizeConfig(raw) {
  const value = raw === undefined || raw === null ? {} : raw
  if (!isPlainObject(value)) throw configError('插件配置必须是一个对象')
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    throw configError('enabled 必须是布尔值', ['enabled'])
  }
  const enabled = value.enabled !== false

  let named = {}
  if (value.proxies !== undefined) {
    if (!isPlainObject(value.proxies)) throw configError('proxies 必须是对象', ['proxies'])
    named = value.proxies
  }

  const rules = []
  if (value.plugins !== undefined || value.proxy !== undefined) {
    if (value.plugins === undefined || value.proxy === undefined) {
      throw configError('顶层快捷写法需要同时提供 plugins 和 proxy', [])
    }
    rules.push(normalizeRule({ plugin: value.plugins, proxy: value.proxy, noProxy: value.noProxy }, '快捷规则', named))
  }
  if (value.rules !== undefined) {
    if (!Array.isArray(value.rules)) throw configError('rules 必须是数组', ['rules'])
    value.rules.forEach((rule, index) => rules.push(normalizeRule(rule, 'rules[' + index + ']', named)))
  }

  const normalizedRules = rules.map((rule, index) => ({ id: 'rule-' + (index + 1), ...rule }))

  let defaultProxy = null
  if (value.defaultProxy !== undefined && value.defaultProxy !== null) {
    const spec = resolveProxy(value.defaultProxy, named, ['defaultProxy'])
    defaultProxy = { url: spec.url, noProxy: spec.noProxy }
  }

  return { enabled, rules: normalizedRules, defaultProxy }
}

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/** 把 schemastery `.volatile()` 字段引用换成它当前的快照。 */
function unwrapVolatileConfig(raw) {
  if (raw === undefined || raw === null) return {}
  const unref = (value) => (
    value !== null && typeof value === 'object' && VOLATILE_WRITE in value && typeof value.get === 'function'
      ? value.get()
      : value
  )
  const root = unref(raw)
  if (!isPlainObject(root)) return root
  const plain = {}
  for (const key of Object.keys(root)) plain[key] = unref(root[key])
  return plain
}

/**
 * dsh-settings 的 Config 表单只会列出 `.volatile()` 字段，所以全部顶层字段都
 * 声明为 volatile：改值不会重挂插件，而是由 `loader/volatile-update` 原地生效。
 */
export const Config = (() => {
  const Schema = loadSchemastery()
  const schema = Schema.object({
    enabled: Schema.boolean().default(true).description('是否启用插件代理').volatile(),
    proxies: Schema.any().default({}).description('命名代理表：名字 → 代理 URL 或 { url, noProxy }').volatile(),
    rules: Schema.any().default([]).description('规则数组：[{ plugin | plugins, proxy, noProxy? }]').volatile(),
    defaultProxy: Schema.any().description('未命中规则时的默认代理').volatile(),
    plugins: Schema.any().description('顶层快捷写法：插件包名（与 proxy 成对）').volatile(),
    proxy: Schema.any().description('顶层快捷写法：代理（与 plugins 成对）').volatile(),
    noProxy: Schema.any().description('顶层快捷写法：不走代理的主机列表').volatile(),
  })
  // 保留旧的 Standard Schema 行为（跨字段校验不能只看 schemastery 原生的字段类型）。
  // ~standard 是原型上的 getter，直接给它的 validate 赋值不会保留，要定义自有属性。
  Object.defineProperty(schema, '~standard', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: {
      version: 1,
      vendor: 'dsh-plugin-proxy',
      validate(value) {
        try {
          normalizeConfig(unwrapVolatileConfig(value))
          return { value: value === undefined ? {} : value }
        } catch (error) {
          return { issues: [{ message: error.message, path: Array.isArray(error.path) ? error.path : [] }] }
        }
      },
    },
  })
  return schema
})()

// ---------------------------------------------------------------------------
// 包名匹配
// ---------------------------------------------------------------------------

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchPattern(pattern, packageName) {
  const patternText = String(pattern).trim().toLowerCase()
  const name = String(packageName).toLowerCase()
  if (!patternText) return false
  if (patternText === '*') return true

  const candidates = [name]
  if (name.startsWith('@') && name.includes('/')) candidates.push(name.slice(name.indexOf('/') + 1))

  const regexp = patternText.includes('*')
    ? new RegExp('^' + patternText.split('*').map(escapeRegExp).join('.*') + '$')
    : null

  for (const candidate of candidates) {
    if (regexp ? regexp.test(candidate) : candidate === patternText) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// 调用栈 → 归属包
// ---------------------------------------------------------------------------

function captureCallsites() {
  const previousPrepare = Error.prepareStackTrace
  const previousLimit = Error.stackTraceLimit
  try {
    Error.stackTraceLimit = 100
    Error.prepareStackTrace = (_error, frames) => frames
    const probe = new Error()
    Error.captureStackTrace(probe, captureCallsites)
    const frames = probe.stack
    return Array.isArray(frames) ? frames : []
  } catch {
    return []
  } finally {
    Error.prepareStackTrace = previousPrepare
    Error.stackTraceLimit = previousLimit
  }
}

function packageNameFromPath(normalizedFile) {
  const marker = '/node_modules/'
  const index = normalizedFile.lastIndexOf(marker)
  if (index === -1) return null
  const rest = normalizedFile.slice(index + marker.length).split('/')
  const first = rest[0]
  if (!first) return null
  if (first.startsWith('@')) {
    if (!rest[1]) return null
    return (first + '/' + rest[1]).toLowerCase()
  }
  return first.toLowerCase()
}

function ownersFromStack() {
  const owners = []
  for (const frame of captureCallsites()) {
    let file
    try {
      file = frame.getFileName()
    } catch {
      continue
    }
    if (!file) continue
    if (file.startsWith('node:')) continue
    if (file.startsWith('file://')) {
      try {
        file = fileURLToPath(file)
      } catch {
        continue
      }
    }
    const normalized = file.replaceAll('\\', '/').toLowerCase()
    if (normalized === SELF_DIR || normalized.startsWith(SELF_DIR + '/')) continue
    const owner = packageNameFromPath(normalized)
    if (owner && !owners.includes(owner)) owners.push(owner)
  }
  return owners
}

// ---------------------------------------------------------------------------
// noProxy
// ---------------------------------------------------------------------------

function bypassProxy(spec, origin) {
  if (!spec.noProxy || spec.noProxy.length === 0) return false
  let host
  let port
  try {
    const url = new URL(origin)
    host = url.hostname.toLowerCase()
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
    port = url.port || (url.protocol === 'https:' ? '443' : '80')
  } catch {
    return false
  }

  for (const raw of spec.noProxy) {
    let entry = raw.trim().toLowerCase()
    if (!entry) continue
    if (entry === '*') return true

    let entryHost = entry
    let entryPort = null
    if (entry.startsWith('[')) {
      const close = entry.indexOf(']')
      entryHost = entry.slice(1, close)
      const rest = entry.slice(close + 1)
      if (rest.startsWith(':')) entryPort = rest.slice(1)
    } else if ((entry.match(/:/g) || []).length === 1) {
      const colon = entry.lastIndexOf(':')
      entryHost = entry.slice(0, colon)
      entryPort = entry.slice(colon + 1)
    }

    if (entryPort !== null && String(port) !== entryPort) continue

    if (entryHost.startsWith('*.')) {
      const suffix = entryHost.slice(1)
      if (host.endsWith(suffix) || host === entryHost.slice(2)) return true
      continue
    }
    if (host === entryHost || host.endsWith('.' + entryHost)) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// 安装 / 清理
// ---------------------------------------------------------------------------

let activeInstallation = null

function maskUrl(url) {
  try {
    const u = new URL(url)
    if (u.username || u.password) {
      u.username = '***'
      u.password = '***'
    }
    return u.toString()
  } catch {
    return url
  }
}

function install(config, ctx) {
  const modules = loadUndiciModules()
  const mod = modules[0]
  const previousDispatchers = modules.map((m) => m.getGlobalDispatcher())
  const previousDispatcher = previousDispatchers[0]
  const previousGlobalFetch = globalThis.fetch

  const stats = {
    dispatches: 0,
    proxied: 0,
    direct: 0,
    unmatched: [],
  }

  // 进程内可能并存多份 undici（例如宿主内置 undici 8 与插件目录里的 undici 7），
  // 不同大版本的 handler 回调协议互不兼容（u7 传 onConnect，u8 要 onRequestStart）。
  // 跨副本调用 ProxyAgent.dispatch 会在发出网络连接前报 UND_ERR_INVALID_ARG
  // "invalid onRequestStart method"（表现为秒级 fetch failed），因此每个 undici
  // 副本必须用自己的 ProxyAgent 派发属于它的 handler。
  const agentsByMod = new Map()
  function agentFor(targetMod, url) {
    const owner = targetMod && typeof targetMod.ProxyAgent === 'function' ? targetMod : mod
    let byUrl = agentsByMod.get(owner)
    if (!byUrl) {
      byUrl = new Map()
      agentsByMod.set(owner, byUrl)
    }
    let agent = byUrl.get(url)
    if (!agent) {
      agent = new owner.ProxyAgent({ uri: url })
      byUrl.set(url, agent)
    }
    return agent
  }

  function allProxyAgents() {
    const list = []
    for (const byUrl of agentsByMod.values()) {
      for (const agent of byUrl.values()) list.push(agent)
    }
    return list
  }

  const routes = config.rules.map((rule) => ({
    id: rule.id,
    patterns: rule.patterns,
    proxy: rule.proxy,
    hits: 0,
    dispatcher: agentFor(mod, rule.proxy.url),
  }))

  const defaultRoute = config.defaultProxy
    ? { id: 'default', patterns: ['*'], proxy: config.defaultProxy, hits: 0, dispatcher: agentFor(mod, config.defaultProxy.url) }
    : null

  function chooseRoute() {
    const owners = ownersFromStack()
    return chooseRouteFor(owners)
  }

  function chooseRouteFor(owners) {
    if (owners.length === 0) return undefined
    for (const owner of owners) {
      for (const route of routes) {
        if (route.patterns.some((pattern) => matchPattern(pattern, owner))) return route
      }
    }
    if (defaultRoute) return defaultRoute
    for (const owner of owners) {
      if (!stats.unmatched.includes(owner) && stats.unmatched.length < 20) stats.unmatched.push(owner)
    }
    return undefined
  }

  class RoutingDispatcher extends mod.Dispatcher {
    dispatch(opts, handler) {
      stats.dispatches += 1
      const route = routeStorage.getStore()
      if (route && !bypassProxy(route.proxy, opts && opts.origin)) {
        stats.proxied += 1
        route.hits += 1
        return agentFor(mod, route.proxy.url).dispatch(opts, handler)
      }
      stats.direct += 1
      return previousDispatcher.dispatch(opts, handler)
    }
    close(callback) {
      promiseAllSettledAgents('close').then(() => callback && callback(null), (error) => callback && callback(error))
    }
    destroy(error, callback) {
      if (typeof error === 'function') {
        callback = error
        error = null
      }
      promiseAllSettledAgents('destroy', error).then(() => callback && callback(null), (err) => callback && callback(err))
    }
  }

  const routing = new RoutingDispatcher()
  routing.isMockActive = false

  // 有些包（比如 dshmarket 的 marketFetch）每次请求都显式传自己的
  // dispatcher（new Agent()），根本不经过全局 dispatcher。这类调用在
  // DispatcherBase.prototype.dispatch 才看得到；此时用调用栈命中规则就改走
  // 规则代理的 dispatcher（routeStorage 已存在的内部 dispatch 不重复处理）。
  const explicitDispatchProtos = new Set()
  let routedDispatchDepth = 0
  function callRouteDispatcher(route, targetMod, opts, handler) {
    const dispatcher = agentFor(targetMod, route.proxy.url)
    routedDispatchDepth += 1
    try {
      return dispatcher.dispatch(opts, handler)
    } finally {
      routedDispatchDepth -= 1
    }
  }
  function patchExplicitDispatch(targetMod) {
    const classes = [targetMod.Agent, targetMod.ProxyAgent, targetMod.EnvHttpProxyAgent]
    for (const klass of classes) {
      if (typeof klass !== 'function') continue
      let proto = klass.prototype
      while (proto && proto !== Object.prototype) {
        const descriptor = Object.getOwnPropertyDescriptor(proto, 'dispatch')
        if (descriptor && typeof descriptor.value === 'function') {
          if (explicitDispatchProtos.has(proto)) break
          explicitDispatchProtos.add(proto)
          const original = descriptor.value
          const wrapped = function (opts, handler) {
            let route = routeStorage.getStore()
            if (route) {
              // 已经是路由上下文：对真正被路由的 ProxyAgent 直接放行；对
              // 其他显式 dispatcher（例如 Agent）改由该路由的 ProxyAgent 发出。
              if (routedDispatchDepth > 0 || bypassProxy(route.proxy, opts && opts.origin)) {
                return original.call(this, opts, handler)
              }
              if (this === agentFor(targetMod, route.proxy.url)) {
                // ProxyAgent.dispatch 内部还会调用其私有 Agent.dispatch，
                // 用 depth 标记这段内部调用，避免再次改道造成递归。
                routedDispatchDepth += 1
                try {
                  return original.call(this, opts, handler)
                } finally {
                  routedDispatchDepth -= 1
                }
              }
              stats.dispatches += 1
              stats.proxied += 1
              route.hits += 1
              return callRouteDispatcher(route, targetMod, opts, handler)
            }
            try {
              route = chooseRoute()
            } catch {
              route = undefined
            }
            if (!route || bypassProxy(route.proxy, opts && opts.origin)) return original.call(this, opts, handler)
            stats.dispatches += 1
            stats.proxied += 1
            route.hits += 1
            return routeStorage.run(route, () => callRouteDispatcher(route, targetMod, opts, handler))
          }
          try {
            descriptor.value = wrapped
            Object.defineProperty(proto, 'dispatch', descriptor)
            if (proto.dispatch === wrapped) patchList.push({ mod: proto, key: 'dispatch', original, wrapped })
          } catch {
            /* ignore */
          }
          break
        }
        proto = Object.getPrototypeOf(proto)
      }
    }
  }

  function promiseAllSettledAgents(method, arg) {
    const jobs = []
    for (const agent of allProxyAgents()) {
      try {
        const maybe = agent[method] ? agent[method](arg) : undefined
        jobs.push(Promise.resolve(maybe).catch(() => {}))
      } catch {
        /* ignore teardown errors */
      }
    }
    return Promise.all(jobs)
  }

  const patchList = []
  const patchMethods = ['fetch', 'request', 'stream', 'pipeline']

  function makeWrapped(original) {
    const wrapped = function (...args) {
      let route
      try {
        route = chooseRoute()
      } catch {
        route = undefined
      }
      if (!route) return Reflect.apply(original, this, args)
      return routeStorage.run(route, () => Reflect.apply(original, this, args))
    }
    try {
      Object.defineProperty(wrapped, 'name', { value: 'dsh-plugin-proxy:' + (original.name || 'fetch'), configurable: true })
    } catch {
      /* ignore */
    }
    return wrapped
  }

  // dsh-web-fetch-http 这类内置包用 `await import('undici')` 拿 ESM 命名空间。
  // Node 对 CJS 的 ESM 命名空间是创建时的静态快照（之后改 module.exports 不生效），
  // 所以此前调用过的包已经拿到旧的 fetch。用 module.registerHooks 把之后的
  // 'undici' import 重定向到 data: URL shim；shim 的导出在调用时走 chooseRoute()。
  const undiciWrapKey = Symbol.for('dsh-plugin-proxy.wrapUndici')
  const previousUndiciWrap = globalThis[undiciWrapKey]
  globalThis[undiciWrapKey] = (original) => makeWrapped(original)

  let undiciHooks = null
  try {
    if (typeof registerHooks === 'function' && undiciModulePaths.length) {
      const shimByUrl = new Map()
      for (const file of undiciModulePaths) {
        const url = pathToFileURL(file).href
        const q = JSON.stringify(url)
        const source = [
          `export * from ${q};`,
          `const __dshUndici = await import(${q});`,
          `// dsh-plugin-proxy undici shim ${Date.now()} ${Math.random()}`,
          `const __dshWrap = globalThis[Symbol.for('dsh-plugin-proxy.wrapUndici')];`,
          `export const fetch = __dshWrap(__dshUndici.fetch);`,
          `export const request = __dshWrap(__dshUndici.request);`,
          `export const stream = __dshWrap(__dshUndici.stream);`,
          `export const pipeline = __dshWrap(__dshUndici.pipeline);`,
        ].join('\n')
        shimByUrl.set(url, 'data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
      }
      undiciHooks = registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier !== 'undici') return nextResolve(specifier, context)
          let result
          try {
            result = nextResolve(specifier, context)
          } catch (error) {
            // 包自己的 node_modules 链里没有 undici（例如测试 fixture）时，用已找到的第一份。
            if (undiciModulePaths.length) {
              const fallback = shimByUrl.get(pathToFileURL(undiciModulePaths[0]).href)
              if (fallback) return { url: fallback, shortCircuit: true }
            }
            throw error
          }
          if (result && shimByUrl.has(result.url)) {
            return { url: shimByUrl.get(result.url), shortCircuit: true }
          }
          return result
        },
      })
    }
  } catch (error) {
    try {
      ctx.logger('dsh-plugin-proxy').warn('undici import hook 安装失败: ' + (error && error.message ? error.message : error))
    } catch {
      /* ignore */
    }
  }

  for (const targetMod of modules) {
    for (const key of patchMethods) {
      const original = targetMod[key]
      if (typeof original !== 'function') continue
      const descriptor = Object.getOwnPropertyDescriptor(targetMod, key)
      if (descriptor && descriptor.writable === false && descriptor.configurable === false) continue
      const wrapped = makeWrapped(original)
      try {
        Object.defineProperty(targetMod, key, { value: wrapped, writable: true, configurable: true, enumerable: descriptor ? descriptor.enumerable : true })
      } catch {
        continue
      }
      if (targetMod[key] === wrapped) patchList.push({ mod: targetMod, key, original, wrapped })
    }

    patchExplicitDispatch(targetMod)
  }

  let wrappedGlobalFetch = null
  if (typeof previousGlobalFetch === 'function') {
    wrappedGlobalFetch = makeWrapped(previousGlobalFetch)
    try {
      globalThis.fetch = wrappedGlobalFetch
    } catch {
      wrappedGlobalFetch = null
    }
  }

  // 只需要通过主副本设置全局槽位：其余副本的 fetch/request/stream/pipeline
  // 已由 makeWrapped 包上 routeStorage，内部再走到各自已 patch 的显式 dispatch。
  // 用 8.x 的 setGlobalDispatcher 会再包一层 Dispatcher1Wrapper，所以恢复时
  // 同时比对这个包装对象与 routing 本身。
  mod.setGlobalDispatcher(routing)
  const installedGlobalDispatcher = mod.getGlobalDispatcher()

  const api = {
    name: 'pluginProxy',
    dispatcher: routing,
    resolve(pluginName) {
      const name = String(pluginName || '').toLowerCase()
      for (const route of routes) {
        if (route.patterns.some((pattern) => matchPattern(pattern, name))) {
          return { proxy: maskUrl(route.proxy.url), url: maskUrl(route.proxy.url), noProxy: [...route.proxy.noProxy], rule: route.id }
        }
      }
      if (defaultRoute) return { proxy: maskUrl(defaultRoute.proxy.url), url: maskUrl(defaultRoute.proxy.url), noProxy: [...defaultRoute.proxy.noProxy], rule: 'default' }
      return null
    },
    snapshot() {
      return {
        enabled: true,
        rules: routes.map((route) => ({
          id: route.id,
          patterns: [...route.patterns],
          proxy: maskUrl(route.proxy.url),
          noProxy: [...route.proxy.noProxy],
          hits: route.hits,
        })),
        defaultProxy: defaultRoute ? { proxy: maskUrl(defaultRoute.proxy.url), noProxy: [...defaultRoute.proxy.noProxy], hits: defaultRoute.hits } : null,
        stats: { dispatches: stats.dispatches, proxied: stats.proxied, direct: stats.direct, unmatched: [...stats.unmatched] },
      }
    },
  }

  let disposeService = null
  try {
    disposeService = ctx.provide('pluginProxy', api)
  } catch (error) {
    // 服务注册不是路由生效的前提；注册失败不回滚 dispatcher。
    try {
      ctx.logger('dsh-plugin-proxy').warn('pluginProxy 服务注册失败: ' + (error && error.message ? error.message : error))
    } catch {
      /* ignore */
    }
  }

  let disposed = false
  function dispose() {
    if (disposed) return
    disposed = true
    try {
      if (undiciHooks) undiciHooks.deregister()
    } catch {
      /* ignore */
    }
    try {
      if (previousUndiciWrap === undefined) delete globalThis[undiciWrapKey]
      else globalThis[undiciWrapKey] = previousUndiciWrap
    } catch {
      /* ignore */
    }
    for (const item of patchList) {
      try {
        if (item.mod[item.key] === item.wrapped) item.mod[item.key] = item.original
      } catch {
        /* ignore */
      }
    }
    if (wrappedGlobalFetch && globalThis.fetch === wrappedGlobalFetch) {
      try {
        globalThis.fetch = previousGlobalFetch
      } catch {
        /* ignore */
      }
    }
    try {
      const currentGlobal = mod.getGlobalDispatcher()
      if (currentGlobal === routing || currentGlobal === installedGlobalDispatcher) {
        mod.setGlobalDispatcher(previousDispatcher)
      }
    } catch {
      /* ignore */
    }
    for (const agent of allProxyAgents()) {
      try {
        const maybe = agent.destroy()
        if (maybe && typeof maybe.catch === 'function') maybe.catch(() => {})
      } catch {
        /* ignore */
      }
    }
    try {
      if (typeof disposeService === 'function') disposeService()
    } catch {
      /* ignore */
    }
  }

  return { dispose, api }
}

export function apply(ctx, rawConfig) {
  const readConfig = () => normalizeConfig(unwrapVolatileConfig(rawConfig))

  if (activeInstallation) {
    try {
      activeInstallation.dispose()
    } catch {
      /* ignore */
    }
    activeInstallation = null
  }

  ctx.effect(() => {
    let handle = null
    let goodConfig = readConfig()

    const stop = () => {
      if (!handle) return
      const old = handle
      handle = null
      if (activeInstallation === old) activeInstallation = null
      try {
        old.dispose()
      } catch {
        /* ignore */
      }
    }

    const start = (config) => {
      if (!config.enabled) {
        try {
          ctx.logger('dsh-plugin-proxy').info('dsh-plugin-proxy 已禁用（enabled: false），不拦截任何请求。')
        } catch {
          /* ignore */
        }
        return
      }
      const created = install(config, ctx)
      handle = created
      activeInstallation = created
      try {
        ctx.logger('dsh-plugin-proxy').info(
          'dsh-plugin-proxy 已启用：' + config.rules.length + ' 条规则' + (config.defaultProxy ? ' + 默认代理' : ''),
        )
      } catch {
        /* ignore */
      }
    }

    start(goodConfig)

    // settings 页面写入的是 volatile 字段：Loader 不重挂插件，只更新这些
    // 引用并发出 loader/volatile-update。这里按新快照重建 dispatcher。
    const off = typeof ctx.on === 'function'
      ? ctx.on('loader/volatile-update', () => {
          let next
          try {
            next = readConfig()
          } catch (error) {
            try {
              ctx.logger('dsh-plugin-proxy').warn('dsh-plugin-proxy 配置无效，保持原配置：' + (error && error.message ? error.message : error))
            } catch {
              /* ignore */
            }
            return
          }
          stop()
          try {
            start(next)
            goodConfig = next
          } catch (error) {
            try {
              ctx.logger('dsh-plugin-proxy').warn('dsh-plugin-proxy 重新应用配置失败，回退：' + (error && error.message ? error.message : error))
            } catch {
              /* ignore */
            }
            try {
              start(goodConfig)
            } catch {
              /* ignore */
            }
          }
        })
      : null

    return () => {
      try {
        if (typeof off === 'function') off()
      } catch {
        /* ignore */
      }
      stop()
    }
  }, 'dsh-plugin-proxy: per-plugin outbound proxy routing')
}

export default { Config, apply }

# 插件代理（dsh-plugin-proxy）

按**插件包名**为 DeepSeek Harness 插件配置出站 HTTP(S) 网络代理：指定哪些插件走哪个代理，其余流量保持原样。

## 配置

**推荐方式**：打开 DSH **设置 → 插件代理**，填入代理地址并添加需要走代理的插件，点击「保存并应用」即可，
不需要编辑 JSON 或 YAML。

**进阶配置**（多个代理、`noProxy`、`defaultProxy` 等）：在 profile 的 `cordis.patch.yml` 里找到本插件那一行
（`id: plugin-proxy`），修改它的 `config`：

```yaml
config:
  proxies:
    local: http://127.0.0.1:7890
    office:
      url: http://10.0.0.8:3128
      noProxy: intranet.local, 10.0.0.0/8
  rules:
    - plugin: '@deepseek-ai/dsh-web-fetch-http'
      proxy: local
    - plugin: ['dsh-remotion', '@scope/other-*']
      proxy: office
      noProxy: localhost,127.0.0.1
  # 可选：有插件归属、但没命中任何 rules 的请求走它
  defaultProxy: local
```

最短写法：

```yaml
config:
  plugins: ['@deepseek-ai/dsh-web-fetch-http']
  proxy: http://127.0.0.1:7890
```

### 字段

| 字段 | 说明 |
| --- | --- |
| `enabled` | 默认 `true`；设为 `false` 关闭本插件（不拦截任何请求）。 |
| `proxies` | 命名代理表。值可以是 `http(s)://` URL 字符串，或 `{ url, noProxy }` 对象。 |
| `rules` | 规则数组，**从上到下第一个命中的生效**。 |
| `rules[].plugin` / `plugins` | 一个包名，或包名数组。支持 `*` 通配（如 `@scope/*`、`dsh-*`）；写不带 scope 的短名（如 `dsh-remotion`）也可匹配。 |
| `rules[].proxy` | 代理：`proxies` 里的名字、直接写 `http(s)://` URL，或 `{ url, noProxy }`。只支持 HTTP(S) 代理，可带 `user:pass@`。 |
| `rules[].noProxy` | 该规则直连的主机列表（逗号或空白分隔），如 `localhost, 127.0.0.1, .corp.local`。 |
| `defaultProxy` | 可选。`node_modules` 里任意包发起的、未命中 rules 的请求走它。 |
| 顶层 `plugins` + `proxy`（+ `noProxy`） | 最短的快捷写法，等价于一条规则。 |

`noProxy` 的写法：`host`、`host:port`、`.example.com`（含子域）、`*.example.com`、`*`；IPv6 用 `[::1]` 形式。

## 覆盖范围

- 被替换的入口：`undici.fetch` / `undici.request` / `undici.stream` / `undici.pipeline` 以及 `globalThis.fetch`
  （Node 内置 fetch 与 undici 共用全局 dispatcher，两者都生效）。
- `await import('undici')` 拿到的 ESM 命名空间同样覆盖（`module.registerHooks` 重定向到 data: URL shim）。
- 归属判断：发起调用的同步调用栈里出现 `node_modules/<包名>/…` 的路径。调用栈里出现的包，
  只要有一个命中规则，就按规则走；命中多条时按规则顺序。
- 未命中任何规则的请求原封不动交给进入本插件之前的 dispatcher（如果别的插件已经装过全局
  dispatcher，它仍然是下一层）。
- **不覆盖**：`node:http` / `node:https` 原生模块（如 axios 默认的 http adapter）、子进程、
  Worker 线程；插件自己显式传入 `dispatcher` 的请求也不会走本路由（可改用
  `ctx.pluginProxy.dispatcher` 并配合 `dispatcher.request({...})`）。
- 与 `dsh-http-proxy` 这类换过全局 dispatcher 的插件共存时，本插件保底会把未命中的请求交给
  它原来的 dispatcher。

## 服务 API

插件注册名为 `pluginProxy` 的 Cordis 服务：

```ts
ctx.get('pluginProxy').resolve('@deepseek-ai/dsh-web-fetch-http')
// → { proxy: 'http://127.0.0.1:7890/', url: '...', noProxy: [], rule: 'rule-1' } | null

ctx.get('pluginProxy').snapshot()
// → { enabled, rules: [{ id, patterns, proxy, noProxy, hits }], defaultProxy, stats: { dispatches, proxied, direct, unmatched } }

ctx.get('pluginProxy').dispatcher // 可供显式传入 fetch(url, { dispatcher })
```

`snapshot().stats.hits` 可用来确认某个插件的请求到底有没有被代理（`proxied` 增长）。

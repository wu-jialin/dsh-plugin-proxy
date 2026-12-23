# dsh-plugin-proxy · 插件代理

为 DeepSeek Harness（dsh）的插件按包名配置出站 HTTP(S) 代理：**指定哪些插件走哪个代理**。

- 插件包：`dsh-plugin-proxy`（本目录即 bundle 根目录，`dsh.bundle.patch` 指向 `cordis.patch.yml`）
- Cordis 插件 id：`plugin-proxy`
- 提供的服务：`pluginProxy`

## 安装

用插件管理器把本仓库作为 bundle 安装：

```
plugin_manager → install_bundle → target: https://github.com/<owner>/dsh-plugin-proxy.git
```

也可以下载仓库 ZIP 解压后，把本地解压目录作为 `target` 安装。

`cordis.patch.yml` 会往 profile 的插件清单里插入一行 `id: plugin-proxy / name: dsh-plugin-proxy`，
默认 `config: {}`（无规则 → 不拦截任何请求）。

## 配置

### 在设置里修改（推荐）

打开 DSH 的 **设置 → 插件代理** 页面：填入「代理地址」（例如 `127.0.0.1:7890`），
再添加需要走代理的插件（例如 `dshmarket`），点击「保存并应用」即可，其他请求保持直连。
页面还提供常用插件下拉、启用开关和「还原为当前配置」。

保存后通过 `loader/volatile-update` 立即生效，不需要重启。该页面由 `lib/client.js`
通过 `settings.section` 注册（id: `dsh-plugin-proxy`）。

下面的 YAML 写法仍然可用，和设置页等价。

编辑那一行的 `config`（profile 的 `cordis.patch.yml`）：

```yaml
config:
  proxies:
    local: http://127.0.0.1:7890
    office:
      url: http://10.0.0.8:3128
      noProxy: intranet.local
  rules:
    - plugin: '@deepseek-ai/dsh-web-fetch-http'   # 一个包名
      proxy: local                                  # 引用 proxies 里的名字
    - plugin: ['dsh-remotion', '@scope/other-*']   # 包名数组，支持 * 通配
      proxy: office
      noProxy: localhost,127.0.0.1                 # 该规则直连的主机
  # optional: 有 node_modules 归属、但没命中任何 rule 的请求走它
  defaultProxy: local
```

最短写法：

```yaml
config:
  plugins: ['@deepseek-ai/dsh-web-fetch-http']
  proxy: http://127.0.0.1:7890
```

### 字段速查

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `enabled` | boolean，默认 `true` | 设为 `false` 关闭插件（不拦截）。 |
| `proxies` | 对象 | 命名代理表：`name: 'http(s)://…'` 或 `name: { url, noProxy }`。 |
| `rules` | 数组 | 从上到下第一条命中的生效。 |
| `rules[].plugin` / `plugins` | string 或 string[] | 目标插件包名；支持 `*` 通配与不带 scope 的短名（`dsh-remotion`）。 |
| `rules[].proxy` | string 或对象 | 代理名、`http(s)://` URL、或 `{ url, noProxy }`。只支持 HTTP(S) 代理（可带 `user:pass@`）。 |
| `rules[].noProxy` | string 或 string[] | 该规则直连：`host`、`host:port`、`.example.com`、`*.example.com`、`*`、`[::1]`；逗号或空白分隔。 |
| `defaultProxy` | 同 proxy | 可选：有包归属但未命中 rules 的请求走它。 |
| 顶层 `plugins`+`proxy`（+`noProxy`） | — | 快捷写法，等价于一条规则。 |

## 工作原理

1. `apply()` 用 `ctx.effect` 安装：保存 `undici.getGlobalDispatcher()` 为 previous，然后
   `undici.setGlobalDispatcher(routing)`；并把 `undici.fetch/request/stream/pipeline` 和
   `globalThis.fetch` 包一层。
2. 包装函数在**同步入口**用 `Error.prepareStackTrace` 捕获 CallSite 栈，从
   `…/node_modules/<pkg>/…` 里取出「这次调用归属的包」，按 rules 匹配。
3. 命中后用 `AsyncLocalStorage` 把路由带进 `routing.dispatch()` —— 那时调用栈已经只剩
   undici 内部帧，所以只能靠 ALS。`dispatch` 里若没有路由（或 `noProxy` 命中）就原样
   `previous.dispatch(...)`，有路由就用该代理的 `undici.ProxyAgent.dispatch(...)`。
4. `ctx.effect` 的清理函数会还原被替换的函数/全局 dispatcher 并销毁 ProxyAgent。
5. 有的内置包用 `await import('undici')` 取 ESM 命名空间（Node 对 CJS 的 ESM 命名空间是
   创建时快照，只改 `module.exports` 看不到）。安装时还会用 `node:module` 的 `registerHooks`
   把之后对 `'undici'` 的 import 重定向到 `data:` URL shim（每条 undici 路径一个，URL 带
   nonce，避免 HMR 重载时复用旧模块缓存）；shim 的 fetch/request/stream/pipeline 调用当前
   install 的包装函数。清理时 deregister。

## 覆盖范围与限制

- 覆盖 `undici.fetch`、`undici.request`、`undici.stream`、`undici.pipeline`、`globalThis.fetch`
  （Node 内置 fetch 与 undici 共用全局 dispatcher 符号 `Symbol.for('undici.globalDispatcher.2')`）。
- `await import('undici')` 得到的 ESM 命名空间同样覆盖（`module.registerHooks` 重定向到 shim）。
- 只按「同步调用栈里的 node_modules 包名」归属；命中多个包时按规则顺序。
- 不覆盖：`node:http`/`node:https`（axios 默认 adapter）、子进程、Worker 线程，以及自己
  显式传 `dispatcher` 的请求（可改用 `ctx.get('pluginProxy').dispatcher`）。
- 宿主 `plugin-manager` 更新 GitHub 仓库插件前的连通性检查是 `git ls-remote` 子进程，
  不经过本插件。直连较慢时可把它自己的 `githubConnectionTimeoutMs` 调大（在
  `cordis.patch.yml` 里给 `id: plugin-manager` 的 config 加），或给 git 配代理。
- 未命中的请求交给 previous dispatcher，与 `dsh-http-proxy` 等已改全局 dispatcher 的插件可共存。

## 服务 API

```js
ctx.get('pluginProxy').resolve('@deepseek-ai/dsh-web-fetch-http') // → { proxy, url, noProxy, rule } | null
ctx.get('pluginProxy').snapshot()   // → { enabled, rules: [{id,patterns,proxy,noProxy,hits}], defaultProxy, stats }
ctx.get('pluginProxy').dispatcher   // routing dispatcher，可供显式传给 fetch(url, { dispatcher })
```

## 自测

```
node test/selftest.mjs
```

用本地假 target 与本地假 HTTP proxy 验证：按包名走代理、非目标包直连、通配符、noProxy、
cleanup 还原、配置校验。详见 `test/selftest.mjs`。

## 开发约定

- 入口 `lib/index.js` 是 ESM；`export function apply(ctx, config)` + `export const Config`
  （`@deepseek-ai/schemastery` schema，顶层字段带 `.volatile()` 供设置表单；另带 `~standard`
  校验兼容）。
- 设置页在 `lib/client.js`：`window.__ModuleLoader__.load` 导出 client 插件
  （`inject: ['slots', 'configForms']`），通过 `settings.section` 注册 `id: dsh-plugin-proxy`。
  `package.json` 声明 `dsh.client.platform: web` 与 `./client` 导出。
- 不依赖 dsh 内部导入：`undici` 从同 profile 的 `node_modules` 解析，找不到时回退
  `DSH_PROFILE_DIR` / `~/.dsh/profiles/desktop`。

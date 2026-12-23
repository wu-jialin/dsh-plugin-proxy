# Plugin Proxy (dsh-plugin-proxy)

Configure an outbound HTTP(S) proxy **per DeepSeek Harness plugin package**: pick which plugins go through which proxy, and leave everything else untouched.

## Configuration

**Recommended:** open DSH **Settings → 插件代理**, fill in the proxy address and add the plugins
that should use it, then click **保存并应用** (Save & Apply). No JSON or YAML editing is required.

**Advanced (multiple proxies / `noProxy` / `defaultProxy`):** edit the `config` of this plugin's row
(`id: plugin-proxy`) in the profile's `cordis.patch.yml`:

```yaml
config:
  proxies:
    local: http://127.0.0.1:7890
    office:
      url: http://10.0.0.8:3128
      noProxy: intranet.local
  rules:
    - plugin: '@deepseek-ai/dsh-web-fetch-http'
      proxy: local
    - plugin: ['dsh-remotion', '@scope/other-*']
      proxy: office
  defaultProxy: local   # optional: packages with no matching rule
```

Short form:

```yaml
config:
  plugins: ['@deepseek-ai/dsh-web-fetch-http']
  proxy: http://127.0.0.1:7890
```

Fields: `enabled` (default `true`); `proxies` (named proxy table: URL string or `{ url, noProxy }`); `rules` (first match wins: `plugin`/`plugins` — string or array, `*` wildcards and bare scope-less names work; `proxy` — a name, a `http(s)://` URL, or `{ url, noProxy }`; optional `noProxy`); `defaultProxy` (optional: owner is in node_modules but no rule matched); shortcut top-level `plugins` + `proxy` (+ `noProxy`).

## Coverage

- Patched entry points: `undici.fetch`, `undici.request`, `undici.stream`, `undici.pipeline`, and `globalThis.fetch` (Node's built-in fetch shares undici's global dispatcher). The ESM namespace from `await import('undici')` is covered too via a `module.registerHooks` data: URL shim.
- Attribution: the synchronous call stack at entry is scanned for a `node_modules/<package>/...` path. If any package on the stack matches a rule, that rule applies.
- Unmatched requests go to the dispatcher that was installed before this plugin (chaining with plugins like dsh-http-proxy is preserved).
- Not covered: `node:http`/`node:https` (e.g. axios default adapter), child processes, workers, or requests with an explicitly supplied `dispatcher` (use `ctx.get('pluginProxy').dispatcher` for those).

## Service API

The plugin provides a Cordis service named `pluginProxy`: `resolve(pluginName)` → matched rule or null; `snapshot()` → rules, hit counts and `stats: { dispatches, proxied, direct, unmatched }`; `dispatcher` → the routing dispatcher.

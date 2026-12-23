# dsh-plugin-proxy · Plugin Proxy

Per-package outbound HTTP(S) proxy routing for DeepSeek Harness plugins.

- bundle package: `dsh-plugin-proxy` (this directory, `dsh.bundle.patch` → `cordis.patch.yml`)
- Cordis plugin id: `plugin-proxy`
- provided service: `pluginProxy`

## Install

Install this repository as a bundle with the plugin manager (`plugin_manager → install_bundle` with
`target: https://github.com/<owner>/dsh-plugin-proxy.git`), or install from an unpacked ZIP of this
repository. `cordis.patch.yml` inserts one row:

```yaml
- insert:
    - id: plugin-proxy
      name: 'dsh-plugin-proxy'
      config: {}
```

## Configuration

### Edit in Settings (recommended)

Open DSH's **Settings → 插件代理** page, enter the proxy address (e.g. `127.0.0.1:7890`),
add the plugins that should use it (e.g. `dshmarket`), and click Save & Apply. All other
requests stay direct. The page also includes a common-plugin picker, an enable switch and a
"Restore to current config" button.

Saving goes through `loader/volatile-update` and applies immediately without a restart. The
page is registered by `lib/client.js` via `settings.section` (id: `dsh-plugin-proxy`).

The YAML below remains available and is equivalent to the settings page.

Edit that row's `config` in the profile's `cordis.patch.yml`:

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
  defaultProxy: local
```

Short form:

```yaml
config:
  plugins: ['@deepseek-ai/dsh-web-fetch-http']
  proxy: http://127.0.0.1:7890
```

Fields: `enabled` (default true); `proxies` (name → URL string or `{ url, noProxy }`); `rules` (first
match wins: `plugin`/`plugins` string or array, `*` wildcards and bare scope-less names;
`proxy` name / URL / `{ url, noProxy }`; optional `noProxy`); optional `defaultProxy`; top-level
shortcut `plugins` + `proxy` (+ `noProxy`).

## How it works

`apply()` swaps `undici.setGlobalDispatcher()` for a routing dispatcher (keeping the previous one
as fallback) and wraps `undici.fetch/request/stream/pipeline` plus `globalThis.fetch`. At the
synchronous entry it captures a CallSite stack, reads the owning `node_modules/<pkg>` package, matches
the rules, and transports the route to `dispatcher.dispatch()` via `AsyncLocalStorage` (the stack
is gone by then). Unmatched requests fall through to the previous dispatcher unchanged. Cleanup
restores every replaced function/global.

Not covered: `node:http`/`node:https`, child processes, workers, or requests that pass an explicit
`dispatcher` (use `ctx.get('pluginProxy').dispatcher` for those).

The host `plugin-manager`'s GitHub connectivity pre-check is a `git ls-remote` child process and
does not go through this plugin. If direct access is slow, raise that plugin's own
`githubConnectionTimeoutMs` (add it to the `id: plugin-manager` config in `cordis.patch.yml`), or
configure a proxy for git.

Packs that obtain the ESM namespace via `await import('undici')` are covered too: because Node
snapshots a CJS module's ESM namespace at creation, wrapping `module.exports` alone is not enough.
Install also calls `node:module`'s `registerHooks` to resolve later `'undici'` imports to a data:
URL shim (one per undici path, with a per-install nonce so HMR reloads do not reuse a cached
module); its fetch/request/stream/pipeline call the current install's wrapper. Cleanup deregisters it.

## Service

`ctx.get('pluginProxy')`: `resolve(pluginName)` → `{ proxy, url, noProxy, rule } | null`;
`snapshot()` → rules, hit counters, `stats: { dispatches, proxied, direct, unmatched }`;
`dispatcher` → the routing dispatcher.

## Self test

`node test/selftest.mjs` (local target + local fake HTTP proxy; no external network).

The settings page lives in `lib/client.js`: it registers a client plugin with
`window.__ModuleLoader__.load` (`inject: ['slots', 'configForms']`) and a `settings.section`
entry `dsh-plugin-proxy`; `package.json` declares `dsh.client.platform: web` and the `./client` export.

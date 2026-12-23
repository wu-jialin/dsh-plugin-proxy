/**
 * dsh-plugin-proxy — browser half.
 *
 * 在「设置」里注册一个「插件代理」页面：读取 Host 的 plugin-proxy 配置表单
 * （ctx.configForms.get('plugin-proxy')）。页面不要求用户写 JSON，只需要：
 *   1. 填「代理地址」（例如 127.0.0.1:7890）
 *   2. 填 / 选「需要走代理的插件」的名称
 * 「保存并应用」会通过 settings 的原子写入保存；Host 的 loader/volatile-update
 * 会让新配置立即生效。
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-proxy',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React

    const ENTRY_ID = 'plugin-proxy'
    const SECTION_ID = 'dsh-plugin-proxy'
    const DEFAULT_PROXY_NAME = 'local'

    // 「常用选择」：点一下就能把插件加入需要走代理的名单。
    const SUGGESTED_TARGETS = [
      { value: 'dshmarket', label: '插件市场（dshmarket）' },
      { value: '@deepseek-ai/dsh-web-fetch-http', label: '网页抓取（@deepseek-ai/dsh-web-fetch-http）' },
      { value: '@deepseek-ai/dsh-web-deepseek-api', label: 'DeepSeek 模型 API（@deepseek-ai/dsh-web-deepseek-api）' },
    ]

    const CSS = `
.dsh-pp-root{display:flex;flex-direction:column;gap:16px;max-width:860px;line-height:1.5;font-size:13px}
.dsh-pp-title{margin:0;font-size:22px;font-weight:600}
.dsh-pp-desc{margin:0;opacity:.72}
.dsh-pp-card{border:1px solid rgba(128,128,128,.32);border-radius:10px;padding:16px;display:flex;flex-direction:column;gap:10px}
.dsh-pp-card-title{margin:0;font-size:14px;font-weight:600}
.dsh-pp-hint{margin:0;font-size:12px;opacity:.72}
.dsh-pp-label{font-size:13px;font-weight:600;display:block}
.dsh-pp-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dsh-pp-input{box-sizing:border-box;width:100%;border:1px solid rgba(128,128,128,.4);border-radius:8px;background:rgba(128,128,128,.08);color:inherit;padding:8px 10px;font:inherit}
.dsh-pp-input:focus{outline:2px solid #2f6fed;outline-offset:1px}
.dsh-pp-input-narrow{width:auto;flex:1 1 260px}
.dsh-pp-btn{appearance:none;border:1px solid rgba(128,128,128,.45);background:transparent;color:inherit;border-radius:6px;padding:6px 14px;cursor:pointer;font:inherit}
.dsh-pp-btn:disabled{opacity:.45;cursor:default}
.dsh-pp-btn-primary{background:#2f6fed;border-color:#2f6fed;color:#fff}
.dsh-pp-tags{display:flex;flex-wrap:wrap;gap:6px;min-height:26px;align-items:center}
.dsh-pp-tag{display:inline-flex;align-items:center;gap:4px;border:1px solid rgba(128,128,128,.45);border-radius:999px;padding:2px 5px 2px 10px;font-size:12px}
.dsh-pp-tag-x{appearance:none;border:0;background:transparent;color:inherit;cursor:pointer;font-size:14px;line-height:1;padding:0 3px;opacity:.7}
.dsh-pp-tag-x:hover{opacity:1}
.dsh-pp-msg{font-size:12px;min-height:18px}
.dsh-pp-ok{color:#2e9d5b}
.dsh-pp-bad{color:#d04b4b}
.dsh-pp-summary{margin:0;font-size:13px}
.dsh-pp-list{margin:4px 0 0 18px;padding:0;font-size:12px;opacity:.8}
.dsh-pp-list li{margin:2px 0}
`

    /** 从一条 proxy 规格（名字 / URL / {url,noProxy}）取地址文本。 */
    function proxySpecText(spec, proxies) {
      let current = spec
      for (let i = 0; i < 4; i++) {
        if (typeof current === 'string') {
          const text = current.trim()
          if (!text) return ''
          if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) return text
          if (!Object.prototype.hasOwnProperty.call(proxies, text)) return ''
          current = proxies[text]
          continue
        }
        if (current && typeof current === 'object') {
          if (typeof current.url === 'string') return current.url
          if (typeof current.uri === 'string') return current.uri
          return ''
        }
        return ''
      }
      return ''
    }

    function addPattern(list, value) {
      const values = Array.isArray(value) ? value : [value]
      for (const item of values) {
        if (typeof item !== 'string') continue
        const text = item.trim()
        if (text && list.indexOf(text) === -1) list.push(text)
      }
    }

    /**
     * 把 Host 的 config 折算成这个简单页面需要的两个值：
     *   address — 代理地址
     *   targets — 需要走代理的插件包名（或通配符）
     */
    function readSimple(value) {
      const v = value && typeof value === 'object' ? value : {}
      const proxies = v.proxies && typeof v.proxies === 'object' && !Array.isArray(v.proxies) ? v.proxies : {}
      const rules = Array.isArray(v.rules) ? v.rules : []

      let address = ''
      for (let i = 0; i < rules.length && !address; i++) {
        if (rules[i] && typeof rules[i] === 'object') address = proxySpecText(rules[i].proxy, proxies)
      }
      if (!address && v.proxy !== undefined) address = proxySpecText(v.proxy, proxies)
      if (!address && v.defaultProxy !== undefined) address = proxySpecText(v.defaultProxy, proxies)
      if (!address) {
        for (const key of Object.keys(proxies)) {
          address = proxySpecText(proxies[key], proxies)
          if (address) break
        }
      }

      const targets = []
      for (const rule of rules) {
        if (!rule || typeof rule !== 'object') continue
        if (rule.plugin !== undefined) addPattern(targets, rule.plugin)
        if (rule.plugins !== undefined) addPattern(targets, rule.plugins)
      }
      if (v.plugins !== undefined) addPattern(targets, v.plugins)

      return { address: String(address || ''), targets: targets }
    }

    /** 把用户输入的地址补齐协议并校验，返回规范化 URL，失败返回 null。 */
    function canonicalAddress(raw) {
      let text = String(raw === undefined || raw === null ? '' : raw).trim()
      if (!text) return null
      if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) text = 'http://' + text
      try {
        const url = new URL(text)
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
        if (!url.hostname) return null
        return url.href
      } catch (error) {
        return null
      }
    }

    function sameJson(a, b) {
      try {
        return JSON.stringify(a) === JSON.stringify(b)
      } catch (error) {
        return false
      }
    }

    /**
     * 简化表单保存：一份代理 + 若干「插件 → 该代理」规则，其他请求直连。
     * 只对和当前快照不同的顶层字段发 set / unset 操作。
     */
    function buildSimpleOps(value, address, targets) {
      const before = value && typeof value === 'object' ? value : {}
      let name = DEFAULT_PROXY_NAME
      if (before.proxies && typeof before.proxies === 'object' && !Array.isArray(before.proxies)) {
        const keys = Object.keys(before.proxies)
        if (keys.length === 1) name = keys[0]
      }
      const next = {
        enabled: before.enabled === false ? false : true,
        proxies: {},
        rules: targets.map(function (target) {
          return { plugin: target, proxy: name }
        }),
      }
      next.proxies[name] = address

      const ops = []
      const keys = []
      for (const key of Object.keys(before)) if (keys.indexOf(key) === -1) keys.push(key)
      for (const key of Object.keys(next)) if (keys.indexOf(key) === -1) keys.push(key)
      for (const key of keys) {
        if (!Object.prototype.hasOwnProperty.call(next, key)) {
          ops.push({ op: 'unset', path: [key] })
        } else if (!sameJson(before[key], next[key])) {
          ops.push({ op: 'set', path: [key], value: next[key] })
        }
      }
      return ops
    }

    function useSnapshot(form) {
      const [snapshot, setSnapshot] = useState(function () {
        return form.getSnapshot()
      })
      useEffect(
        function () {
          return form.subscribe(function () {
            setSnapshot(form.getSnapshot())
          })
        },
        [form],
      )
      return snapshot
    }

    /**
     * The settings page component. Props:
     *   form — ConfigForm from ctx.configForms.get('plugin-proxy')
     */
    function PluginProxySection(props) {
      const form = props.form
      const snap = useSnapshot(form)

      const [address, setAddress] = useState('')
      const [targets, setTargets] = useState([])
      const [draft, setDraft] = useState('')
      const [dirty, setDirty] = useState(false)
      const [message, setMessage] = useState('')
      const [messageTone, setMessageTone] = useState('')
      const [busy, setBusy] = useState(false)

      const ready = snap.status === 'ready'
      const value = ready ? snap.value : undefined

      useEffect(
        function () {
          if (ready && !dirty) {
            const simple = readSimple(value)
            setAddress(simple.address)
            setTargets(simple.targets)
          }
        },
        [ready, value, snap.revision, dirty],
      )

      if (snap.status === 'loading') {
        return h('div', { className: 'dsh-pp-root' }, h('style', null, CSS), h('h2', { className: 'dsh-pp-title' }, '插件代理'), h('p', { className: 'dsh-pp-desc' }, '正在加载插件代理配置…'))
      }
      if (snap.status === 'unavailable') {
        return h(
          'div',
          { className: 'dsh-pp-root' },
          h('style', null, CSS),
          h('h2', { className: 'dsh-pp-title' }, '插件代理'),
          h('div', { className: 'dsh-pp-card' }, h('p', { className: 'dsh-pp-hint' }, '当前 Host 没有提供 plugin-proxy 配置。请确认 dsh-plugin-proxy bundle 已在插件列表中启用。')),
        )
      }

      const enabled = !(value && value.enabled === false)
      const readOnly = snap.writable === false || snap.writable === undefined
      const current = readSimple(value)

      function markChanged() {
        setDirty(true)
        setMessage('')
        setMessageTone('')
      }

      async function toggleEnabled(event) {
        const next = !!event.target.checked
        setBusy(true)
        setMessage('')
        try {
          const ok = await form.set('enabled', next)
          setMessage(ok ? (next ? '已启用插件代理。' : '已停用插件代理。') : '保存被拒绝：请检查配置是否有效。')
          setMessageTone(ok ? 'dsh-pp-ok' : 'dsh-pp-bad')
        } catch (error) {
          setMessage('保存失败：' + (error && error.message ? error.message : String(error)))
          setMessageTone('dsh-pp-bad')
        } finally {
          setBusy(false)
        }
      }

      function addTargets(raw) {
        const parts = String(raw || '').split(/[\s,，;；]+/).map(function (s) { return s.trim() }).filter(Boolean)
        if (parts.length === 0) return
        setTargets(function (previous) {
          const result = previous.slice()
          for (const part of parts) if (result.indexOf(part) === -1) result.push(part)
          return result
        })
        setDraft('')
        markChanged()
      }

      function removeTarget(target) {
        setTargets(function (previous) { return previous.filter(function (item) { return item !== target }) })
        markChanged()
      }

      function resetForm() {
        const simple = readSimple(value)
        setAddress(simple.address)
        setTargets(simple.targets)
        setDraft('')
        setDirty(false)
        setMessage('')
        setMessageTone('')
      }

      async function saveSimple() {
        const addressText = canonicalAddress(address)
        if (!addressText) {
          setMessage('请填写有效的代理地址，例如 127.0.0.1:7890 或 http://127.0.0.1:7890。')
          setMessageTone('dsh-pp-bad')
          return
        }
        if (targets.length === 0) {
          setMessage('请先添加需要走代理的插件（例如 dshmarket）。')
          setMessageTone('dsh-pp-bad')
          return
        }
        const ops = buildSimpleOps(value, addressText, targets)
        if (ops.length === 0) {
          setMessage('没有改动。')
          setMessageTone('')
          return
        }
        setBusy(true)
        setMessage('正在保存…')
        setMessageTone('')
        try {
          const ok = await form.mutate(ops)
          if (ok) {
            setDirty(false)
            setMessage('已保存，并已生效。')
            setMessageTone('dsh-pp-ok')
          } else {
            setMessage('保存被拒绝：配置无效或 Host 拒绝写入（已恢复 Host 状态）。')
            setMessageTone('dsh-pp-bad')
          }
        } catch (error) {
          setMessage('保存失败：' + (error && error.message ? error.message : String(error)))
          setMessageTone('dsh-pp-bad')
        } finally {
          setBusy(false)
        }
      }

      function quickAdd(name) {
        if (!name) return
        addTargets(name)
      }

      const targetChips = targets.length
        ? targets.map(function (target) {
            return h(
              'span',
              { className: 'dsh-pp-tag', key: target },
              target,
              h('button', { type: 'button', className: 'dsh-pp-tag-x', disabled: busy || readOnly, 'aria-label': '移除 ' + target, title: '移除', onClick: function () { removeTarget(target) } }, '×'),
            )
          })
        : h('span', { className: 'dsh-pp-hint' }, '还没有需要走代理的插件。')

      const summaryText = current.address
        ? '当前：代理 ' + current.address + '；走代理的插件：' + (current.targets.length ? current.targets.join('、') : '（无）') + '；其他请求直连。'
        : '当前：未配置代理，所有请求直连。'

      return h(
        'div',
        { className: 'dsh-pp-root' },
        h('style', null, CSS),
        h('div', null, h('h2', { className: 'dsh-pp-title' }, '插件代理'), h('p', { className: 'dsh-pp-desc' }, '只有下面列出的插件会走代理，其他插件正常直连。填好代理地址和插件名称后点击「保存并应用」即可，不需要编辑 JSON。')),

        h(
          'div',
          { className: 'dsh-pp-card' },
          h(
            'label',
            { className: 'dsh-pp-row', htmlFor: 'dsh-pp-enabled' },
            h('input', {
              id: 'dsh-pp-enabled',
              type: 'checkbox',
              checked: enabled,
              disabled: busy || readOnly,
              onChange: toggleEnabled,
            }),
            h('strong', null, '启用插件代理'),
          ),
          h('p', { className: 'dsh-pp-hint' }, '取消勾选后，所有插件的请求都直连；勾选后，只有下面列出的插件走代理。'),
        ),

        h(
          'div',
          { className: 'dsh-pp-card' },
          h('h3', { className: 'dsh-pp-card-title' }, '快速设置'),
          h(
            'label',
            { className: 'dsh-pp-label', htmlFor: 'dsh-pp-address' },
            '代理地址',
          ),
          h('input', {
            id: 'dsh-pp-address',
            className: 'dsh-pp-input',
            type: 'text',
            value: address,
            placeholder: '例如 127.0.0.1:7890 或 http://127.0.0.1:7890',
            spellCheck: false,
            disabled: busy || readOnly,
            onChange: function (event) { setAddress(event.target.value); markChanged() },
          }),
          h('p', { className: 'dsh-pp-hint' }, '支持 http:// 开头的 HTTP(S) 代理地址。不写 http:// 也可以，会自动补上。'),

          h('label', { className: 'dsh-pp-label' }, '需要走代理的插件 / 模型'),
          h('div', { className: 'dsh-pp-tags' }, targetChips),
          h(
            'div',
            { className: 'dsh-pp-row' },
            h('input', {
              id: 'dsh-pp-target',
              className: 'dsh-pp-input dsh-pp-input-narrow',
              type: 'text',
              value: draft,
              placeholder: '输入插件包名，例如 dshmarket；多个用逗号分隔',
              spellCheck: false,
              disabled: busy || readOnly,
              onChange: function (event) { setDraft(event.target.value) },
              onKeyDown: function (event) {
                if (event.key === 'Enter') { event.preventDefault(); addTargets(draft) }
              },
            }),
            h('button', { type: 'button', className: 'dsh-pp-btn', disabled: busy || readOnly || !draft.trim(), onClick: function () { addTargets(draft) } }, '添加'),
            h(
              'select',
              {
                className: 'dsh-pp-input dsh-pp-input-narrow',
                value: '',
                disabled: busy || readOnly,
                'aria-label': '从常用插件中选择',
                onChange: function (event) { quickAdd(event.target.value) },
              },
              h('option', { value: '' }, '从常用插件中选择…'),
              SUGGESTED_TARGETS.map(function (item) { return h('option', { value: item.value, key: item.value }, item.label) }),
            ),
          ),
          h('p', { className: 'dsh-pp-hint' }, '按插件包名匹配（支持 * 通配符，如 @scope/*）。模型请求由发起它的插件发出，填对应插件包名即可；只列在这里的插件会走代理，其他请求直连。'),

          h(
            'div',
            { className: 'dsh-pp-row' },
            h('button', { type: 'button', className: 'dsh-pp-btn dsh-pp-btn-primary', disabled: busy || readOnly || !dirty, onClick: saveSimple }, busy ? '正在保存…' : '保存并应用'),
            h('button', { type: 'button', className: 'dsh-pp-btn', disabled: busy || !dirty, onClick: resetForm }, '还原为当前配置'),
            readOnly ? h('span', { className: 'dsh-pp-hint' }, '当前设置为只读，无法修改。') : null,
          ),
          h('div', { className: 'dsh-pp-msg ' + (messageTone || ''), role: 'status' }, message),
        ),

        h(
          'div',
          { className: 'dsh-pp-card' },
          h('h3', { className: 'dsh-pp-card-title' }, '当前生效配置'),
          h('p', { className: 'dsh-pp-summary' }, summaryText),
          h('p', { className: 'dsh-pp-hint' }, '提示：插件与模型调用都按「发起请求的插件包名」来匹配。'),
        ),

        h(
          'details',
          { className: 'dsh-pp-card' },
          h('summary', null, '进阶说明'),
          h(
            'ul',
            { className: 'dsh-pp-list' },
            h('li', null, '这里只保留了最常用的配置：一个代理地址 + 需要走代理的插件名单。'),
            h('li', null, '若需要多个代理、noProxy 或 defaultProxy 等高级设置，可在 profile 的 cordis.patch.yml 中配置 config。'),
          ),
        ),
      )
    }

    function apply(ctx) {
      const form = ctx.configForms.get(ENTRY_ID)
      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register(
          {
            name: 'settings.section',
            id: SECTION_ID,
            order: 60,
            label: function () { return '插件代理' },
            inject: function () { return { form: form } },
          },
          PluginProxySection,
        )
      })
    }

    return { inject: ['slots', 'configForms'], apply: apply }
  },
})

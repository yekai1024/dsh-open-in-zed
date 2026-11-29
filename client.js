/**
 * Client half of open-in-zed.
 *
 * The "Open in" submenu, its Zed child, label and icon all come from the
 * shipped open-in-app client reading the Host routes this bundle extends — so
 * this module adds no menu rows.
 *
 * Configuration renders directly on the bundle's own detail page
 * (`plugins.bundle.config`, keyed by the package name), with no second click
 * into a row page. Choosing the Zed executable opens a dialog that walks the
 * filesystem through the Host's browse route — no path typing required — and
 * saves the chosen file immediately.
 */

window.__ModuleLoader__.load({
  id: 'open-in-zed',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'open-in-zed'
    const CONFIG_ROUTE = 'open-in-zed/config'
    const BROWSE_ROUTE = 'open-in-zed/browse'

    const dictionaries = {
      zh: {
        'config.section': 'Zed 程序位置',
        'config.current': '当前',
        'config.choose': '选择…',
        'config.saved': '已保存',
        'config.saveFailed': '保存失败，请重试',
        'config.hint': '若 Zed 装在其它位置，点「选择…」找到 zed.exe，选好后自动保存。',
        'dialog.title': '选择 zed.exe',
        'dialog.up': '上一级',
        'dialog.loading': '读取中…',
        'dialog.empty': '此目录没有子文件夹',
        'dialog.found': '在此目录找到 zed.exe',
        'dialog.use': '使用此文件',
        'dialog.cancel': '取消',
        'dialog.noZed': '当前目录未找到 zed.exe，请继续进入子文件夹查找。',
        'dialog.error': '无法读取该目录',
      },
      en: {
        'config.section': 'Zed executable',
        'config.current': 'Current',
        'config.choose': 'Choose…',
        'config.saved': 'Saved',
        'config.saveFailed': 'Could not save. Try again.',
        'config.hint': 'If Zed lives elsewhere, choose zed.exe below; it saves as soon as you pick it.',
        'dialog.title': 'Choose zed.exe',
        'dialog.up': 'Up',
        'dialog.loading': 'Loading…',
        'dialog.empty': 'No subfolders here',
        'dialog.found': 'zed.exe found in this folder',
        'dialog.use': 'Use this file',
        'dialog.cancel': 'Cancel',
        'dialog.noZed': 'No zed.exe here. Open a subfolder to keep looking.',
        'dialog.error': 'Could not read that folder',
      },
    }

    const styles = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '4px 0' },
      head: { fontSize: '13px', fontWeight: 500, color: 'var(--dsw-alias-text-primary)' },
      row: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
      path: {
        flex: '1 1 240px',
        minWidth: 0,
        padding: '6px 8px',
        fontSize: '12px',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        color: 'var(--dsw-alias-text-secondary)',
        background: 'var(--dsw-alias-bg-secondary)',
        border: '1px solid var(--dsw-alias-border-secondary)',
        borderRadius: '6px',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      primary: {
        flex: '0 0 auto',
        padding: '6px 12px',
        fontSize: '13px',
        fontFamily: 'inherit',
        cursor: 'pointer',
        color: 'var(--dsw-alias-text-on-accent)',
        background: 'var(--dsw-alias-bg-accent)',
        border: 'none',
        borderRadius: '6px',
      },
      ghost: {
        padding: '5px 10px',
        fontSize: '12px',
        fontFamily: 'inherit',
        cursor: 'pointer',
        color: 'var(--dsw-alias-text-primary)',
        background: 'transparent',
        border: '1px solid var(--dsw-alias-border-secondary)',
        borderRadius: '6px',
      },
      hint: { fontSize: '12px', color: 'var(--dsw-alias-text-tertiary)' },
      ok: { fontSize: '12px', color: 'var(--dsw-alias-text-success)' },
      err: { fontSize: '12px', color: 'var(--dsw-alias-text-danger)' },
      overlay: {
        position: 'fixed',
        inset: 0,
        zIndex: 2147483000,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'rgba(0,0,0,0.42)',
      },
      modal: {
        width: 'min(520px, calc(100vw - 48px))',
        maxHeight: 'min(560px, calc(100vh - 64px))',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        padding: '16px',
        borderRadius: '12px',
        background: 'var(--dsw-alias-bg-primary)',
        border: '1px solid var(--dsw-alias-border-secondary)',
        boxShadow: '0 18px 48px rgba(0,0,0,0.28)',
      },
      modalTitle: { fontSize: '15px', fontWeight: 600, color: 'var(--dsw-alias-text-primary)' },
      crumb: {
        fontSize: '12px',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        color: 'var(--dsw-alias-text-secondary)',
        wordBreak: 'break-all',
      },
      list: {
        flex: '1 1 auto',
        minHeight: '160px',
        maxHeight: '300px',
        overflowY: 'auto',
        display: 'flex',
        flexDirection: 'column',
        gap: '2px',
        padding: '4px',
        background: 'var(--dsw-alias-bg-secondary)',
        border: '1px solid var(--dsw-alias-border-secondary)',
        borderRadius: '8px',
      },
      item: {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        width: '100%',
        padding: '6px 8px',
        fontSize: '13px',
        fontFamily: 'inherit',
        textAlign: 'left',
        cursor: 'pointer',
        color: 'var(--dsw-alias-text-primary)',
        background: 'transparent',
        border: 'none',
        borderRadius: '6px',
      },
      footer: { display: 'flex', justifyContent: 'flex-end', gap: '8px', alignItems: 'center' },
      found: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        padding: '8px 10px',
        fontSize: '13px',
        borderRadius: '8px',
        color: 'var(--dsw-alias-text-primary)',
        background: 'var(--dsw-alias-bg-secondary)',
        border: '1px solid var(--dsw-alias-border-secondary)',
      },
    }

    async function browse(path) {
      const query = path === undefined ? '' : `?path=${encodeURIComponent(path)}`
      const response = await fetch(BROWSE_ROUTE + query, { headers: { accept: 'application/json' } })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      return response.json()
    }

    async function savePath(path) {
      const response = await fetch(CONFIG_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ executable: path }),
      })
      if (response.ok) return { ok: true }
      // Surface the Host's own diagnosis: a generic "save failed" hides the cause.
      let detail = ''
      try {
        const payload = await response.json()
        if (payload && typeof payload === 'object') {
          const code = typeof payload.code === 'string' ? payload.code : ''
          const reason = typeof payload.reason === 'string' ? payload.reason : ''
          detail = [code, reason].filter(Boolean).join(': ')
        }
      } catch {
        // Non-JSON refusal: the status alone is all there is.
      }
      return { ok: false, detail: detail === '' ? `HTTP ${String(response.status)}` : detail }
    }

    /** A small directory walker: enter folders, and take zed.exe when the folder holds one. */
    function PickerDialog({ t, onCancel, onPicked }) {
      const [dir, setDir] = React.useState(undefined)
      const [state, setState] = React.useState({ phase: 'loading' })
      const [hover, setHover] = React.useState(null)

      const load = React.useCallback(async path => {
        setState({ phase: 'loading' })
        try {
          const payload = await browse(path)
          setDir(payload.path)
          setState({ phase: 'ready', payload })
        } catch {
          setState({ phase: 'error' })
        }
      }, [])

      React.useEffect(() => { void load(undefined) }, [load])

      React.useEffect(() => {
        const onKey = event => { if (event.key === 'Escape') onCancel() }
        window.addEventListener('keydown', onKey, true)
        return () => { window.removeEventListener('keydown', onKey, true) }
      }, [onCancel])

      const payload = state.payload
      return h('div', {
        style: styles.overlay,
        role: 'presentation',
        onMouseDown: event => { if (event.target === event.currentTarget) onCancel() },
      }, h('div', {
        style: styles.modal,
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': t('dialog.title'),
        onMouseDown: event => { event.stopPropagation() },
      }, [
        h('div', { key: 'title', style: styles.modalTitle }, t('dialog.title')),
        h('div', { key: 'crumb', style: styles.crumb }, dir ?? '…'),
        h('div', { key: 'list', style: styles.list },
          state.phase === 'loading'
            ? [h('div', { key: 'loading', style: styles.hint }, t('dialog.loading'))]
            : state.phase === 'error'
              ? [h('div', { key: 'error', style: styles.err }, t('dialog.error'))]
              : [
                payload.parent === null
                  ? null
                  : h('button', {
                    key: 'up',
                    type: 'button',
                    style: styles.item,
                    onClick: () => { void load(payload.parent) },
                  }, ['↑ ', t('dialog.up')]),
                ...(payload.directories.length === 0
                  ? [h('div', { key: 'empty', style: styles.hint }, t('dialog.empty'))]
                  : payload.directories.map(entry => h('button', {
                    key: entry.name,
                    type: 'button',
                    style: styles.item,
                    onMouseEnter: () => { setHover(entry.name) },
                    onMouseLeave: () => { setHover(current => (current === entry.name ? null : current)) },
                    // The Host composes the child path, so the separator stays
                    // whatever this filesystem uses.
                    onClick: () => { void load(entry.path) },
                  }, ['📁 ', entry.name]))),
              ]),
        state.phase === 'ready' && payload.zedExe !== null
          ? h('div', { key: 'found', style: styles.found }, [
            h('span', { key: 'text' }, t('dialog.found')),
            h('button', {
              key: 'use',
              type: 'button',
              style: styles.primary,
              onClick: () => { onPicked(payload.zedExe) },
            }, t('dialog.use')),
          ])
          : h('div', { key: 'noZed', style: styles.hint }, t('dialog.noZed')),
        h('div', { key: 'footer', style: styles.footer }, [
          h('button', { key: 'cancel', type: 'button', style: styles.ghost, onClick: onCancel }, t('dialog.cancel')),
        ]),
      ]))
    }

    /** The configuration section shown inline on the bundle's detail page. */
    function ZedConfigSection({ t }) {
      const [path, setPath] = React.useState('')
      const [open, setOpen] = React.useState(false)
      const [status, setStatus] = React.useState({ kind: 'idle', text: '' })

      React.useEffect(() => {
        let live = true
        void (async () => {
          try {
            const response = await fetch(CONFIG_ROUTE, { headers: { accept: 'application/json' } })
            if (!response.ok) return
            const payload = await response.json()
            if (live && typeof payload?.executable === 'string') setPath(payload.executable)
          } catch {
            // Leave it blank; choosing still works.
          }
        })()
        return () => { live = false }
      }, [])

      const accept = async picked => {
        setOpen(false)
        const result = await savePath(picked)
        if (result.ok) { setPath(picked); setStatus({ kind: 'ok', text: t('config.saved') }) }
        else setStatus({ kind: 'err', text: `${t('config.saveFailed')} (${result.detail})` })
      }

      return h('div', { style: styles.wrap }, [
        h('div', { key: 'head', style: styles.head }, t('config.section')),
        h('div', { key: 'row', style: styles.row }, [
          h('span', { key: 'path', style: styles.path, title: path }, path === '' ? '—' : path),
          h('button', { key: 'choose', type: 'button', style: styles.primary, onClick: () => { setStatus({ kind: 'idle', text: '' }); setOpen(true) } }, t('config.choose')),
        ]),
        h('div', { key: 'hint', style: styles.hint }, t('config.hint')),
        status.kind === 'idle'
          ? null
          : h('div', { key: 'status', role: 'status', style: status.kind === 'ok' ? styles.ok : styles.err }, status.text),
        open
          ? h(PickerDialog, { key: 'dialog', t, onCancel: () => { setOpen(false) }, onPicked: accept })
          : null,
      ])
    }

    /** The slot entry: `page` renders the section; `summary` renders nothing. */
    function ZedConfigEntry({ view, t }) {
      if (view !== 'page') return null
      return h(ZedConfigSection, { t })
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, dictionaries), 'open-in-zed: dictionaries')
        // Bundle-level configuration renders inline on the bundle's detail page,
        // keyed by the package name — no extra click into a row page.
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'open-in-zed',
          locale: NS,
        }, ZedConfigEntry))
      },
    }
  },
})

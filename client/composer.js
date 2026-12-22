export function createComposer({ React, h, t, icon, call, useView, createMentions, hasFileMention }) {
  const { usePicker, serialize } = createMentions({ React, h, t, icon, call, useView, hasFileMention })

  function Menu({ control, label, disabled, trigger, children }) {
    const [open, show] = React.useState(false)
    const button = React.useRef(null)
    const menu = React.useRef(null)
    const id = React.useId()
    React.useLayoutEffect(() => {
      if (disabled) show(false)
      const list = menu.current
      if (list) (list.querySelector('[aria-checked=true]') || list.querySelector('button')).focus()
    }, [open, disabled])
    function navigate(event) {
      const key = event.key
      if (key === 'Escape' && open) {
        show(false)
        button.current.focus()
      } else if (key === 'ArrowUp' || key === 'ArrowDown' || (open && (key === 'Home' || key === 'End'))) {
        if (!open) show(true)
        else {
          const items = [...menu.current.querySelectorAll('button')]
          const next = items.indexOf(event.target) + (key === 'ArrowUp' ? -1 : 1)
          items[key === 'Home' ? 0 : key === 'End' ? items.length - 1 : (next + items.length) % items.length].focus()
        }
      } else return
      event.preventDefault()
      event.stopPropagation()
    }
    return h('div', { className: 'mb-compose-menu', onKeyDown: navigate,
      onBlur: e => { if (!e.currentTarget.contains(e.relatedTarget)) show(false) } },
      h('button', { type: 'button', ref: button, 'data-memory': control, title: label, 'aria-label': label,
        disabled, 'aria-haspopup': 'menu', 'aria-expanded': open, 'aria-controls': open ? id : undefined,
        onClick: () => show(!open) }, trigger),
      open && !disabled && h('div', { role: 'menu', id, ref: menu, 'aria-label': label,
        onClick: e => { if (e.target.closest('button')) show(false) } }, children))
  }

  // Only enumerate providers while the menu is open. A saved selection can
  // still be shown if its provider is offline or the catalog is loading.
  function Models({ model, choose }) {
    const { data, error } = useView('models')
    const current = !model?.isDefault && model
    const matches = item => current?.provider === item.provider && current.model === item.model
    const list = data || []
    const choices = current && !list.some(matches) ? [current, ...list] : list
    function option(item) {
      const selected = item ? matches(item) : !current
      return h('button', { key: item ? JSON.stringify([item.provider, item.model]) : 'default',
        type: 'button', role: 'menuitemradio', tabIndex: -1, 'aria-checked': selected,
        title: item ? item.provider + ' / ' + item.model : t('hostDefault'),
        onClick: () => choose(item, selected) },
        h('span', null, item ? item.name || item.model : t('hostDefault')),
        item && h('small', null, item.provider),
        selected && icon('done', 16))
    }
    return h(React.Fragment, null,
      h('div', { className: 'mb-model-heading' }, t('bondModel'), h('small', null, t('bondModelHint'))),
      option(), choices.map(option),
      !list.length && h('small', { role: 'status' }, t(error || data ? 'noModels' : 'loading')))
  }

  return function Composer({ name, field, draft, write, disabled, readOnly, grants, running, model, onModel, onSend, onStop, task, missing, removeTask }) {
    const picker = usePicker(field, draft, write, readOnly, grants)
    const empty = missing || (!draft.text.trim() && !draft.files.length)
    const label = t('write', { name })
    const modelName = model?.model || t('hostDefault')
    const modelLabel = [t('bondModel'), model?.isDefault && t('hostDefault'), model?.provider, model?.model]
      .filter(Boolean).join(' · ')

    // Older desktop shells don't implement field-sizing: content.
    React.useLayoutEffect(() => {
      const node = field.current
      if (!node || 'fieldSizing' in node.style) return
      node.style.height = 'auto'
      node.style.height = node.scrollHeight + 'px'
    }, [draft.text])

    function send(event) {
      event.preventDefault()
      if (disabled || empty) return
      picker.close()
      const { text, files } = serialize(draft)
      void onSend(text, files)
    }
    function chip(file) {
      const path = file.title + '/' + file.path
      const label = t('mentionRemove', { file: path })
      return h('button', { key: file.token, type: 'button', disabled, 'data-memory': 'chat-reference',
        title: label, 'aria-label': label, onClick: () => {
          write(draft.text, draft.files.filter(f => f !== file))
          field.current.focus()
        } }, icon('file', 14), h('span', null, path), icon('remove', 13))
    }

    return h('form', { className: 'mb-composer', onSubmit: send },
      picker.popup,
      (!!task || !!draft.files.length) && h('div', { className: 'mb-references' },
        task && h('button', { type: 'button', disabled, 'data-memory': 'task-reference',
          title: task, 'aria-label': t('center.remove', { title: task }), onClick: removeTask },
          icon('activity', 14), h('span', null, task), icon('remove', 13)),
        draft.files.map(chip)),
      h('textarea', { ref: field, value: draft.text, readOnly, rows: 1, ...picker.input,
        'aria-label': label, placeholder: running ? t('steer', { name }) : label,
        onKeyDown: event => {
          if (picker.keyDown(event)) return
          if (event.key === 'Enter' && !event.shiftKey) send(event)
        } }),
      h('div', { className: 'mb-compose-bar' },
        h(Menu, { control: 'chat-add', label: t('composerAdd'), disabled, trigger: icon('plus', 21) },
          h('button', { type: 'button', role: 'menuitem', tabIndex: -1, 'data-memory': 'chat-files',
            onClick: picker.toggle }, icon('file', 16), h('span', null, t('mentionFiles')), icon('at', 15))),
        h(Menu, { control: 'bondModel', label: modelLabel, disabled,
          trigger: h(React.Fragment, null, h('span', null, modelName), icon('down', 15)) },
          h(Models, { model, choose: (item, selected) => {
            field.current.focus()
            if (!selected) void onModel(item)
          } })),
        h('div', { className: 'mb-compose-actions' },
          h('span', { 'aria-hidden': true }, t('composerNewline')),
          running && h('button', { type: 'button', disabled, 'data-memory': 'chat-stop',
            title: t('stop'), 'aria-label': t('stop'), onClick: onStop }, icon('stopped', 17)),
          h('button', { type: 'submit', disabled: disabled || empty,
            title: t('send'), 'aria-label': t('send') }, icon('up', 20)))))
  }
}

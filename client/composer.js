export function createComposerMenus({ React, h, t, icon, useView }) {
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
  function Models({ model, choose, title, follow, inherited, bot }) {
    const { data, error } = useView('models')
    const current = !model?.isDefault && model
    const matches = item => current?.provider === item.provider && current.model === item.model
    const list = data || []
    const choices = current && !list.some(matches) ? [current, ...list] : list
    function option(item) {
      const selected = item ? matches(item) : !current
      return h('button', { key: item ? JSON.stringify([item.provider, item.model]) : 'default',
        type: 'button', role: 'menuitemradio', tabIndex: -1, 'aria-checked': selected,
        title: item ? item.provider + ' / ' + item.model : follow,
        onClick: () => choose(item, selected) },
        h('span', null, item ? item.name || item.model : follow),
        item ? h('small', null, item.provider) : inherited &&
          h('small', { className: 'mb-model-inherited', title: inherited.provider + ' / ' + inherited.model }, inherited.model),
        selected && icon('done', 16))
    }
    return h(React.Fragment, null,
      h('div', { className: 'mb-model-heading' }, title, !bot && h('small', null, t('cobotModelHint'))),
      option(), choices.map(option),
      !list.length && h('small', { role: 'status' }, t(error || data ? 'noModels' : 'loading')))
  }

  function AddMenu({ disabled, onFiles, onImage, group }) {
    const bot = !!onImage
    return h(Menu, { control: bot ? 'crew-add' : 'chat-add', label: t('composerAdd'), disabled, trigger: icon('plus', 21) },
      onImage && h('button', { type: 'button', role: 'menuitem', tabIndex: -1, 'data-memory': 'crew-addImage',
        onClick: onImage }, icon('image', 16), h('span', null, t('crew.addImage'))),
      h('button', { type: 'button', role: 'menuitem', tabIndex: -1, 'data-memory': bot ? 'crew-at' : 'chat-files',
        onClick: onFiles }, icon('file', 16), h('span', null, t(group ? 'crew.mentionAll' : 'mentionFiles')), icon('at', 15)))
  }

  function ModelMenu({ field, model, onModel, disabled, inherited, bot = false }) {
    const title = t(bot ? 'crew.model' : 'cobotModel')
    const follow = t('hostDefault')
    const effective = model || inherited
    const following = !model || model.isDefault
    const { provider, model: id, reasoningEffort } = effective || {}
    const { data } = useView(id ? 'modelEfforts' : null, { provider, model: id })
    const efforts = data?.efforts || []
    const name = value => efforts.find(item => item.id === value)?.name || value
    // An explicit effort can still be reset if its provider goes offline.
    const current = following ? undefined : reasoningEffort
    const fallback = name((following && reasoningEffort) || data?.defaultEffort)
    const effort = (efforts.length || current) && (name(current) || fallback || t('effortDefault'))
    const label = [title, following && follow, provider, id, effort && t('reasoningEffort'), effort].filter(Boolean).join(' · ')

    function choose(item, selected) {
      field.current?.focus()
      if (selected) return
      const { provider, model, reasoningEffort } = item || {}
      void onModel(item && { provider, model, ...(reasoningEffort && { reasoningEffort }) })
    }
    function option(item) {
      const value = item?.id
      const selected = current === value
      return h('button', { key: value || '', 'data-effort': value || '',
        type: 'button', role: 'menuitemradio', tabIndex: -1, 'aria-checked': selected,
        onClick: () => choose({ provider, model: id, ...(value && { reasoningEffort: value }) }, selected) },
        h('span', null, item?.name || t(following ? 'hostDefault' : 'effortDefault')),
        !item && fallback && h('small', null, fallback), selected && icon('done', 16))
    }
    return h(Menu, { control: bot ? 'crew-model' : 'cobotModel', label, disabled,
      trigger: h(React.Fragment, null, h('span', null, id || follow),
        !!effort && h('span', { className: 'mb-effort-value' }, effort), icon('down', 15)) },
      h('div', { role: 'group', 'aria-label': title, className: 'mb-model-list' },
        h(Models, { model, title, follow, inherited, bot, choose })),
      !!effort && h('div', { role: 'group', 'aria-label': t('reasoningEffort'), className: 'mb-effort-list' },
        h('div', { className: 'mb-model-heading' }, t('reasoningEffort')),
        option(), efforts.map(option),
        following && h('div', { className: 'mb-effort-hint' }, t('effortPinHint'))))
  }

  return { AddMenu, ModelMenu }
}

export function createComposer({ React, h, t, icon, call, useView, createMentions, hasFileMention, createComposerMenus }) {
  const { usePicker, serialize } = createMentions({ React, h, t, icon, call, useView, hasFileMention })
  const { AddMenu, ModelMenu } = createComposerMenus({ React, h, t, icon, useView })

  return function Composer({ name, field, draft, write, disabled, readOnly, grants, running, model, onModel, onSend, onStop, task, missing, removeTask }) {
    const picker = usePicker(field, draft, write, readOnly, grants)
    const empty = missing || (!draft.text.trim() && !draft.files.length)
    const label = t('write', { name })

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
        h(AddMenu, { disabled, onFiles: picker.toggle }),
        h('span', { className: 'mb-compose-hint', 'aria-hidden': true }, t('composerNewline')),
        h(ModelMenu, { field, model, onModel, disabled }),
        h('div', { className: 'mb-compose-actions' },
          running && h('button', { type: 'button', disabled, 'data-memory': 'chat-stop',
            title: t('stop'), 'aria-label': t('stop'), onClick: onStop }, icon('stopped', 17)),
          h('button', { type: 'submit', disabled: disabled || empty,
            title: t('send'), 'aria-label': t('send') }, icon('up', 20)))))
  }
}

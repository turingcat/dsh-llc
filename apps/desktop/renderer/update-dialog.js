/** Main-owned copy and responses; Escape is cancellation, never acceptance. */
const api = window.dshUpdateDialog
let view
let responding = false
function respond(index) {
  if (responding || view === undefined || view.busyButton !== undefined) return
  responding = true
  void api.respond(view.revision, index).catch(() => { responding = false })
}
document.getElementById('close').addEventListener('click', () => { respond(view.cancelId) })
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && view !== undefined) { event.preventDefault(); respond(view.cancelId) }
  if (event.key !== 'Tab') return
  const controls = [...document.querySelectorAll('button:not(:disabled), #release-notes:not([hidden]), details:not([hidden]) > summary, details[open]:not([hidden]) > pre')]
  if (controls.length === 0) { event.preventDefault(); return }
  const current = controls.indexOf(document.activeElement)
  const next = current < 0 ? (event.shiftKey ? controls.length - 1 : 0)
    : (current + (event.shiftKey ? -1 : 1) + controls.length) % controls.length
  event.preventDefault()
  controls[next].focus()
})
function renderReleaseNotes(notes) {
  const dialog = document.getElementById('dialog')
  const container = document.getElementById('release-notes')
  container.replaceChildren()
  const highlights = Array.isArray(notes?.highlights) ? notes.highlights : []
  const versions = Array.isArray(notes?.versions) ? notes.versions : []
  if (highlights.length === 0 && versions.length === 0) {
    container.hidden = true
    container.removeAttribute('aria-label')
    dialog.classList.remove('has-release-notes')
    return
  }
  if (highlights.length > 0) {
    const block = document.createElement('div')
    block.className = 'release-notes-highlights'
    const heading = document.createElement('h2')
    heading.className = 'release-notes-heading'
    heading.textContent = notes.highlightsHeading || ''
    block.append(heading)
    const list = document.createElement('ul')
    list.className = 'release-notes-highlight-list'
    for (const item of highlights) {
      const li = document.createElement('li')
      li.className = 'release-notes-highlight-item'
      if (item.version) {
        const badge = document.createElement('span')
        badge.className = 'release-notes-version-badge'
        badge.textContent = `v${item.version}`
        li.append(badge)
      }
      const text = document.createElement('span')
      text.className = 'release-notes-item-text'
      text.textContent = item.text || ''
      li.append(text)
      list.append(li)
    }
    block.append(list)
    container.append(block)
  }
  if (versions.length > 0) {
    const block = document.createElement('div')
    block.className = 'release-notes-versions'
    const heading = document.createElement('h2')
    heading.className = 'release-notes-heading'
    heading.textContent = notes.detailsHeading || ''
    block.append(heading)
    for (const ver of versions) {
      const section = document.createElement('div')
      section.className = 'release-notes-version'
      const head = document.createElement('div')
      head.className = 'release-notes-version-head'
      const tag = document.createElement('span')
      tag.className = 'release-notes-version-tag'
      tag.textContent = `v${ver.version || ''}`
      head.append(tag)
      if (ver.date) {
        const date = document.createElement('span')
        date.className = 'release-notes-version-date'
        date.textContent = ver.date
        head.append(date)
      }
      section.append(head)
      if (ver.summary) {
        const summary = document.createElement('p')
        summary.className = 'release-notes-summary'
        summary.textContent = ver.summary
        section.append(summary)
      }
      if (Array.isArray(ver.changes) && ver.changes.length > 0) {
        const list = document.createElement('ul')
        list.className = 'release-notes-change-list'
        for (const change of ver.changes) {
          const li = document.createElement('li')
          li.textContent = change
          list.append(li)
        }
        section.append(list)
      }
      block.append(section)
    }
    if (notes.omittedVersionCount > 0 && notes.omittedVersionsLabel) {
      const omitted = document.createElement('p')
      omitted.className = 'release-notes-omitted'
      omitted.textContent = notes.omittedVersionsLabel
      block.append(omitted)
    }
    container.append(block)
  }
  container.setAttribute('aria-label', highlights.length > 0 ? (notes.highlightsHeading || '') : (notes.detailsHeading || ''))
  container.hidden = false
  container.scrollTop = 0
  dialog.classList.add('has-release-notes')
}
function render(state) {
  if (state === null) {
    responding = true
    document.body.classList.remove('visible')
    return
  }
  if (view !== undefined && state.revision <= view.revision) return
  responding = false
  view = state
  document.documentElement.lang = state.locale
  document.title = state.title
  document.getElementById('title').textContent = state.message
  renderReleaseNotes(state.releaseNotes)
  document.getElementById('detail').textContent = state.detail
  document.getElementById('detail').hidden = state.detail === ''
  document.getElementById('close').disabled = state.busyButton !== undefined
  document.getElementById('close').setAttribute('aria-label', state.closeLabel)
  document.getElementById('technical-details').hidden = state.technicalDetails === ''
  document.getElementById('technical-details-label').textContent = state.technicalDetailsLabel
  document.getElementById('technical-details-content').textContent = state.technicalDetails
  document.getElementById('technical-details').open = false
  document.getElementById('actions').replaceChildren()
  for (const [index, label] of state.buttons.entries()) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    button.disabled = state.busyButton !== undefined
    if (state.busyButton === index) button.setAttribute('aria-busy', 'true')
    button.className = index === 0 ? 'primary' : 'secondary'
    button.addEventListener('click', () => { respond(index) })
    document.getElementById('actions').append(button)
  }
  document.querySelector('main').hidden = false
  document.getElementById('dialog').scrollTop = 0
  document.body.classList.add('visible')
  document.getElementById('dialog').focus()
}
let received = false
const unsubscribe = api.subscribe(state => { received = true; render(state) })
window.addEventListener('pagehide', unsubscribe, { once: true })
void api.status().then(state => { if (!received) render(state) })

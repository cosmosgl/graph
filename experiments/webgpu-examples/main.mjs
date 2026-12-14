// The story modules export plain functions. Their Storybook imports are type-only.
const sections = {
  'get-started': () => import('../../src/stories/get-started.stories'),
  points: () => import('../../src/stories/points.stories'),
  links: () => import('../../src/stories/links.stories'),
  forces: () => import('../../src/stories/forces.stories'),
  interaction: () => import('../../src/stories/interaction.stories'),
  'updating-data': () => import('../../src/stories/updating-data.stories'),
  showcase: () => import('../../src/stories/showcase.stories'),
  rendering: () => import('../../src/stories/rendering.stories'),
  performance: () => import('../../src/stories/performance.stories'),
  integrations: () => import('../../integrations/deck-layers/src/stories/integrations.stories'),
}

async function gallery () {
  const select = document.querySelector('select')
  const frame = document.querySelector('iframe')
  const link = document.querySelector('a')
  const [previous, next] = document.querySelectorAll('button')
  const groups = await Promise.all(Object.entries(sections).map(async ([id, load]) => [id, await load()]))
  for (const [id, group] of groups) {
    const options = document.createElement('optgroup')
    options.label = group.default.title.split('/').pop()
    for (const [key, example] of Object.entries(group)) {
      if (!example.render) continue
      const option = new Option(example.name ?? key, id + '/' + key)
      if (key === 'QuickStart') options.prepend(option)
      else options.append(option)
    }
    select.append(options)
  }

  // Each example owns a full viewport and its own styles, timers and canvas.
  function open () {
    select.value = location.hash.slice(1)
    if (select.selectedIndex < 0) select.value = 'get-started/QuickStart'
    const name = select.selectedOptions[0].text
    document.title = name + ' · WebGPU examples'
    document.querySelector('output').value = (select.selectedIndex + 1) + ' / ' + select.length
    frame.title = name
    link.href = '?example=' + select.value
    frame.contentWindow.location.replace(link.href)
  }
  select.onchange = () => { location.hash = select.value }
  previous.onclick = () => { location.hash = select.options[(select.selectedIndex + select.length - 1) % select.length].value }
  next.onclick = () => { location.hash = select.options[(select.selectedIndex + 1) % select.length].value }
  window.addEventListener('hashchange', open)
  open()
}

async function run (id) {
  document.body.textContent = 'Loading…'
  if (!navigator.gpu) throw new Error('WebGPU is unavailable. Use a WebGPU browser on localhost or HTTPS.')
  const [section, key] = id.split('/')
  const example = (await sections[section]())[key]
  document.title = example.name ?? key
  const args = {}
  const dispose = await example.beforeEach({ args })
  window.addEventListener('pagehide', dispose, { once: true })
  const loaded = {}
  for (const load of example.loaders ?? []) Object.assign(loaded, await load())
  document.body.replaceChildren(example.render(args, { loaded }))
  await args.graph?.ready
}

function failure (error) {
  const message = document.createElement('p')
  message.id = 'failure'
  message.role = 'alert'
  message.textContent = error.message ?? String(error)
  document.body.replaceChildren(message)
}

const id = new URLSearchParams(location.search).get('example')
;(id ? run(id) : gallery()).catch(failure)

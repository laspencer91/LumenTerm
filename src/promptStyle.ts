import type { IBuffer, Terminal } from '@xterm/xterm'

type Band = { row:number, height:number }

// Codex paints both submitted messages and its sticky context line with ›.
// Inspect only the visible grid. Alternate-screen redraws do not have stable
// scrollback markers, and no terminal text is rewritten or retained here.
export function promptBands(buffer: IBuffer, rows: number): Band[] {
  const bands: Band[] = []
  const cursor = buffer.baseY + buffer.cursorY - buffer.viewportY
  let band: Band | undefined
  let rule = false
  for (let row = 0; row < rows; row++) {
    const line = buffer.getLine(buffer.viewportY + row)
    if (!line) break
    const prefix = line.translateToString(true,0,8)
    if (/^ {0,2}› /.test(prefix)) {
      // Leave the input editor, including its placeholder, unshaded.
      band = rule ? undefined : {row,height:1}
      if (band) bands.push(band)
    } else if (band && (line.isWrapped || /^  +\S/.test(prefix))) {
      band.height++
    } else {
      band = undefined
    }
    rule = /^\s*─{3}/.test(prefix)
  }
  return bands.filter(b => cursor < b.row || cursor >= b.row + b.height)
}

export function promptHighlights(term: Terminal) {
  const screen = term.element?.querySelector('.xterm-screen')
  let subscription: {dispose:()=>void} | undefined
  let previous = ''
  const layer = document.createElement('div')
  layer.className = 'lumen-prompt-layer'
  layer.setAttribute('aria-hidden','true')

  function draw() {
    const bands = promptBands(term.buffer.active, term.rows)
    const key = term.rows + ':' + bands.map(b=>b.row + '/' + b.height).join(',')
    if (previous === key) return
    previous = key
    layer.replaceChildren(...bands.map(({row,height}) => {
      const stripe = document.createElement('div')
      stripe.className = 'lumen-prompt-band' + (row === 0 ? ' context' : '')
      stripe.style.top = (100 * row / term.rows) + '%'
      stripe.style.height = (100 * height / term.rows) + '%'
      return stripe
    }))
  }
  function dispose() {
    subscription?.dispose()
    subscription = undefined
    previous = ''
    layer.remove()
    layer.replaceChildren()
  }
  function enable(enabled:boolean) {
    if (!!subscription === enabled || !screen) return
    if (!enabled) { dispose(); return }
    screen.append(layer)
    subscription = term.onRender(draw)
    draw()
  }
  return {enable,dispose}
}

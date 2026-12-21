import { Terminal, type IBuffer, type IMarker } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebglAddon } from '@xterm/addon-webgl'
import { ImageAddon } from '@xterm/addon-image'
import { invoke, Channel } from '@tauri-apps/api/core'
import { kind, linksIn } from './links'
import { conversation, type Conversation, type Agent, type AgentEvent } from './conversation'
import { promptHighlights } from './promptStyle'

export const profiles = {
  powershell: 'PowerShell', cmd: 'Command Prompt', wsl: 'WSL', codex: 'Codex', claude: 'Claude Code'
}
export type Profile = keyof typeof profiles
export type Session = { id: string, profile: Profile, cwd: string, title: string, ended?: boolean, conversation?: Conversation }
export type Reply = { message: string, cwd: string, conversation?: Conversation }
export type Source = {target: string, cwd: string}
type Options = {
  session: Session, element: HTMLElement, font: number,
  patch: (change: Partial<Session>) => void,
  report: (message: string) => void,
  hint: (message: string) => void,
  open: (source: Source) => void,
  preview: (source: Source, stillLive?: () => boolean) => void,
  remember: (source: Source) => void,
  reply: (data: Reply) => void,
  shiftEnterNewline: () => boolean,
  resumeAgents: boolean, highlightPrompts: boolean,
  auto: () => boolean
}

// Win32 input mode sends key-down and key-up as VK, scan code, character,
// down flag, modifiers and repeat count. Native editors see Shift+Enter.
// Byte-oriented clients get LF (Ctrl+J), the newline shortcut in agent prompts.
const win32ShiftEnter = '\x1b[13;28;10;1;16;1_\x1b[13;28;10;0;16;1_'

function logicalLine(buffer: IBuffer, index: number, completed = false) {
  let start = index, end = index
  while (start > 0 && index - start < 12 && buffer.getLine(start)?.isWrapped) start--
  if (!completed) while (end - start < 12 && buffer.getLine(end + 1)?.isWrapped) end++
  let text = ''
  for (let i = start; i <= end; i++) text += buffer.getLine(i)?.translateToString(i === end) ?? ''
  return { start, end, text }
}

// Map UTF-16 offsets to terminal cells, including wide glyphs and combining marks.
function point(buffer: IBuffer, start: number, end: number, offset: number, last = false) {
  for (let y = start; y <= end; y++) {
    const row = buffer.getLine(y)
    if (!row) break
    for (let x = 0; x < row.length; x++) {
      const cell = row.getCell(x)!
      if (!cell.getWidth()) continue
      offset -= cell.getChars().length || 1
      if (offset < 0) return { x: x + (last ? cell.getWidth() : 1), y: y + 1 }
    }
  }
  return {x: 1, y: end + 1}
}

export function connect(options: Options) {
  const {session, element, patch, report, hint, preview, open} = options
  const {id, profile} = session
  const resume = options.resumeAgents && profile === 'powershell' ? conversation(session.conversation) : undefined
  const requestedDirectory = session.cwd
  const command = profile === 'codex' ? 'Start-LumenCodex' : profile === 'claude' ? 'Start-LumenClaude' : ''
  const shell = command ? 'powershell' : profile
  let agent: Agent | undefined = resume?.agent ?? (profile === 'codex' || profile === 'claude' ? profile : undefined)
  if (session.conversation && !resume) patch({conversation:undefined, title:profiles[profile]})
  let cwd = session.cwd
  let alive = true, ready = false, exited = false, pendingCommand = !!command
  let ackBytes = 0, ackTimer = 0, fitFrame = 0
  const history: { marker: IMarker, cwd: string }[] = []
  let initial = cwd
  function directoryAt(line: number) {
    if (term.buffer.active.type === 'alternate') return cwd
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i].marker.line <= line) return history[i].cwd
    }
    return initial
  }
  function activate(event: MouseEvent, target: string, directory: string) {
    const source = {target, cwd:directory}
    if (event.ctrlKey || event.metaKey) open(source)
    else if (kind(target)) preview(source)
    else hint('Ctrl + click to open  ·  ' + target)
  }
  function linkHint(target: string) {
    hint((kind(target) ? 'Click to preview  ·  ' : '') + 'Ctrl + click to open  ·  ' + target)
  }
  const term = new Terminal({
    allowProposedApi: true, scrollback: 12000, scrollOnUserInput: true,
    fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, monospace',
    fontSize: options.font, lineHeight: 1.17, cursorStyle: 'bar', cursorWidth: 2,
    cursorBlink: true, cursorInactiveStyle: 'outline', rightClickSelectsWord: true,
    minimumContrastRatio: 3,
    theme: {
      background: '#101216', foreground: '#d5dae4', cursor: '#8cebd1',
      selectionBackground: '#39546b', selectionInactiveBackground: '#2b3a49',
      scrollbarSliderBackground: '#536071a6', scrollbarSliderHoverBackground: '#77879ccc',
      scrollbarSliderActiveBackground: '#95a6be',
      black: '#252831', brightBlack: '#8591a1', red: '#ff808e', brightRed: '#ffa3ad',
      green: '#86dca9', brightGreen: '#a5f3c2', yellow: '#f4cd83', brightYellow: '#ffe0a3',
      blue: '#8db9ff', brightBlue: '#adccff', magenta: '#ccabff', brightMagenta: '#e0c4ff',
      cyan: '#77decd', brightCyan: '#91f5de', white: '#d6dbe6', brightWhite: '#fafaff'
    },
    linkHandler: {
      allowNonHttpProtocols: true,
      activate: (e, target, range) => activate(e, target, directoryAt(range.start.y - 1)),
      hover: (_, target) => linkHint(target),
      leave: () => hint('')
    }
  })
  const fit = new FitAddon()
  const search = new SearchAddon()
  term.loadAddon(fit)
  term.loadAddon(search)
  term.open(element)
  let win32Input = false
  for (const final of ['h','l']) {
    term.parser.registerCsiHandler({prefix:'?', final}, params => {
      if (params.includes(9001)) win32Input = final === 'h'
      return false // Let xterm process any other modes in this sequence.
    })
  }
  term.attachCustomKeyEventHandler(event => {
    if (event.type !== 'keydown' || event.key !== 'Enter' || !event.shiftKey ||
        event.ctrlKey || event.altKey || event.metaKey || event.isComposing ||
        event.keyCode === 229 || !options.shiftEnterNewline()) return true
    event.preventDefault()
    term.input(win32Input ? win32ShiftEnter : '\n', true)
    return false
  })
  try {
    const gpu = new WebglAddon()
    gpu.onContextLoss(() => gpu.dispose())
    term.loadAddon(gpu)
  } catch { /* xterm keeps its DOM renderer when WebGL is unavailable. */ }
  term.loadAddon(new ImageAddon({storageLimit: 32, pixelLimit: 8 * 1024 * 1024}))
  const highlights = promptHighlights(term)
  let highlightPrompts = options.highlightPrompts
  function setHighlightPrompts(enabled:boolean) {
    highlightPrompts = enabled
    highlights.enable(enabled && agent === 'codex')
  }
  setHighlightPrompts(highlightPrompts)
  term.registerLinkProvider({
    provideLinks(y, done) {
      const buffer = term.buffer.active
      const {start, end, text} = logicalLine(buffer, y - 1)
      const directory = directoryAt(start)
      done(linksIn(text).map(link => ({
        text: link.target,
        range: {start: point(buffer, start, end, link.from), end: point(buffer, start, end, link.to - 1, true)},
        activate: (e: MouseEvent) => activate(e, link.target, directory),
        hover: () => linkHint(link.target),
        leave: () => hint('')
      })))
    }
  })

  // Maintain input order even with several IPC requests in flight.
  let writing = false, input = ''
  async function flush() {
    if (!alive || !ready || writing || exited) return
    writing = true
    try {
      while (input && alive && !exited) {
        const data = input
        input = ''
        await invoke('write_session', {id, data})
      }
    } catch (e) { if (alive && !exited) report(String(e)) }
    finally { writing = false }
  }
  function send(data: string) { input += data; void flush() }
  // Native scrollback only changes the viewport. TUIs handling navigation
  // themselves can repaint history as new output, including OSC 8 links.
  // Keep those replays muted until the user submits the next command.
  let browsing = false, generation = 0
  const seen = new Set<string>()
  const pause = () => { browsing = true; generation++ }
  const events = new AbortController()
  const capture = {capture:true, passive:true, signal:events.signal}
  element.addEventListener('wheel', () => {
    if (term.buffer.active.type === 'alternate' || term.modes.mouseTrackingMode !== 'none') pause()
    else generation++
  }, capture)
  element.addEventListener('keydown', e => {
    if (!e.shiftKey && ['PageUp','PageDown','Home','End','ArrowUp','ArrowDown'].includes(e.key)) pause()
  }, capture)
  term.onScroll(() => {
    if (term.buffer.active.viewportY < term.buffer.active.baseY) generation++
  })
  term.onData(data => {
    if (data === '\r') {
      browsing = false
      generation++
      seen.clear()
    }
    send(data)
  })
  term.onBinary(send)
  function launch() {
    if (!pendingCommand) return
    pendingCommand = false
    send(command + '\r')
  }
  function directory(next: string) {
    next = next.replace(/^"|"$/g, '')
    if (!next || next.length > 4096 || /[\x00-\x1f]/.test(next)) return
    if (next !== cwd || !history.length) {
      cwd = next
      patch({cwd})
      if (term.buffer.active.type === 'normal') {
        const marker = term.registerMarker(0)
        if (marker) history.push({marker, cwd})
        while (history.length && (history[0].marker.isDisposed || history.length > 2048)) {
          const old = history.shift()!
          initial = old.cwd
          old.marker.dispose()
        }
      }
    }
    launch()
  }
  term.parser.registerOscHandler(9, data => {
    if (!data.startsWith('9;')) return false
    directory(data.slice(2))
    return true
  })
  term.parser.registerOscHandler(7, data => {
    try {
      const uri = new URL(data)
      if (uri.protocol === 'file:' && !uri.hostname) directory(decodeURIComponent(uri.pathname).replace(/^\/([A-Za-z]:)/, '$1'))
    } catch { /* Malformed escape sequence. */ }
    return true
  })
  function atLiveEdge() {
    const buffer = term.buffer.active
    return alive && !browsing && options.auto() && buffer.viewportY === buffer.baseY
  }
  function autoImage(target: string, directory: string) {
    if (kind(target) !== 'image' || !atLiveEdge() || seen.size >= 64) return
    const key = directory + '\0' + target
    if (seen.has(key)) return
    seen.add(key)
    const start = generation
    preview({target, cwd:directory}, () => start === generation && atLiveEdge())
  }
  term.parser.registerOscHandler(8, data => {
    const target = data.slice(data.indexOf(';') + 1)
    if (target && kind(target) === 'image') {
      // ConPTY rewrites OSC 8 identifiers but preserves URI fragments.
      if (target.endsWith('#lumen-inline')) options.remember({target:target.slice(0,-13),cwd})
      else autoImage(target,cwd)
    }
    return false // xterm also attaches the original hyperlink to its cells
  })
  term.onTitleChange(value => {
    const title = value.replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 140)
    if (/^[a-z]:\\.*\\(?:powershell|pwsh|cmd|wsl)\.exe$/i.test(title)) return
    if (title && !(pendingCommand && title.startsWith('PowerShell'))) {
      patch({title: /^claude$/i.test(title) ? 'Claude Code' : title})
    }
  })

  // Inspect only the logical line that just ended. Never search existing
  // scrollback for files when a cursor moves or the viewport changes.
  term.onLineFeed(() => {
    if (!atLiveEdge()) return
    const buffer = term.buffer.active
    const y = buffer.baseY + buffer.cursorY - 1
    if (y < 0) return
    const {start, text} = logicalLine(buffer, y, true)
    if (!/\.(?:png|jpe?g|webp|gif|bmp)\b/i.test(text)) return
    if (/^\s*(?:PS [^>]*>|[a-z]:\\[^>]*>|[❯›])\s*/i.test(text)) return
    const dir = directoryAt(start)
    for (const {target} of linksIn(text)) autoImage(target,dir)
  })
  function ack() {
    clearTimeout(ackTimer)
    ackTimer = 0
    if (!alive || !ackBytes) return
    const bytes = ackBytes
    ackBytes = 0
    void invoke('ack_session', {id, bytes}).catch(() => {})
  }
  const output = new Channel<ArrayBuffer>()
  output.onmessage = data => {
    if (!alive) return
    if (!data.byteLength) {
      exited = true
      patch({ended:true})
      return
    }
    const bytes = data.byteLength
    term.write(new Uint8Array(data), () => {
      if (!alive) return
      ackBytes += bytes
      if (ackBytes >= 65536) ack()
      else if (!ackTimer) ackTimer = window.setTimeout(ack, 20)
    })
  }
  function resize() {
    if (fitFrame) return
    fitFrame = requestAnimationFrame(() => {
      fitFrame = 0
      if (alive && element.clientWidth > 50 && element.clientHeight > 30) fit.fit()
    })
  }
  const observer = new ResizeObserver(resize)
  observer.observe(element)
  term.onResize(({cols,rows}) => {
    if (ready && !exited) void invoke('resize_session', {id,cols,rows}).catch(() => {})
  })
  if (element.clientWidth > 50) fit.fit()
  function setAgent(next: Agent | undefined, link?: Conversation) {
    agent = next
    patch({profile:next ?? 'powershell', conversation:link})
    setHighlightPrompts(highlightPrompts)
  }
  const replies = new Channel<Reply | AgentEvent | {target:string}>()
  replies.onmessage = event => {
    if (!alive || exited) return
    if ('target' in event) preview({target:event.target, cwd})
    else if ('phase' in event) {
      if (event.phase === 'start') setAgent(event.agent, conversation(event))
      else if (agent === event.agent) setAgent(undefined)
    } else {
      const link = conversation(event.conversation)
      // A delayed notification must not reopen an agent the user has exited.
      if (link && agent === link.agent) setAgent(link.agent,link)
      options.reply({message:event.message, cwd:event.cwd || cwd})
    }
  }
  const stopReplies = () => invoke('stop_replies', {id}).catch(() => {})
  const close = () => invoke('close_session', {id}).catch(() => {})
  const listener = invoke('listen_replies', {id,output:replies}).catch(e => {
    if (alive) report('Reply integration unavailable. ' + String(e))
  })
  // Subscribe before starting the shell so even an immediate resume hook is delivered.
  const start = listener.then(() => {
    if (!alive) return ''
    return invoke<string>('start_session', {id, launch:{shell,resume}, cwd:requestedDirectory || null,
      cols:term.cols, rows:term.rows, output})
  })
  void start.then(dir => {
    if (!alive) return dir ? close() : undefined
    if (resume && dir.replaceAll('\\','/') !== requestedDirectory.replaceAll('\\','/')) {
      setAgent(undefined)
      report('The saved folder was unavailable. Opened PowerShell without resuming the agent.')
    }
    initial = dir
    if (!history.length) { cwd = dir; patch({cwd}) }
    ready = true
    void flush()
    void invoke('resize_session', {id,cols:term.cols,rows:term.rows}).catch(() => {})
  }).catch(e => {
    if (!alive) return
    term.writeln('\r\n' + String(e))
    patch({ended:true})
  })
  return {
    term, search, resize, setHighlightPrompts,
    dispose() {
      alive = false
      highlights.dispose()
      observer.disconnect()
      clearTimeout(ackTimer)
      events.abort()
      cancelAnimationFrame(fitFrame)
      void listener.then(stopReplies)
      void close()
      term.dispose()
    }
  }
}

export type Connection = ReturnType<typeof connect>

import { batch, createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, untrack } from 'solid-js'
import { render } from 'solid-js/web'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import {
  ChevronDown, ChevronUp, Columns2, Rows2, Plus, Maximize, Minimize, Square, Minus, X,
  Search, Settings2, FolderOpen, SquareTerminal, PanelsTopLeft, Images, Check,
  PanelRight, Terminal as TerminalIcon, RotateCw, Copy, ArrowUpRight, Sparkles, AppWindow, Download
} from 'lucide-solid'
import '@xterm/xterm/css/xterm.css'
import './style.css'
import { arrange, changeRatio, leaves, partition, remove, split, type Axis, type Rect, type Divider } from './layout'
import { connect, profiles, type Connection, type Profile, type Source } from './terminal'
import { Preview, read } from './Preview'
import { createDeck, type Deck } from './previewDeck'
import { newSession, newTab, save, workspace as w, update } from './workspace'
import { leaf } from './links'
import { createUpdates } from './updates'

const desktop = getCurrentWindow()
const updates = createUpdates(invoke,localStorage)
const releases = () => open({target:'https://github.com/laspencer91/LumenTerm/releases/latest',cwd:''})
const activeIndex = () => w.tabs.findIndex(t => t.id === w.active)
const tab = () => w.tabs[activeIndex()]
const activeId = () => tab().active
const live = new Map<string, Connection>()
const active = () => live.get(activeId())
// Preview history belongs to a workspace, independent of the terminal that
// supplied an item. Keep live content out of the saved layout.
const decks = new Map<string, Deck>()
function deck(id = w.active) {
  let value = decks.get(id)
  if (!value) {
    value = createDeck(report, read)
    decks.set(id, value)
  }
  return value
}
function togglePreview() { deck().toggle(); focus() }
const [message, setMessage] = createSignal('')
const [hint, setHint] = createSignal('')
const [popup, setPopup] = createSignal<''|'profiles'|'settings'|'rename'|'confirm'|'upgrade'>('')
const [searching, setSearching] = createSignal(false)
const [maximized,setMaximized] = createSignal(false)
let messageTimer = 0
let action: () => void
function report(text:string) {
  setMessage(text)
  clearTimeout(messageTimer)
  messageTimer = window.setTimeout(() => setMessage(''), 4200)
}
function open(source:Source) {
  void invoke('open_target',{target:source.target,cwd:source.cwd}).catch(e => report(String(e)))
}
function focus() {
  requestAnimationFrame(() => {
    if (!searching() && !popup()) active()?.term.focus()
  })
}
function dismiss() {
  if (updates.busy() === 'installing') return
  setPopup('')
  setSearching(false)
  setHint('')
  focus()
}
function go(id:string) {
  update('active',id)
  dismiss()
}
function select(id:string) {
  if (id !== activeId()) {
    update('tabs',activeIndex(),'active',id)
    dismiss()
  }
}
function createTab(profile:Profile = 'powershell') {
  const s = newSession(profile,w.sessions[activeId()].cwd)
  const t = newTab(s)
  batch(() => {
    update('sessions', s.id, s)
    update('tabs', tabs => [...tabs,t])
    go(t.id)
  })
}
function divide(axis:Axis, agent?:'codex'|'claude') {
  const {profile,cwd} = w.sessions[activeId()]
  const s = newSession(agent ?? (profile === 'wsl' || profile === 'cmd' ? profile : 'powershell'),cwd)
  batch(() => {
    update('sessions',s.id,s)
    update('tabs',activeIndex(),{tree:split(tab().tree,activeId(),s.id,axis),zoom:false,active:s.id})
    dismiss()
  })
}
function zoom() {
  if (typeof tab().tree !== 'string') update('tabs',activeIndex(),'zoom',v=>!v)
  focus()
}
function closeTab(id:string) {
  const index = w.tabs.findIndex(t => t.id === id)
  const ids = leaves(w.tabs[index].tree)
  function commit() {
    batch(() => {
      if (w.tabs.length === 1) createTab()
      if (id === w.active) update('active',w.tabs[index > 0 ? index-1 : 1].id)
      update('tabs',tabs=>tabs.filter(t=>t.id !== id))
      for (const pane of ids) update('sessions',pane,undefined!)
      dismiss()
    })
    decks.get(id)?.dispose()
    decks.delete(id)
  }
  if (ids.length > 1) { action = commit; setPopup('confirm') }
  else commit()
}
function closePane(id = activeId(), restart = false) {
  const next = remove(tab().tree,id)
  if (!next && !restart) { closeTab(w.active); return }
  batch(() => {
    if (restart) {
      const s = newSession(w.sessions[id].profile,w.sessions[id].cwd)
      update('sessions', s.id, s)
      const replaced = remove(split(tab().tree,id,s.id,'x'),id)!
      update('tabs',activeIndex(),{tree:replaced,active:s.id})
    } else if (next) {
      update('tabs',activeIndex(),{tree:next,zoom:false,active:id===activeId()?leaves(next)[0]:activeId()})
    }
    update('sessions',id,undefined!)
    dismiss()
  })
}
function font(change:number) {
  update('font',v => change ? Math.max(10, Math.min(28, v+change)) : 15)
}
function copy() {
  const selection = active()?.term.getSelection()
  if (selection) void navigator.clipboard.writeText(selection).catch(()=>report('Copy failed'))
}
async function paste() {
  const term = active()?.term
  try { term?.paste(await navigator.clipboard.readText()) }
  catch { report('Clipboard access unavailable. Try Shift + Insert.') }
}
function shortcut(e:KeyboardEvent) {
  if (updates.busy() === 'installing') { e.preventDefault(); e.stopImmediatePropagation(); return }
  let handle: (()=>void) | undefined
  const key = e.key.toLowerCase()
  if (key === 'escape') {
    if (popup() || searching()) handle = dismiss
    else if (deck().large()) handle = () => { deck().setLarge(false); focus() }
    // Keep Escape available for interrupting a running CLI.
  } else if (popup() === 'rename' || popup() === 'confirm' || popup() === 'upgrade') return
  else if (e.ctrlKey && e.shiftKey) {
    handle = ({
      t:()=>createTab(), w:()=>closePane(), d:()=>divide('x'), e:()=>divide('y'),
      enter:zoom, c:copy, v:paste, f:()=>setSearching(true),
      p:()=>setPopup('profiles'), i:togglePreview,
      tab:()=>go(w.tabs[(activeIndex()+w.tabs.length-1)%w.tabs.length].id)
    } as Record<string,()=>void>)[key]
  } else if (e.ctrlKey && !e.altKey) {
    if (key === 'tab') handle = () => go(w.tabs[(activeIndex()+1)%w.tabs.length].id)
    if (key === '=' || key === '+') handle = () => font(1)
    if (key === '-') handle = () => font(-1)
    if (key === '0') handle = () => font(0)
    if (key === ',') handle = () => setPopup('settings')
    if (key === 'v' && !searching()) handle = paste
    if (key === 'c' && active()?.term.hasSelection()) handle = copy
    if (key === 'r') handle = () => active()?.term.input('\x12',true)
    if (key === 'w') handle = () => active()?.term.input('\x17',true)
    if (key === 't') handle = () => active()?.term.input('\x14',true)
  } else if (e.altKey && !e.ctrlKey && key.startsWith('arrow')) {
    const ids = leaves(tab().tree)
    const delta = key==='arrowleft'||key==='arrowup' ? -1 : 1
    handle = () => select(ids[(ids.indexOf(activeId())+delta+ids.length)%ids.length])
  } else if (key === 'f5') handle = () => {}
  if (handle) { e.preventDefault(); e.stopImmediatePropagation(); handle() }
}
function rect(r?:Rect) {
  return r ? {left:r.x+'px',top:r.y+'px',width:r.w+'px',height:r.h+'px'} : {display:'none'}
}

function Pane(props:{id:string,box?:Rect}) {
  const id = props.id
  const s = w.sessions[id]
  const d = untrack(() => deck(w.tabs.find(t=>leaves(t.tree).includes(id))!.id))
  let host!: HTMLDivElement
  let connection: Connection | undefined
  const selected = () => activeId() === id
  onMount(() => {
    connection = connect({
      session:s,element:host,font:w.font,patch:change=>update('sessions',id,change),
      report,hint:setHint,open,auto:()=>w.auto,shiftEnterNewline:()=>w.shiftEnterNewline,remember:d.remember,
      resumeAgents:w.resumeAgents,highlightPrompts:w.highlightPrompts,
      preview:d.preview, reply:reply=>d.reply(reply,w.auto,s.title)
    })
    live.set(id,connection)
    if (selected()) focus()
  })
  createEffect(() => {
    const size = w.font
    const highlight = w.highlightPrompts
    connection?.setHighlightPrompts(highlight)
    if (connection && connection.term.options.fontSize !== size) {
      connection.term.options.fontSize = size
      connection.resize()
    }
  })
  onCleanup(() => { live.delete(id); connection?.dispose() })
  return <section class="pane" data-id={id} style={rect(props.box)} classList={{active:selected()}}
      onPointerDown={() => select(id)}>
    <div class="pane-head" onDblClick={zoom} onMouseDown={e=>{if(e.target===e.currentTarget) focus()}}>
      <span class="pane-glyph"><TerminalIcon/></span>
      <span class="pane-title" title={s.title}>{s.title}</span>
      <button title="Split right (Ctrl+Shift+D)" onClick={()=>divide('x')}><Columns2/></button>
      <button title="Split down (Ctrl+Shift+E)" onClick={()=>divide('y')}><Rows2/></button>
      <Show when={typeof tab().tree !== 'string'}>
        <button title="Toggle maximize pane (Ctrl+Shift+Enter)" onClick={zoom}>{tab().zoom?<Minimize/>:<Maximize/>}</button>
      </Show>
      <button title="Close pane (Ctrl+Shift+W)" onClick={()=>closePane(id)}><X/></button>
    </div>
    <div class="terminal-host" ref={host} onContextMenu={e=>{
      e.preventDefault()
      if (connection?.term.hasSelection()) copy()
      else void paste()
    }}/>
    <Show when={s.ended}><div class="ended">Session ended<button onClick={()=>closePane(id,true)}><RotateCw/>Restart</button></div></Show>
  </section>
}

function Canvas() {
  let area!:HTMLDivElement
  const [bounds,setBounds] = createSignal({width:0,height:0})
  const layout = () => tab().preview
  const regions = createMemo(()=>partition(bounds().width, bounds().height, layout(), deck().visible(), deck().large()))
  const geometry = createMemo(()=>arrange(tab().zoom?activeId():tab().tree,regions().terminal.w,regions().terminal.h))
  const previewAxis = () => layout().side === 'right' ? 'x' : 'y'
  function toggleSide() {
    update('tabs',activeIndex(),'preview','side',side=>side === 'right' ? 'bottom' : 'right')
    focus()
  }
  function togglePin() {
    update('tabs',activeIndex(),'preview','pinned',pinned=>!pinned)
    focus()
  }
  // Start restored tabs on first visit. Keep every live PTY mounted after that.
  const ids = createMemo<string[]>((previous=[]) => {
    const visible = new Set(leaves(tab().tree))
    const mounted = new Set(previous)
    return Object.keys(w.sessions).filter(id=>mounted.has(id) || visible.has(id))
  })
  onMount(() => {
    const obs = new ResizeObserver(()=>setBounds({width:area.clientWidth,height:area.clientHeight}))
    obs.observe(area)
    const timer = window.setTimeout(focus,40)
    onCleanup(()=>{obs.disconnect(); clearTimeout(timer)})
  })
  function drag(e:PointerEvent, divider?:Divider) {
    if (e.button !== 0) return
    e.preventDefault()
    const axis = divider?.axis ?? previewAxis()
    const index = activeIndex()
    const id = w.active
    const box = area.getBoundingClientRect()
    const move = (event:PointerEvent) => {
      if (id !== w.active || w.tabs[index]?.id !== id) { stop(); return }
      const pos = axis === 'x' ? event.clientX - box.left : event.clientY - box.top
      if (divider) {
        const {parent,path} = divider
        const ratio = (pos - parent[axis] - 2) / Math.max(1,(axis === 'x' ? parent.w : parent.h)-5)
        update('tabs',index,'tree',tree=>changeRatio(tree,path,ratio))
      } else {
        const ratio = 1 - (pos - 2) / Math.max(1, (axis === 'x' ? box.width : box.height)-5)
        update('tabs',index,'preview',layout().side,Math.min(.8, Math.max(.15,ratio)))
      }
    }
    const stop = () => {
      window.removeEventListener('pointermove',move)
      window.removeEventListener('pointerup',stop)
      window.removeEventListener('pointercancel',stop)
      window.removeEventListener('blur',stop)
      document.body.style.cursor = ''
      focus()
    }
    document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize'
    window.addEventListener('pointermove',move)
    window.addEventListener('pointerup',stop)
    window.addEventListener('pointercancel',stop)
    window.addEventListener('blur',stop)
  }
  return <main ref={area}>
    <For each={ids()}>{id=><Pane id={id} box={geometry().panes[id]}/>}</For>
    <For each={geometry().dividers}>{d=>
      <div class={'divider '+d.axis} style={rect(d)} onPointerDown={e=>drag(e,d)}
        onDblClick={()=>update('tabs',activeIndex(),'tree',t=>changeRatio(t,d.path,0.5))}/>
    }</For>
    <Show when={deck().visible() && w.active} keyed>{id => <>
      <Show when={regions().handle}>
        <div class={'divider preview-divider '+previewAxis()} style={rect(regions().handle)}
          title="Drag to resize preview · Double-click to reset" onPointerDown={e=>drag(e)}
          onDblClick={()=>update('tabs',activeIndex(),'preview',layout().side,.4)}/>
      </Show>
      <aside class="preview-host" classList={{floating:!layout().pinned && !deck(id).large()}}
        style={rect(regions().preview)} aria-label="Workspace preview">
        <Preview deck={deck(id)} layout={layout()} togglePin={togglePin} toggleSide={toggleSide}
          open={open} report={report} focus={focus}/>
      </aside>
    </>}</Show>
    <Show when={searching()}><SearchBox/></Show>
  </main>
}

function SearchBox() {
  let input!: HTMLInputElement
  const [found,setFound] = createSignal(true)
  function find(back=false) {
    const q = input.value
    const search = active()?.search
    setFound(!q || !!(back ? search?.findPrevious(q) : search?.findNext(q)))
    if (!q) active()?.term.clearSelection()
  }
  onMount(()=>input.focus())
  return <div class="search popup">
    <Search/><input ref={input} placeholder="Find in terminal" classList={{missing:!found()}}
      onInput={()=>find()} onKeyDown={e=>{if(e.key==='Enter') find(e.shiftKey)}}/>
    <button title="Previous match" onClick={()=>find(true)}><ChevronUp/></button>
    <button title="Next match" onClick={()=>find()}><ChevronDown/></button>
    <button title="Close find" onClick={dismiss}><X/></button>
  </div>
}

function TabStrip() {
  const label = (id:string) => {
    const t = w.tabs.find(t=>t.id===id)
    if (!t) return ''
    const s = w.sessions[t.active]
    return t.name || (typeof t.tree==='string' ? s?.title : leaf(s?.cwd || '') || 'Workspace')
  }
  return <div class="titlebar" onDblClick={e=>{if(e.target===e.currentTarget) void desktop.toggleMaximize()}}
     onMouseDown={e=>{if(e.target===e.currentTarget && e.button===0 && e.detail===1) void desktop.startDragging()}}>
    <div class="logo" title="Lumen Terminal" onMouseDown={()=>void desktop.startDragging()}><TerminalIcon/></div>
    <div class="tabstrip" onWheel={e=>e.currentTarget.scrollLeft+=e.deltaY}>
      <For each={w.tabs.map(t=>t.id)}>{id=>{
        const t = () => w.tabs.find(t=>t.id===id)
        let ref!: HTMLDivElement
        createEffect(()=>{ if(w.active===id) requestAnimationFrame(()=>ref.scrollIntoView({inline:'nearest'})) })
        return <div class="tab" ref={ref} classList={{active:w.active===id}} role="tab" aria-selected={w.active===id}
          title={label(id)+' · Double-click to rename'} onClick={()=>go(id)} onDblClick={()=>setPopup('rename')}
          onAuxClick={e=>{if(e.button===1)closeTab(id)}}>
          {typeof t()?.tree === 'string' ? <SquareTerminal/> : <PanelsTopLeft/>}
          <span>{label(id)}</span>
          <button title="Close tab" onClick={e=>{e.stopPropagation();closeTab(id)}}><X/></button>
        </div>
      }}</For>
    </div>
    <button title="New tab (Ctrl+Shift+T)" onClick={()=>createTab()}><Plus/></button>
    <button class="profiles-button" title="Shell and agent profiles (Ctrl+Shift+P)" onClick={()=>setPopup('profiles')}><Sparkles/>Agents<ChevronDown/></button>
    <div class="spacer"/>
    <button title="Workspace preview (Ctrl+Shift+I)" classList={{lit:deck().visible()}}
      aria-pressed={deck().visible()} onClick={togglePreview}><Images/></button>
    <button title="Find (Ctrl+Shift+F)" onClick={()=>setSearching(v=>!v)}><Search/></button>
    <button title="Preferences (Ctrl+,)" onClick={()=>setPopup('settings')}><Settings2/></button>
    <div class="window-buttons">
      <button title="Minimize" onClick={()=>void desktop.minimize()}><Minus/></button>
      <button title="Maximize or restore" onClick={()=>void desktop.toggleMaximize()}>{maximized()?<Copy/>:<Square/>}</button>
      <button title="Close window" onClick={()=>void desktop.close()}><X/></button>
    </div>
  </div>
}

const keys = [['New tab','Ctrl Shift T'],['Split right / down','Ctrl Shift D / E'],['Focus pane','Alt ← / →'],['Maximize pane','Ctrl Shift Enter'],['Find','Ctrl Shift F'],['Toggle preview','Ctrl Shift I'],['Open in default app','Ctrl Click']]
function Popups() {
  let input!: HTMLInputElement
  const kind = untrack(popup)
  onMount(()=>{
    if (kind==='rename') {input.focus(); input.select()}
    if (kind==='upgrade') document.querySelector<HTMLButtonElement>('.upgrade .later')?.focus()
  })
  const profileLeft = () => document.querySelector('.profiles-button')?.getBoundingClientRect().left || 48
  return <div class="shade" onMouseDown={e=>{if(e.target===e.currentTarget)dismiss()}}>
    <div class={'popup menu '+kind} style={{left:kind==='profiles'?profileLeft()+'px':undefined}}>
      <Show when={kind==='profiles'}>
        <h3>Agents with rich replies</h3>
        <For each={['codex','claude'] as const}>{agent=>
          <div class="agent-choice">
            <button title="Launch in a new tab" onClick={()=>createTab(agent)}><Sparkles/>{profiles[agent]}</button>
            <button title="Launch in a split to the right" onClick={()=>divide('x',agent)}><Columns2/></button>
            <button title="Launch in a split below" onClick={()=>divide('y',agent)}><Rows2/></button>
          </div>
        }</For>
        <h3>New terminal</h3>
        <For each={(['powershell','cmd','wsl'] as Profile[])}>{p=><button onClick={()=>createTab(p)}><SquareTerminal/>{profiles[p]}</button>}</For>
        <h3>Layout</h3>
        <button onClick={()=>{divide('x');divide('y')}}><PanelRight/>Three panes</button>
      </Show>
      <Show when={kind==='settings'}>
        <h3>Preferences</h3>
        <div class="row">Terminal size <span/><button onClick={()=>font(-1)}><Minus/></button>{w.font}px<button onClick={()=>font(1)}><Plus/></button></div>
        <button onClick={()=>update('auto',v=>!v)}>Auto-preview images and replies <span/>{w.auto?<Check/>:'Off'}</button>
        <button role="switch" data-pref="newline" aria-checked={w.shiftEnterNewline} onClick={()=>update('shiftEnterNewline',v=>!v)}>
          Shift+Enter inserts a newline <span/>{w.shiftEnterNewline?<Check/>:'Off'}
        </button>
        <button role="switch" data-pref="resume" aria-checked={w.resumeAgents}
          title="Reopen saved conversations when you visit a restored tab"
          onClick={()=>update('resumeAgents',v=>!v)}>
          Resume agent conversations <span/>{w.resumeAgents?<Check/>:'Off'}
        </button>
        <button role="switch" data-pref="prompts" aria-checked={w.highlightPrompts}
          onClick={()=>update('highlightPrompts',v=>!v)}>
          Highlight Codex prompts <span/>{w.highlightPrompts?<Check/>:'Off'}
        </button>
        <h3>Updates · {updates.build()?.version} {updates.build()?.installed ? '' : 'portable'}</h3>
        <button role="switch" data-pref="daily" aria-checked={updates.automatic()} onClick={updates.toggle}>
          Check daily <span/>{updates.automatic()?<Check/>:'Off'}
        </button>
        <button data-pref="check" disabled={!!updates.busy()} onClick={()=>void updates.check()}>
          <RotateCw/>{updates.busy()==='checking'?'Checking…':'Check for updates'}
        </button>
        <Show when={updates.latest()}>
          <button class="offer" disabled={!!updates.busy()} onClick={()=>setPopup('upgrade')}>
            <Download/>Update available · {updates.latest()}
          </button>
        </Show>
        <Show when={updates.message()}><div class="update-note" role="status">{updates.message()}</div></Show>
        <h3>Shortcuts</h3>
        <For each={keys}>{([name,key])=><div class="row">{name}<span/><kbd>{key}</kbd></div>}</For>
      </Show>
      <Show when={kind==='upgrade'}>
        <h3>Lumen Terminal {updates.latest()}</h3>
        <Show when={updates.build()?.installed} fallback={
          <p>Download the new portable EXE from GitHub. Replace your copy after you’ve finished working and closed Lumen.</p>
        }>
          <p>Restarting ends all running shells and jobs. Lumen will restore your tabs, splits and folders.</p>
          <p>Finish any work in progress before you update.</p>
        </Show>
        <Show when={updates.busy()==='installing'}>
          <p role="status">Downloading and verifying the installer…</p>
        </Show>
        <Show when={updates.message()}><p role="alert">{updates.message()}</p></Show>
        <div class="row">
          <button class="later" disabled={!!updates.busy()} onClick={dismiss}>Later</button>
          <Show when={updates.build()?.installed} fallback={
            <button class="primary" onClick={releases}>View release <ArrowUpRight/></button>
          }>
            <button class="primary" disabled={!!updates.busy()} onClick={()=>void updates.install(()=>save(w))}>
              Update and restart
            </button>
          </Show>
        </div>
      </Show>
      <Show when={kind==='rename'}>
        <h3>Rename workspace</h3>
        <form onSubmit={e=>{e.preventDefault();update('tabs',activeIndex(),'name',input.value.trim());dismiss()}}>
          <input ref={input} value={tab().name} maxLength={64} placeholder="Automatic title"/>
          <button type="submit"><Check/></button>
        </form>
      </Show>
      <Show when={kind==='confirm'}>
        <h3>End all sessions in this tab?</h3>
        <div class="row"><button onClick={dismiss}>Cancel</button><span/><button class="danger" onClick={()=>action()}>Close tab</button></div>
      </Show>
    </div>
  </div>
}
function App() {
  const session = () => w.sessions[activeId()]
  let saveTimer = 0
  createEffect(()=>{
    // Splitter drags can update the layout on every frame.
    void JSON.stringify(w.tabs)
    clearTimeout(saveTimer)
    saveTimer = window.setTimeout(()=>save(w),350)
  })
  createEffect(()=>{
    // Persist an agent's ID or explicit exit immediately, even if the window
    // closes next. Avoid subscribing to grid updates or title spinners.
    void w.active; void w.auto; void w.font; void w.shiftEnterNewline; void w.resumeAgents; void w.highlightPrompts
    for (const s of Object.values(w.sessions)) {
      void s.cwd; void s.profile; void s.ended; void s.conversation?.id; void s.conversation?.agent
    }
    clearTimeout(saveTimer)
    untrack(()=>save(w))
  })
  onMount(()=>{
    void updates.start().catch(()=>report('Update checks unavailable.'))
    onCleanup(updates.stop)
    window.addEventListener('keydown',shortcut,true)
    window.addEventListener('contextmenu',e=>e.preventDefault())
    window.addEventListener('beforeunload',()=>save(w))
    const resized = () => void desktop.isMaximized().then(setMaximized)
    window.addEventListener('resize',resized)
    resized()
  })
  return <>
    <TabStrip/>
    <Canvas/>
    <footer>
      <button class="cwd" title="Open current directory in Explorer" onClick={()=>open({target:session().cwd,cwd:session().cwd})}>
        <FolderOpen/><span>{session().cwd || profiles[session().profile]}</span><ArrowUpRight/>
      </button>
      <div class="status">{message() || hint()}</div>
      <Show when={updates.latest()}>
        <button class="offer" disabled={!!updates.busy()} title={'Lumen Terminal '+updates.latest()}
          onClick={()=>setPopup('upgrade')}><Download/>Update available</button>
      </Show>
      <button title="New shell or agent" onClick={()=>setPopup('profiles')}><AppWindow/>{profiles[session().profile]}<ChevronUp/></button>
      <button class="auto" title="Automatically preview new images and agent replies" classList={{on:w.auto}} onClick={()=>update('auto',v=>!v)}><Images/>{w.auto?'Auto preview':'Auto off'}</button>
    </footer>
    <Show when={popup()} keyed>{_kind=><Popups/>}</Show>
  </>
}
render(()=><App/>,document.getElementById('root')!)

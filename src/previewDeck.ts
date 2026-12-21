import { batch, createSignal } from 'solid-js'
import { kind } from './links.ts'
import type { Source, Reply } from './terminal'

type PreviewSource = Source & { reply?: string, label?: string }
type Entry = PreviewSource & { scroll: {top: number}, detected: boolean }
export type Item = Entry & { bytes?: ArrayBuffer }
type ReadFile = (source: Source) => Promise<ArrayBuffer>
const limit = 12

function sameFile(a: PreviewSource, b: PreviewSource) {
  return !a.reply && !b.reply && a.cwd === b.cwd && a.target === b.target
}

export function createDeck(report: (message:string) => void, read: ReadFile) {
  const [items, setItems] = createSignal<Entry[]>([])
  const [selected, setSelected] = createSignal<Entry>()
  const [current, setCurrent] = createSignal<Item>()
  const [visible, setVisible] = createSignal(false)
  const [large, setLarge] = createSignal(false)
  const [unread, setUnread] = createSignal<Entry[]>([])
  const index = () => items().findIndex(item => item === selected())
  let alive = true, pendingImages = 0, generation = 0
  // Only a deliberate selection or dismissal can supersede a user request.
  let loading: { entry?: Entry } | undefined

  function display(entry: Entry, bytes?: ArrayBuffer) {
    batch(() => {
      setSelected(entry)
      setCurrent({...entry, bytes})
      setUnread(list => list.filter(item => item !== entry))
      setVisible(true)
    })
  }

  // Auto preview can fill an empty reader. Once something is on screen,
  // incoming output only updates history, leaving the document DOM untouched.
  function add(source: PreviewSource, mode: 'manual' | 'auto' | 'history', bytes?: ArrayBuffer) {
    const show = mode === 'manual' || (mode === 'auto' && !current() && !loading)
    const duplicate = (item: Entry) => sameFile(item, source)
    if (!show && items().some(item => duplicate(item) &&
      (item === selected() || item === loading?.entry || unread().includes(item)))) return

    const entry = {...source, scroll:{top:0}, detected:mode === 'auto' && !source.reply}
    const list = [...items().filter(item => !duplicate(item)), entry]
    if (list.length > limit) {
      // The reader and a pending history navigation keep their slots even
      // when a busy agent has filled the entire history.
      const oldest = list.findIndex(item => show || (item !== selected() && item !== loading?.entry))
      list.splice(oldest, 1)
    }
    batch(() => {
      setItems(list)
      const waiting = unread().filter(item => list.includes(item))
      if (!show && mode === 'auto') waiting.push(entry)
      setUnread(waiting)
      if (show) display(entry, bytes)
      else if (!current()) setSelected(entry)
    })
  }

  async function open(source: PreviewSource | Entry) {
    const entry = 'scroll' in source ? source : undefined
    const request = {entry}
    loading = request
    try {
      const bytes = source.reply ? undefined : await read(source)
      if (loading !== request) return
      if (entry) display(entry, bytes)
      else add(source, 'manual', bytes)
    } catch (e) {
      if (loading === request) report(String(e))
    } finally {
      if (loading === request) loading = undefined
    }
  }
  async function preview(source: Source, stillLive?: () => boolean) {
    if (!stillLive) return open(source)
    if (kind(source.target) !== 'image' || pendingImages >= 4 || !stillLive()) return
    // ConPTY can replay an old path after a resize, even across an Enter
    // event. Deduplicate passive detections for the lifetime of the entry.
    // Clicks, explicit requests and structured replies bypass this check.
    if (items().some(item => item.detected && sameFile(item, source))) return
    const started = generation
    pendingImages++
    try {
      const bytes = await read(source)
      if (alive && generation === started && stillLive()) add(source, 'auto', bytes)
    } catch { /* A path in terminal output may not be an actual image. */ }
    finally { pendingImages-- }
  }
  function reply({message,cwd}: Reply, show: boolean, label: string) {
    add({target:'Agent reply', cwd, reply:message, label}, show ? 'auto' : 'history')
  }
  async function select(offset = 0) {
    const list = items()
    if (!list.length) { setVisible(true); return }
    const item = list[(index() + offset + list.length) % list.length]
    return open(item)
  }
  function hide() {
    generation++
    loading = undefined
    batch(() => { setVisible(false); setCurrent(undefined); setLarge(false) })
  }
  function dispose() { alive = false; hide(); setItems([]); setSelected(undefined); setUnread([]) }
  function remember(source: Source) { add(source, 'history') }
  function toggle() { if (visible()) hide(); else void select() }
  function nextUnread() {
    const item = unread()[0]
    if (item) return open(item)
  }
  return {items,index,current,visible,large,setLarge,preview,reply,select,hide,remember,toggle,dispose,unread,nextUnread}
}
export type Deck = ReturnType<typeof createDeck>

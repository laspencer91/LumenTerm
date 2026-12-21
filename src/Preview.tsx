import { onCleanup, onMount, Show } from 'solid-js'
import { invoke } from '@tauri-apps/api/core'
import { ChevronLeft, ChevronRight, Expand, Shrink, ExternalLink, FileText, Image, Images, X, RefreshCw, PanelBottom, PanelRight, Pin, PinOff } from 'lucide-solid'
import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { documentTarget, kind, leaf, linksIn, markdownPaths } from './links'
import type { Source } from './terminal'
import type { Deck, Item } from './previewDeck'
import type { PreviewLayout } from './layout'

type Action = (source: Source) => void
export const read = ({target,cwd}: Source) => invoke<ArrayBuffer>('preview_file',{target,cwd})
function imageUrl(bytes: ArrayBuffer, target: string) {
  const ext = target.split(/[?#]/)[0].split('.').pop()?.toLowerCase()
  return URL.createObjectURL(new Blob([bytes], {type:'image/' + (ext === 'jpg' ? 'jpeg' : ext)}))
}

function Content(props: {item: Item, open: Action, deck: Deck, report: (s:string)=>void}) {
  const item = props.item
  const {target,cwd,bytes,reply} = item
  const urls: string[] = []
  let disposed = false
  onCleanup(() => { disposed = true; urls.forEach(url => URL.revokeObjectURL(url)) })
  if (kind(target) === 'image' && bytes) {
    const url = imageUrl(bytes, target)
    urls.push(url)
    return <div class="raster"><img class="preview-image" src={url} alt={leaf(target)}
      onError={() => props.report('Unable to decode this image')}
      onClick={e => e.ctrlKey ? props.open(item) : props.deck.setLarge(v => !v)} /></div>
  }
  let ref!: HTMLDivElement
  onMount(() => {
    const source = reply || new TextDecoder().decode(bytes)
    let html: string
    try {
      html = kind(target) === 'html' ? source : marked.parse(markdownPaths(source), {async:false, gfm:true})
    } catch { ref.textContent = source; return }
    // Inert allowlist with no layout CSS, scripts, embedded browsing contexts or forms.
    // Strip every resource/navigation attribute before inserting into the live DOM.
    const fragment = DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT: true, ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
      ALLOWED_TAGS: 'h1 h2 h3 h4 h5 h6 p br hr pre code kbd blockquote table thead tbody tr th td strong i b em del s ul ol li a img details summary div span section article figure figcaption'.split(' '),
      ALLOWED_ATTR: ['href','src','alt','colspan','rowspan','start'],
      ALLOWED_URI_REGEXP: /^(?:(?:https?|file):|[a-z]:(?:[\\/]|%5c|%2f)|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i
    })
    if (!fragment) { ref.textContent = source; return }
    // Treat backticked paths and ordinary prose like links without altering
    // fenced source listings or the text inside existing Markdown links.
    if (reply) {
      const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT)
      const nodes: Text[] = []
      while (walker.nextNode() && nodes.length < 600) {
        const n = walker.currentNode as Text
        if (!n.parentElement?.closest('a,pre') && n.length <= 4096) nodes.push(n)
      }
      for (const n of nodes) {
        const text = n.data
        const links = linksIn(text)
        if (!links.length) continue
        const parts = document.createDocumentFragment()
        let start = 0
        for (const link of links) {
          const a = document.createElement('a')
          a.textContent = text.slice(link.from, link.to)
          a.setAttribute('href',link.target)
          parts.append(text.slice(start, link.from), a)
          start = link.to
        }
        parts.append(text.slice(start))
        n.replaceWith(parts)
      }
    }
    const embedded = new Set<string>()
    const attach = (node: HTMLImageElement, path: string) => {
      if (kind(path) !== 'image' || embedded.size >= 6 || embedded.has(path)) return
      embedded.add(path)
      const file = { target:path, cwd }
      node.title = 'Click to enlarge · Ctrl + click to open'
      node.onclick = e => { e.preventDefault(); e.stopPropagation(); e.ctrlKey ? props.open(file) : props.deck.preview(file) }
      void read(file).then(data => {
        if (disposed) return
        const url = imageUrl(data, path)
        urls.push(url)
        node.src = url
        node.className = 'preview-image'
      }).catch(() => { node.alt ||= 'Image unavailable' })
    }
    for (const node of fragment.querySelectorAll('img')) {
      const src = node.getAttribute('src')
      node.removeAttribute('src')
      if (src) attach(node, documentTarget(src, reply ? '' : target))
    }
    for (const node of fragment.querySelectorAll('a')) {
      const href = node.getAttribute('href')
      node.removeAttribute('href')
      if (!href) continue
      const path = documentTarget(href.replace(/%5c/ig, '\\'), reply ? '' : target)
      node.setAttribute('role','link')
      node.tabIndex = 0
      node.title = (kind(path) ? 'Click to preview · ' : '') + 'Ctrl + click to open · ' + path
      const file = {target:path,cwd}
      node.onclick = e => {
        e.preventDefault()
        if (e.ctrlKey || e.metaKey) props.open(file)
        else if (kind(path)) props.deck.preview(file)
        else props.report('Ctrl + click to open in the default app')
      }
      node.onkeydown = e => { if (e.ctrlKey && e.key === 'Enter') props.open(file) }
      if (reply && kind(path) === 'image' && !embedded.has(path) && embedded.size < 6) {
        const img = document.createElement('img')
        attach(img,path)
        // Keep captions and punctuation together above the linked picture.
        const block = node.closest('p,li,td,th,blockquote,figcaption')
        if (block) block.append(img)
        else (node.closest('code') || node).after(img)
      }
    }
    ref.replaceChildren(fragment)
    ref.scrollTop = item.scroll.top
  })
  return <div ref={ref} class="preview-doc" onScroll={e=>{ item.scroll.top = e.currentTarget.scrollTop }} />
}

export function Preview(props: {
  deck: Deck, open: Action, report: (s:string)=>void, focus: ()=>void,
  layout: PreviewLayout, toggleSide: ()=>void, togglePin: ()=>void
}) {
  const d = props.deck
  const right = () => props.layout.side === 'right'
  return <section class="preview" classList={{large:d.large()}}>
      <header onMouseDown={e=>{ if (e.button === 0) e.preventDefault() }}>
        <Show when={d.current()} fallback={<Images/>}>{item =>
          kind(item().target) === 'image' ? <Image/> : <FileText/>}
        </Show>
        <span title={d.current()?.label || d.current()?.target}>
          {leaf(d.current()?.target || 'Preview')}{d.current()?.label && ' · ' + d.current()!.label}
        </span>
        <Show when={d.unread().length}>
          <button class="preview-new" title="Show next new preview" onClick={d.nextUnread}>
            {d.unread().length} new
          </button>
        </Show>
        <Show when={d.items().length > 1 || (!d.current() && d.items().length)}>
          <button title="Previous preview" onClick={() => d.select(-1)}><ChevronLeft/></button>
          <small>{d.index()+1} / {d.items().length}</small>
          <button title="Next preview" onClick={() => d.select(1)}><ChevronRight/></button>
        </Show>
        <Show when={d.current() && !d.current()?.reply}>
          <button title="Reload file" onClick={() => d.select()}><RefreshCw/></button>
          <button title="Open in default app" onClick={() => props.open(d.current()!)}><ExternalLink/></button>
        </Show>
        <Show when={!d.large()}>
          <button title={right() ? 'Move preview to bottom' : 'Move preview to right'}
            onClick={props.toggleSide}>{right() ? <PanelBottom/> : <PanelRight/>}</button>
          <button title={props.layout.pinned ? 'Float preview over workspace' : 'Pin preview as a split'}
            classList={{lit:props.layout.pinned}} aria-pressed={props.layout.pinned}
            onClick={props.togglePin}>{props.layout.pinned ? <PinOff/> : <Pin/>}</button>
        </Show>
        <button title="Toggle large preview" onClick={() => d.setLarge(v=>!v)}>{d.large()? <Shrink/>:<Expand/>}</button>
        <button title="Hide preview (Ctrl+Shift+I)" onClick={() => { d.hide(); props.focus() }}><X/></button>
      </header>
      <Show when={d.current()} keyed fallback={
        <div class="preview-empty"><Images/><strong>Workspace preview</strong>
          <p>Click an image, Markdown or HTML path in any terminal in this tab.</p>
          <small>Ctrl + click opens it in the default app.</small>
        </div>
      }>{item => <Content item={item} deck={d} open={props.open} report={props.report}/>}</Show>
    </section>
}

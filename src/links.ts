export type Link = { from: number, to: number, target: string }
export type FileKind = 'image' | 'markdown' | 'html'

export function kind(path: string): FileKind | undefined {
  if (/^https?:|^[/\\]{2}|^data:/i.test(path)) return
  const ext = path.replace(/[?#].*$/, '').split('.').pop()?.toLowerCase()
  if (!ext) return
  if (['png','jpg','jpeg','gif','webp','bmp'].includes(ext)) return 'image'
  if (['md','markdown'].includes(ext)) return 'markdown'
  if (['htm','html'].includes(ext)) return 'html'
}

export function leaf(path: string): string {
  const name = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path
  try { return decodeURIComponent(name) } catch { return name }
}

// Offsets are UTF-16 indices. The xterm adapter translates them to buffer cells.
export function linksIn(line: string): Link[] {
  const matches: Link[] = []
  const add = (from: number, raw: string, target = raw) => {
    const to = from + raw.length
    if (!target || matches.some(m => from < m.to && to > m.from)) return
    matches.push({ from, to, target })
  }
  // Markdown links can mask the actual target behind a label.
  for (const m of line.matchAll(/!?\[[^\]\n]{0,300}\]\((<[^>\n]+>|[^()\n]+(?:\([^()\n]*\)[^()\n]*)*)\)/g)) {
    add(m.index, m[0], m[1].replace(/^<|>$/g, '').replace(/\s+"[^"]*"$/, ''))
  }
  for (const m of line.matchAll(/([\x60"'])([^\x60"'\n]+)\1/g)) {
    if (/[\\/]|\.\w{1,12}(?::\d+)*$/.test(m[2])) add(m.index + 1, m[2])
  }
  for (const m of line.matchAll(/(?:https?:\/\/|file:\/\/\/|localhost:\d+)[^\s\x60"'<>\]]*/gi)) {
    let value = m[0].replace(/[.,;!]+$/, '')
    if (value.endsWith(')') && !value.includes('(')) value = value.slice(0, -1)
    add(m.index, value, /^localhost:/i.test(value) ? 'http://' + value : value)
  }
  // Agent replies often print unquoted paths after a bullet or label.
  // Stop at a file suffix, punctuation, another explicit path or the line end.
  for (const m of line.matchAll(/(?:^|[\s([=<>|])((?:\/?[A-Za-z]:|\.{1,2}|~)[\\/]|\/mnt\/)/g)) {
    const from = m.index + m[0].length - m[1].length
    if (matches.some(link => from >= link.from && from < link.to)) continue
    const rest = line.slice(from + m[1].length)
    const stop = rest.search(/[\r\n\t<>"\x60|?*\]]|[.,;!:](?=\s|$)|(?<=[\\/])\s|\s+(?:(?:and|or)\s+)?(?:\/?[a-z]:[\\/]|\.\.?[\\/]|~[\\/]|\/mnt\/|https?:\/\/|file:\/\/\/|localhost:\d+|[-\u2013\u2014]\s)/i)
    let tail = (stop < 0 ? rest : rest.slice(0, stop)).trimEnd()
    const file = tail.match(/\.[a-zA-Z]\w{0,11}(?::\d+){0,2}(?:#L\d+(?:-L\d+)?|\(\d+(?:,\d+)?\))?(?=$|[\s):])/)
    if (file) tail = tail.slice(0, file.index! + file[0].length)
    else {
      if (tail.endsWith(')') && !tail.includes('(')) tail = tail.slice(0, -1)
      // Avoid treating arguments to a relative command as part of its name.
      if (m[1].startsWith('.') && !/[\\/]$/.test(tail)) continue
    }
    if (tail.includes(' ') && !tail.slice(0, file?.index).includes(':')) add(from, m[1] + tail)
  }
  for (const m of line.matchAll(/(?:^|[\s([\x60"'=<>|])((?:\/?[A-Za-z]:[\\/]|\.{1,2}[\\/]|~[\\/]|\/mnt\/|[\p{L}\p{N}_@.-]+[\\/])[^\s\x60"'<>|\])]*|[\p{L}\p{N}_@-][\p{L}\p{N}_.@-]*\.[a-zA-Z][a-zA-Z0-9]{0,11}(?::\d+){0,2}(?:#L\d+)?)/gu)) {
    let value = m[1].replace(/[.,;!]+$/, '')
    if (/\(\d+(?:,\d+)?$/.test(value) && line[m.index + m[0].length] === ')') value += ')'
    add(m.index + m[0].length - m[1].length, value)
  }
  return matches.sort((a,b) => a.from - b.from)
}

export function documentTarget(target: string, source: string) {
  if (/^(?:[a-zA-Z]+:|[\\/]|~[\\/])/.test(target)) return target
  const base = source.slice(0, Math.max(source.lastIndexOf('/'), source.lastIndexOf('\\')) + 1)
  return base + target
}

// Markdown interprets a backslash before a period as punctuation escaping.
// Normalize Windows destinations before parsing so D:\Project\.work survives.
export function markdownPaths(markdown: string): string {
  return markdown.replace(/(\]\(\s*<?)((?:[a-z]:[\\/]|\.{1,2}\\|~\\)[^>\r\n)]*)/gi,
    (_, prefix: string, target: string) => prefix + target.replaceAll('\\', '/'))
}

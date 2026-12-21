export type Axis = 'x' | 'y'
export type Tree = string | { axis: Axis, ratio: number, first: Tree, second: Tree }
export type Rect = { x: number, y: number, w: number, h: number }
export type Divider = Rect & { path: string, axis: Axis, parent: Rect }
export type PreviewLayout = { side: 'right' | 'bottom', pinned: boolean, right: number, bottom: number }

export function previewLayout(saved?: Partial<PreviewLayout>): PreviewLayout {
  const fraction = (v: number | undefined) => v && Number.isFinite(v) ? Math.max(.15, Math.min(.8, v)) : .4
  return {
    side: saved?.side === 'bottom' ? 'bottom' : 'right', pinned: saved?.pinned === true,
    right: fraction(saved?.right), bottom: fraction(saved?.bottom)
  }
}

// Only a visible, pinned preview consumes terminal space. Expanding it is
// temporary and leaves both the split tree and the PTY sizes untouched.
export function partition(width: number, height: number, layout: PreviewLayout, visible: boolean, expanded: boolean) {
  const canvas = {x:0, y:0, w:width, h:height}
  const terminal = {...canvas}
  if (!visible) return {terminal}
  const right = layout.side === 'right'
  const axis = right ? 'x' : 'y'
  const size = right ? 'w' : 'h'
  const space = Math.max(0, canvas[size] - 5)
  const min = Math.min(space, right ? 320 : 140)
  const max = Math.max(min, space - (right ? 240 : 130))
  const extent = Math.round(Math.min(max, Math.max(min, space * layout[layout.side])))
  const offset = space - extent
  if (layout.pinned) terminal[size] = offset
  const preview = expanded ? canvas : {...canvas, [axis]:offset + 5, [size]:extent}
  const handle = expanded ? undefined : {...canvas, [axis]:offset, [size]:5}
  return {terminal, preview, handle}
}

export function leaves(tree: Tree): string[] {
  return typeof tree === 'string' ? [tree] : [...leaves(tree.first), ...leaves(tree.second)]
}

export function split(tree: Tree, id: string, next: string, axis: Axis): Tree {
  if (typeof tree === 'string') {
    return tree === id ? { axis, ratio: axis === 'x' ? 0.55 : 0.5, first: id, second: next } : tree
  }
  return { ...tree, first: split(tree.first, id, next, axis), second: split(tree.second, id, next, axis) }
}

export function remove(tree: Tree, id: string): Tree | null {
  if (typeof tree === 'string') return tree === id ? null : tree
  const first = remove(tree.first, id)
  const second = remove(tree.second, id)
  return first && second ? { ...tree, first, second } : first ?? second
}

export function changeRatio(tree: Tree, path: string, ratio: number): Tree {
  if (typeof tree === 'string') return tree
  if (!path) return { ...tree, ratio: Math.max(0.1, Math.min(0.9, ratio)) }
  const side = path[0] === '0' ? 'first' : 'second'
  return { ...tree, [side]: changeRatio(tree[side], path.slice(1), ratio) }
}

export function arrange(tree: Tree, width: number, height: number) {
  const panes: Record<string, Rect> = {}
  const dividers: Divider[] = []
  function visit(node: Tree, parent: Rect, path: string) {
    if (typeof node === 'string') {
      panes[node] = parent
      return
    }
    const {axis, ratio, first, second} = node
    const size = axis === 'x' ? 'w' : 'h'
    const space = Math.max(0, parent[size] - 5)
    const min = Math.min(space / 2, axis === 'x' ? 210 : 120)
    const length = Math.round(Math.max(min, Math.min(space - min, space * ratio)))
    dividers.push({ ...parent, [axis]: parent[axis] + length, [size]: 5, axis, parent, path })
    visit(first, { ...parent, [size]: length }, path + '0')
    visit(second, { ...parent, [axis]: parent[axis] + length + 5, [size]: space - length }, path + '1')
  }
  visit(tree, {x: 0, y: 0, w: width, h: height}, '')
  return { panes, dividers }
}

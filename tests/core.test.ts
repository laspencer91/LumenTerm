import test from 'node:test'
import assert from 'node:assert/strict'
import { split, leaves, changeRatio, arrange, remove, partition, previewLayout } from '../src/layout.ts'
import { linksIn, kind, documentTarget, markdownPaths } from '../src/links.ts'
import { marked } from 'marked'

test('split into a tall left pane and two right panes, resize, then close', () => {
  const tree = split(split('a', 'a', 'b', 'x'), 'b', 'c', 'y')
  assert.deepEqual(leaves(tree), ['a','b','c'])
  const { panes, dividers } = arrange(changeRatio(tree, '1', 0.6), 1005, 805)
  assert.equal(panes.a.h, 805)
  assert.equal(panes.b.x, panes.c.x)
  assert.equal(panes.c.y, 485)
  assert.equal(dividers.length, 2)
  assert.deepEqual(leaves(remove(tree, 'b')!), ['a','c'])
})

test('terminal links and filenames', () => {
  const urls = (line: string) => linksIn(line).map(v => v.target)
  assert.deepEqual(urls('See [Art](<./render shots/hud.png>) and src/scene.rs:42:5.'), ['./render shots/hud.png','src/scene.rs:42:5'])
  assert.deepEqual(urls('C:\\Game Art\\One Shot.jpg'), ['C:\\Game Art\\One Shot.jpg'])
  assert.deepEqual(urls('look "D:\\Game Files\\sprites\\"'), ['D:\\Game Files\\sprites\\'])
  assert.deepEqual(urls('🌠 ./sky.png and https://test.org/x.png.'), ['./sky.png','https://test.org/x.png'])
  assert.deepEqual(urls('![s](./images/final(1).png)'), ['./images/final(1).png'])
  assert.deepEqual(urls('./a.png ./b.png'), ['./a.png','./b.png'])
  assert.equal(kind('https://test.org/img.png'), undefined)
  assert.equal(kind('file:///D:/test.JPG'), 'image')
  assert.equal(documentTarget('./a.jpg', 'reports/notes.md'), 'reports/./a.jpg')
  assert.deepEqual(urls('D:\\Dev\\Folder Name\\'), ['D:\\Dev\\Folder Name\\'])
  assert.deepEqual(urls('src\\foo.cs(5,13): error'), ['src\\foo.cs(5,13)'])
})

test('unquoted agent paths include spaces in the clickable range', () => {
  for (const [prefix, path, suffix] of [
    ['', 'D:/Path with space', ''],
    ['Folder: ', 'D:\\Path with space', '.'],
    ['  \u2022 ', 'D:/Game Art/Final Render', '  '],
    ['See ', 'D:/Game Art/Final Render.png', ' for details.'],
    ['See (', 'C:\\Program Files (x86)\\App\\file name.md', ').'],
    ['Edited ', '/D:/My Project/file name.ts:42:5', ' today.'],
    ['Image: ', './render shots/final image.png', '.'],
    ['Source: ', '/mnt/d/My Game/source file.cs(5,13)', ': error'],
  ]) {
    const line = prefix + path + suffix
    assert.deepEqual(linksIn(line), [{from:prefix.length, to:prefix.length + path.length, target:path}], line)
  }
})

test('unquoted paths stop before other links', () => {
  const urls = (line: string) => linksIn(line).map(v => v.target)
  assert.deepEqual(urls('D:/First Folder and C:/Second Folder'), ['D:/First Folder', 'C:/Second Folder'])
  assert.deepEqual(urls('D:/one.png and ./two.png'), ['D:/one.png', './two.png'])
  assert.deepEqual(urls('D:/My File.md, see https://example.org'), ['D:/My File.md', 'https://example.org'])
  assert.deepEqual(urls('D:/My Folder | D:/Next Folder'), ['D:/My Folder', 'D:/Next Folder'])
})

test('workspace preview floats by default and preserves terminal splits on expand', () => {
  const layout = previewLayout()
  const full = {x:0, y:0, w:1005, h:805}
  const overlay = partition(1005, 805, layout, true, false)
  assert.deepEqual(overlay.terminal, full)
  assert.deepEqual(overlay.preview, {x:605, y:0, w:400, h:805})
  assert.deepEqual(overlay.handle, {x:600, y:0, w:5, h:805})
  layout.pinned = true
  const dock = partition(1005, 805, layout, true, false)
  assert.deepEqual(dock.terminal, {...full, w:600})
  assert.deepEqual(dock.preview, overlay.preview)
  const enlarged = partition(1005, 805, layout, true, true)
  assert.deepEqual(enlarged.terminal, dock.terminal)
  assert.deepEqual(enlarged.preview, full)
  assert.equal(enlarged.handle, undefined)
  layout.side = 'bottom'
  layout.bottom = .55
  const bottom = partition(1005, 805, layout, true, false)
  assert.deepEqual(bottom.terminal, {...full, h:360})
  assert.deepEqual(bottom.preview, {x:0, y:365, w:1005, h:440})
  assert.deepEqual(partition(1005, 805, layout, false, false), {terminal:full})
  layout.side = 'right'
  assert.deepEqual(partition(1005, 805, layout, true, false), dock)
})

test('restores valid preview options and leaves usable space on smaller windows', () => {
  const layout = previewLayout({right:100, bottom:NaN, pinned:true})
  assert.deepEqual(layout, {side:'right', pinned:true, right:.8, bottom:.4})
  assert.equal(partition(690, 350, layout, true, false).terminal.w, 240)
  layout.side = 'bottom'
  layout.bottom = .15
  assert.equal(partition(690, 350, layout, true, false).preview?.h, 140)
})

test('Markdown keeps Windows paths in hidden folders and percent-encodes spaces', () => {
  const reply = '![Shot](<D:\\Dev\\.work\\a b.png>)'
  assert.match(marked.parse(markdownPaths(reply), {async:false}), /D:\/Dev\/\.work\/a%20b\.png/)
})

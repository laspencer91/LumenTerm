import test from 'node:test'
import assert from 'node:assert/strict'
import { createDeck } from '../src/previewDeck.ts'

const cwd = 'D:\\Project'
const notes = {cwd, target:'notes.md'}
const image = {cwd, target:'working.png'}
const bytes = new ArrayBuffer(8)
const reply = (message: string) => ({cwd, message})

test('automatic arrivals cannot replace a document even when history fills', async () => {
  const d = createDeck(assert.fail, async () => bytes)
  await d.preview(notes)
  const reader = d.current()!
  reader.scroll.top = 412
  d.setLarge(true)
  for (let i = 1; i <= 24; i++) d.reply(reply('Turn ' + i), true, 'Codex')
  assert.equal(d.current(), reader)
  assert.equal(d.large(), true)
  assert.equal(d.items().length, 12)
  assert.equal(d.items()[d.index()].target, notes.target)
  assert.equal(d.unread().length, 11)
  await d.nextUnread()
  assert.equal(d.current()?.reply, 'Turn 14')
  await d.select(-1)
  assert.equal(d.current()?.target, notes.target)
  assert.equal(d.current()?.scroll.top, 412)
  assert.equal(d.unread().length, 10)
})

test('automatic images and replies wait their turn and manual commands still work', async () => {
  const d = createDeck(assert.fail, async () => bytes)
  d.reply(reply('First'), true, 'Codex')
  const first = d.current()
  await d.preview(image, () => true)
  await d.preview(image, () => true)
  d.reply(reply('Second'), true, 'Claude')
  assert.equal(d.current(), first)
  assert.equal(d.unread().length, 2)
  await d.nextUnread()
  assert.equal(d.current()?.target, image.target)
  await d.nextUnread()
  assert.equal(d.current()?.reply, 'Second')
  assert.equal(d.unread().length, 0)
  await d.preview(notes)
  assert.equal(d.current()?.target, notes.target)
  d.reply(reply('Muted'), false, 'Codex')
  assert.equal(d.current()?.target, notes.target)
  assert.equal(d.unread().length, 0)
  d.hide()
  d.reply(reply('New turn'), true, 'Claude')
  assert.equal(d.current()?.reply, 'New turn')
})

test('a delayed image cannot override a click or reopen a dismissed preview', async () => {
  let finish!: (bytes: ArrayBuffer) => void
  const d = createDeck(assert.fail, source => source.target.endsWith('.png')
    ? new Promise(resolve => { finish = resolve }) : Promise.resolve(bytes))
  const pending = d.preview(image, () => true)
  await d.preview(notes)
  finish(bytes)
  await pending
  assert.equal(d.current()?.target, notes.target)
  assert.equal(d.unread().length, 1)
  const next = d.nextUnread()
  d.hide()
  finish(bytes)
  await next
  assert.equal(d.visible(), false)
  const late = d.preview({cwd, target:'late.png'}, () => true)
  d.hide()
  finish(bytes)
  await late
  assert.equal(d.visible(), false)
})

test('a resize replay after dismissal neither reads nor opens the same image', async () => {
  let reads = 0
  const d = createDeck(assert.fail, async () => { reads++; return bytes })
  await d.preview(image, () => true)
  d.hide()
  await d.preview({...image}, () => true)
  assert.equal(d.visible(), false)
  assert.equal(reads, 1)
  await d.preview(image)
  assert.equal(d.visible(), true)
  assert.equal(reads, 2)
})

test('a busy agent cannot cancel or evict an in-flight history selection', async () => {
  let finish!: (bytes: ArrayBuffer) => void
  const d = createDeck(assert.fail, () => new Promise(resolve => { finish = resolve }))
  d.reply(reply('Reading'), true, 'Codex')
  const pending = d.preview(notes)
  d.reply(reply('While loading'), true, 'Claude')
  assert.equal(d.current()?.reply, 'Reading')
  finish(bytes)
  await pending
  assert.equal(d.current()?.target, notes.target)
  await d.select(-1)
  const back = d.select(1)
  for (let i = 0; i < 20; i++) d.reply(reply(String(i)), true, 'Claude')
  finish(bytes)
  await back
  assert.equal(d.current()?.target, notes.target)
  assert.equal(d.items()[d.index()].target, notes.target)
})

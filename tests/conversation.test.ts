import test from 'node:test'
import assert from 'node:assert/strict'
import { conversation, savedSession } from '../src/conversation.ts'
import { promptBands } from '../src/promptStyle.ts'

const id = 'e9737e37-b10b-4a66-b7c0-e25241444310'
const saved = {agent:'codex', id} as const
const session = {id, profile:'codex', title:'Private title', cwd:'C:\\work', conversation:saved} as const

test('only a known agent and a UUID can be resumed', () => {
  assert.deepEqual(conversation({...saved, text:'private'}), saved)
  assert.deepEqual(conversation({agent:'claude', id}), {agent:'claude', id})
  for (const bad of ['', null, 'last', '--last', id + '\r', id + '; exit', {id}, 37]) {
    assert.equal(conversation({agent:'codex', id:bad}), undefined)
  }
  assert.equal(conversation({agent:'shell', id}), undefined)
})

test('restore keeps only the folder, shell and active conversation metadata', () => {
  const shell = {profile:'powershell', cwd:'C:\\work'}
  assert.deepEqual(savedSession(session,true), {...shell,conversation:saved})
  assert.deepEqual(savedSession(session,false), shell)
  assert.deepEqual(savedSession({...session,ended:true},true), shell)
  assert.deepEqual(savedSession({...session,conversation:undefined},true), shell)
  assert.equal(savedSession({...session,profile:'wsl'},true).conversation, undefined)
  assert.equal(savedSession({...session,cwd:''},true).conversation, undefined)
})

function visible(lines: string[], cursor: number, wrapped = -1) {
  const grid = {
    baseY:5, viewportY:5, cursorY:cursor,
    getLine(i:number) {
      const row = i - 5
      return {isWrapped:row===wrapped, translateToString:()=>lines[row].slice(0,8).trimEnd()}
    }
  }
  return promptBands(grid as Parameters<typeof promptBands>[0],lines.length)
}

test('Codex highlights context and wrapped prompt rows while leaving the editor and replies alone', () => {
  assert.deepEqual(visible([
    '› The last request', '', '• A reply', '  with more text', '', '› A second prompt',
    'wrap', '  continuation', '', '──────────', '› Ask Codex', '──────────'
  ], 10, 6), [{row:0,height:1},{row:5,height:3}])
  assert.deepEqual(visible(['› Editing', '  more text'],1), [])
  assert.deepEqual(visible(['• blah', '›', '────────', '› placeholder'],1), [])
})

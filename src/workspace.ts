import { createStore } from 'solid-js/store'
import { leaves, previewLayout, type PreviewLayout, type Tree } from './layout'
import { profiles, type Session, type Profile } from './terminal'
import { conversation, savedSession } from './conversation'

type Tab = { id: string, tree: Tree, active: string, name: string, zoom: boolean, preview: PreviewLayout }
type Workspace = {
  active: string, tabs: Tab[], sessions: Record<string, Session>, auto: boolean, font: number,
  shiftEnterNewline: boolean, resumeAgents: boolean, highlightPrompts: boolean
}
export function newSession(profile: Profile = 'powershell', cwd = ''): Session {
  return {id:crypto.randomUUID(),profile,cwd,title:profiles[profile]}
}
export function newTab(session: Session): Tab {
  return {id:crypto.randomUUID(),tree:session.id,active:session.id,name:'',zoom:false,preview:previewLayout()}
}
const key = 'lumen-workspace-v1'
export function save(state: Workspace) {
  // Snapshot metadata only. The CLI owns each conversation's messages.
  try {
    const sessions = Object.fromEntries(Object.entries(state.sessions).map(([id,s]) =>
      [id, savedSession(s,state.resumeAgents)]))
    localStorage.setItem(key, JSON.stringify({...state, sessions}))
  } catch { /* A read-only profile can still use the terminal. */ }
}
function load(): Workspace {
  const first = newSession()
  const tab = newTab(first)
  const initial = {active:tab.id, tabs:[tab], sessions:{[first.id]:first}, auto:true, font:15,
    shiftEnterNewline:true, resumeAgents:true, highlightPrompts:true}
  try {
    const saved: Workspace = JSON.parse(localStorage.getItem(key) || 'null')
    if (!saved?.tabs?.length || saved.tabs.length > 32) return initial
    const sessions: Record<string, Session> = {}
    let count = 0
    function restore(tree: Tree, depth = 0): Tree {
      if (++count > 100 || depth > 20) throw new Error('Invalid layout')
      if (typeof tree === 'string') {
        const data = saved.sessions[tree]
        const session = newSession(data.profile === 'cmd' || data.profile === 'wsl' ? data.profile : 'powershell',
          typeof data.cwd === 'string' ? data.cwd : '')
        if (saved.resumeAgents !== false && session.profile === 'powershell' && session.cwd) {
          session.conversation = conversation(data.conversation)
          if (session.conversation) session.title = profiles[session.conversation.agent]
        }
        sessions[session.id] = session
        return session.id
      }
      if (!Number.isFinite(tree.ratio)) throw new Error('Invalid ratio')
      return {axis:tree.axis === 'x' ? 'x' : 'y', ratio:tree.ratio,
        first:restore(tree.first,depth+1),second:restore(tree.second,depth+1)}
    }
    const tabs = saved.tabs.map(tab => {
      const tree = restore(tab.tree)
      const ids = leaves(tree)
      return {id:crypto.randomUUID(),tree,zoom:false,name:String(tab.name || '').slice(0,64), preview:previewLayout(tab.preview),
        active:ids[leaves(tab.tree).indexOf(tab.active)] || ids[0]}
    })
    return { tabs, sessions, active:(tabs[saved.tabs.findIndex(t=>t.id === saved.active)] || tabs[0]).id,
      auto:saved.auto !== false, shiftEnterNewline:saved.shiftEnterNewline !== false,
      resumeAgents:saved.resumeAgents !== false, highlightPrompts:saved.highlightPrompts !== false,
      font:Math.max(10,Math.min(28,Number(saved.font)||15)) }
  } catch { return initial }
}

export const [workspace, update] = createStore<Workspace>(load())

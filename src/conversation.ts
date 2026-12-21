import type { Session } from './terminal'

export type Agent = 'codex' | 'claude'
export type Conversation = {agent:Agent, id:string}
export type AgentEvent = {agent:Agent, phase:'start'|'end', id?:string}

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i

// Persist only the native agent identifier, never the command used to start it.
export function conversation(value: unknown): Conversation | undefined {
  if (!value || typeof value !== 'object') return
  const {agent,id} = value as Partial<Conversation>
  if ((agent === 'codex' || agent === 'claude') && typeof id === 'string' && uuid.test(id)) {
    return {agent,id}
  }
}

export function savedSession(session: Session, resume: boolean) {
  const profile = session.profile === 'cmd' || session.profile === 'wsl' ? session.profile : 'powershell'
  const active = resume && !session.ended && profile === 'powershell' && session.cwd
    ? conversation(session.conversation) : undefined
  return {profile, cwd:session.cwd, ...(active && {conversation:active})}
}

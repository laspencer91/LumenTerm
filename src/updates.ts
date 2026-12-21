import { createSignal } from 'solid-js'

type Version = {version:string, installed:boolean}
type Request = <T>(name:string, args?:Record<string,unknown>) => Promise<T>
type Cache = {version?:string, checked?:number, latest?:string}
const key = 'lumen-update-v1'
const day = 24 * 60 * 60 * 1000
const startupDelay = 10_000

export function nextCheck(checked:number | undefined, now:number) {
  if (!checked || !Number.isFinite(checked) || checked > now) return startupDelay
  return Math.max(startupDelay, checked + day - now)
}

export function createUpdates(request:Request, storage:Pick<Storage,'getItem'|'setItem'>) {
  const [build, setBuild] = createSignal<Version>()
  const [latest, setLatest] = createSignal<string>()
  const [busy, setBusy] = createSignal<'checking'|'installing'>()
  const [message, setMessage] = createSignal('')
  const [automatic, setAutomatic] = createSignal(true)
  let checked:number | undefined
  let timer:ReturnType<typeof setTimeout> | undefined

  function save() {
    try {
      storage.setItem(key, JSON.stringify({version:build()?.version,checked,latest:latest(),automatic:automatic()}))
    } catch { /* Still support manual checks on read-only profiles. */ }
  }
  function schedule() {
    clearTimeout(timer)
    if (automatic() && !busy()) {
      timer = setTimeout(() => void check(false), nextCheck(checked, Date.now()))
    }
  }
  async function start() {
    const info = await request<Version>('update_status')
    setBuild(info)
    try {
      const cache:Cache & {automatic?:boolean} = JSON.parse(storage.getItem(key) || '{}')
      setAutomatic(cache.automatic !== false)
      // A cached notice survives quick restarts, but not a version change.
      if (cache.version === info.version) {
        checked = cache.checked
        if (typeof cache.latest === 'string' && /^\d+\.\d+\.\d+$/.test(cache.latest)) setLatest(cache.latest)
      }
    } catch { /* Ignore unreadable preferences. */ }
    schedule()
  }
  async function check(manual = true) {
    if (busy() || !build()) return
    clearTimeout(timer)
    setBusy('checking')
    setMessage('')
    checked = Date.now()
    save()
    try {
      const version = await request<string|null>('check_update')
      setLatest(version || undefined)
      if (manual && !version) setMessage('You’re up to date.')
    } catch {
      if (manual) setMessage('Couldn’t check GitHub. Try again later.')
    } finally {
      setBusy(undefined)
      save()
      schedule()
    }
  }
  async function install(snapshot:()=>void) {
    const version = latest()
    if (!version || !build()?.installed || busy()) return
    clearTimeout(timer)
    setBusy('installing')
    setMessage('')
    try {
      snapshot()
      await request('install_update', {version})
    } catch (e) {
      setMessage(typeof e === 'string' ? e : 'Update failed. Try again later.')
      setBusy(undefined)
      schedule()
    }
  }
  function toggle() {
    setAutomatic(v=>!v)
    save()
    schedule()
  }
  return {start,check,build,latest,message,busy,install,automatic,toggle,
    stop:()=>clearTimeout(timer)}
}

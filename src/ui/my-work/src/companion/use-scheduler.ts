// The scheduler's state as the page holds it: one copy, shared by the CronLord page and the Grove's Companions
// panel. Loaded from the local worker; the fixtures show a sample and the hosted page shows nothing, because CronLord
// is reached from the machine that runs the worker.
import { useEffect, useSyncExternalStore } from 'react'
import { EMPTY_SCHEDULER, SAMPLE_SCHEDULER, toSchedulerState } from '@/growth/scheduler'
import { AUTO_CHECK_MS, type SchedulerState } from '../../../../shared/annealer/companions.ts'
import { askWorker, loadCompanions, type Answer, type CompanionLoad, type CompanionSource } from './use-companions.ts'

export interface SchedulerLive { load: CompanionLoad; state: SchedulerState }

let live: SchedulerLive = { load: 'idle', state: EMPTY_SCHEDULER }
const listeners = new Set<() => void>()
const set = (next: SchedulerLive) => { live = next; listeners.forEach((listener) => listener()) }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

/** Takes a state the worker sent back from a write, so the page shows it without asking again. */
export function takeScheduler(body: unknown): void { set({ load: 'ready', state: toSchedulerState(body) }) }

/** Loads the state. With `check`, the worker first reads the result of any one-off check still running. */
export async function loadScheduler(check = false): Promise<Answer> {
  set({ ...live, load: live.load === 'ready' ? 'ready' : 'loading' })
  const answer = check ? await askWorker('/api/annealer/scheduler/check', 'POST') : await askWorker('/api/annealer/scheduler', 'GET')
  if (answer.ok) takeScheduler(answer.body)
  else if (live.load !== 'ready') set({ ...live, load: 'failed' })
  return answer
}

const SAMPLE_LIVE: SchedulerLive = { load: 'ready', state: SAMPLE_SCHEDULER }
const CLOUD_LIVE: SchedulerLive = { load: 'ready', state: EMPTY_SCHEDULER }

/** The shared state. The first caller on the local worker starts the one load. */
export function useScheduler(source: CompanionSource | null): SchedulerLive {
  const current = useSyncExternalStore(subscribe, () => live)
  useEffect(() => { if (source === 'local' && live.load === 'idle') void loadScheduler() }, [source])
  return source === 'sample' ? SAMPLE_LIVE : source === 'cloud' || source === null ? CLOUD_LIVE : current
}

/**
 * While a page that shows leads is open, reads new runs from CronLord as often as the scheduler page says. Reading
 * only: it starts no job and asks no question. Off unless you turned it on.
 */
export function useAutoCheck(source: CompanionSource | null): void {
  const { state } = useScheduler(source)
  const every = AUTO_CHECK_MS[state.prefs.autoCheck]
  const connected = state.cronlord.state === 'connected'
  useEffect(() => {
    if (source !== 'local' || every === null || !connected) return
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void loadCompanions(true) }, every)
    return () => window.clearInterval(timer)
  }, [source, every, connected])
}

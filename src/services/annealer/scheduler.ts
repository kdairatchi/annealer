// SPDX-License-Identifier: Apache-2.0
//
// What the worker does for the scheduler page: say how CronLord is set up, run a one-off check on the machine that
// runs it, pause or re-time a job, and clear out jobs nobody remembers. Like the rest of Annealer it acts only when
// the page asks, and a check that failed is run again only by pressing its button.
import { join } from 'path';
import {
  BASE_TOOLS, cleanPrefs, isAnnealerJobId, JOB_ID_PREFIX, NO_PROBE, parseDoctor, parseModels, runFinished, scheduleCron, shortHash,
  type Probe, type ProbeKind, type Probes, type Schedule, type SchedulePrefs, type SchedulerState, type ToolsFound,
} from '../../shared/annealer/companions.js';
import { AssignRefused } from './companions.js';
import { ANSWER_READ_MAX_BYTES, CRONLORD_CONFIG_FILE, CronLordClient, CronLordError, lookNearby, stdoutOf } from './cronlord.js';
import { rituals } from './rituals.js';
import type { AnnealerStore } from './store.js';

const PREFS_KEY = 'schedule-prefs';
const probeKey = (kind: ProbeKind) => `probe:${kind}`;
/** A check that has not finished after this long is called failed, so it cannot sit as "running" for ever. */
export const PROBE_GIVEN_UP_MS = 5 * 60_000;
const NEVER = '0 0 1 1 *';

/** The programs the tools check looks for: what every shell ritual uses, what each one names, and the Claude CLI. */
export const doctorTools = (): string[] => [...new Set([...BASE_TOOLS, ...[...rituals().values()].map((entry) => entry.ritual.needs).filter(Boolean), 'claude'])];

/**
 * The tools check. Fixed text: the only thing that varies is the list of program names, which comes from the shipped
 * rituals and is checked against a strict pattern before it is used.
 */
export function doctorCommand(tools: readonly string[]): string {
  const names = tools.filter((tool) => /^[a-z0-9][a-z0-9._-]{0,40}$/.test(tool)).join(' ');
  return `echo "ANNEALER-DOCTOR user $(id -un 2>/dev/null || echo unknown)"
echo "ANNEALER-DOCTOR os $(uname -sm 2>/dev/null || echo unknown)"
DIR="\${ANNEALER_STATE:-$HOME/.annealer/rituals}"
if mkdir -p "$DIR" 2>/dev/null && [ -w "$DIR" ]; then echo "ANNEALER-DOCTOR state ok $DIR"; else echo "ANNEALER-DOCTOR state no $DIR"; fi
for tool in ${names}; do
  if [ "$tool" = claude ]; then tool_path="\${ANNEALER_CLAUDE:-claude}"; else tool_path="$tool"; fi
  if command -v "$tool_path" >/dev/null 2>&1; then echo "ANNEALER-DOCTOR tool $tool yes"; else echo "ANNEALER-DOCTOR tool $tool no"; fi
done
`;
}

interface SavedProbe { state: Probe<unknown>['state']; at: string | null; note: string; found: unknown; jobId?: string }

export class SchedulerService {
  constructor(private store: AnnealerStore, private dataDir: string, private client: () => CronLordClient | null, private now: () => Date = () => new Date(), private nearby: typeof lookNearby = lookNearby) {}

  prefs(): SchedulePrefs { return cleanPrefs(this.store.setting(PREFS_KEY)); }

  savePrefs(value: unknown): SchedulePrefs {
    const prefs = cleanPrefs(value);
    this.store.setSetting(PREFS_KEY, prefs, this.now().toISOString());
    return prefs;
  }

  private saved(kind: ProbeKind): SavedProbe {
    const from = this.store.setting(probeKey(kind)) as Partial<SavedProbe> | null;
    if (!from || (from.state !== 'waiting' && from.state !== 'done' && from.state !== 'failed')) return { ...NO_PROBE };
    return { state: from.state, at: typeof from.at === 'string' ? from.at : null, note: typeof from.note === 'string' ? from.note.slice(0, 200) : '', found: from.found ?? null, jobId: typeof from.jobId === 'string' ? from.jobId : undefined };
  }

  private probes(): Probes {
    const tools = this.saved('tools');
    const models = this.saved('models');
    const expected = doctorTools();
    const found = tools.found as Partial<ToolsFound> | null;
    return {
      tools: {
        state: tools.state, at: tools.at, note: tools.note,
        found: tools.state === 'done' && found && typeof found === 'object'
          ? { user: String(found.user ?? ''), os: String(found.os ?? ''), stateDir: String(found.stateDir ?? ''), stateWritable: found.stateWritable === true, tools: Object.fromEntries(expected.flatMap((tool) => typeof found.tools?.[tool] === 'boolean' ? [[tool, found.tools[tool]]] : [])) }
          : null,
      },
      models: { state: models.state, at: models.at, note: models.note, found: models.state === 'done' && Array.isArray(models.found) ? models.found.filter((name): name is string => typeof name === 'string').slice(0, 60) : null },
    };
  }

  /** How CronLord is set up, what it holds of Annealer's, and what the last checks found. Reads only. */
  async state(): Promise<SchedulerState> {
    const client = this.client();
    const cronlord = client ? await client.status() : { state: 'not-set-up' as const, url: null, version: null, open: false };
    const remembered = this.store.jobs();
    let jobs: SchedulerState['jobs'] = [];
    let missing: string[] = [];
    if (client && cronlord.state === 'connected') {
      try {
        const waiting = new Set(this.store.asks('waiting').map((ask) => ask.id));
        const probing = new Set([this.saved('tools').jobId, this.saved('models').jobId].filter(Boolean));
        const listed = await client.listJobs();
        // Annealer's are the ones it named or filed under its category. A question or check still in flight is not shown.
        jobs = listed.filter((job) => (job.id.startsWith(JOB_ID_PREFIX) || job.category === 'annealer') && !waiting.has(job.id) && !probing.has(job.id))
          .map((job) => ({ id: job.id, name: job.name, enabled: job.enabled, schedule: job.schedule, timezone: job.timezone, known: remembered.some((entry) => entry.id === job.id) }));
        missing = remembered.filter((entry) => !listed.some((job) => job.id === entry.id)).map((entry) => entry.id);
      } catch { /* The list is a convenience; the status above already says whether CronLord answers. */ }
    }
    return {
      cronlord, settingsFile: join(this.dataDir, 'annealer', CRONLORD_CONFIG_FILE),
      nearby: client ? { found: false, version: null, open: false } : await this.nearby(),
      localModel: !!client?.localModelUrl, jobs, missing, probes: this.probes(), prefs: this.prefs(),
    };
  }

  /** Starts a check: one job, created switched off, started once. A check already running is left alone. */
  async startProbe(kind: ProbeKind): Promise<void> {
    const client = this.client();
    if (!client) throw new AssignRefused('CronLord is not set up, so there is nothing to run the check.');
    const now = this.now();
    const current = this.saved(kind);
    if (current.state === 'waiting' && current.at && now.getTime() - Date.parse(current.at) < PROBE_GIVEN_UP_MS) return;
    if (kind === 'models' && !client.localModelUrl) throw new AssignRefused('The worker has no address for a local model yet. Add localModelUrl to its settings file first.');
    const id = `annealer-check-${kind}-${shortHash(`${kind}\n${now.toISOString()}\n${Math.random()}`)}`;
    const about = { id, enabled: false, schedule: NEVER, env: {}, timeoutSec: 60, description: 'Annealer, a one-off check. Removed once it is read.' };
    if (kind === 'tools') await client.upsertJob({ ...about, kind: 'shell', name: 'Annealer: check the tools', command: doctorCommand(doctorTools()) });
    else await client.upsertJob({ ...about, kind: 'http', name: 'Annealer: list local models', command: JSON.stringify({ method: 'GET', url: `${client.localModelUrl}/models`, headers: { Accept: 'application/json' }, expect_status: 200, follow: false }) });
    this.store.setSetting(probeKey(kind), { state: 'waiting', at: now.toISOString(), note: '', found: null, jobId: id } satisfies SavedProbe, now.toISOString());
    try {
      await client.runNow(id);
    } catch (error) {
      this.store.setSetting(probeKey(kind), { state: 'failed', at: now.toISOString(), note: 'CronLord did not start it.', found: null } satisfies SavedProbe, now.toISOString());
      await client.deleteJob(id).catch(() => {});
      throw error;
    }
  }

  /** Reads the result of any check that is still running, and removes its job. Starts nothing. */
  async readProbes(): Promise<void> {
    const client = this.client();
    if (!client) return;
    for (const kind of ['tools', 'models'] as const) {
      const probe = this.saved(kind);
      if (probe.state !== 'waiting' || !probe.jobId) continue;
      const now = this.now().toISOString();
      const settle = async (state: 'done' | 'failed', note: string, found: unknown) => {
        this.store.setSetting(probeKey(kind), { state, at: now, note, found } satisfies SavedProbe, now);
        await client.deleteJob(probe.jobId!).catch(() => {});
      };
      try {
        const run = (await client.runs(probe.jobId, 5)).find((candidate) => runFinished(candidate.status));
        if (!run) {
          if (probe.at && this.now().getTime() - Date.parse(probe.at) > PROBE_GIVEN_UP_MS) await settle('failed', 'No run finished in time.', null);
          continue;
        }
        const out = stdoutOf(await client.log(run.id, ANSWER_READ_MAX_BYTES));
        if (kind === 'tools') {
          // The tools check always exits cleanly; a failed run means the machine could not run a shell job at all.
          if (run.status !== 'success') { await settle('failed', 'CronLord could not run a shell job on that machine.', null); continue; }
          const found = parseDoctor(out, doctorTools());
          await settle(found.user ? 'done' : 'failed', found.user ? '' : 'The check printed nothing that could be read.', found.user ? found : null);
        } else {
          const models = run.status === 'success' ? parseModels(out) : null;
          if (!models) await settle('failed', run.status === 'success' ? 'That address answered, but not with a list of models.' : 'CronLord could not reach the model server at that address.', null);
          else await settle('done', models.length === 0 ? 'The server answered with no models loaded.' : '', models);
        }
      } catch (error) {
        if (error instanceof CronLordError && error.status === null) return;
      }
    }
  }

  /** Switches one of Annealer's remembered jobs off or on in CronLord. */
  async setPaused(id: string, paused: boolean): Promise<boolean> {
    if (!this.store.job(id)) return false;
    const client = this.client();
    if (!client) throw new AssignRefused('CronLord is not set up.');
    await client.patchJob(id, { enabled: !paused });
    return true;
  }

  /** Re-times a remembered job, using the timezone and hour set on the scheduler page. */
  async setSchedule(id: string, schedule: Schedule): Promise<boolean> {
    if (!this.store.job(id)) return false;
    const client = this.client();
    if (!client) throw new AssignRefused('CronLord is not set up.');
    const prefs = this.prefs();
    await client.patchJob(id, { schedule: scheduleCron(schedule, prefs.dailyHour), timezone: prefs.timezone });
    this.store.setJobSchedule(id, schedule);
    return true;
  }

  /**
   * Removes a job that CronLord files as Annealer's but Annealer does not remember: a leftover question or check, or
   * a job from another data folder. A job Annealer does remember is removed from the Companions panel, not here.
   */
  async removeLeftover(id: string): Promise<boolean> {
    if (!isAnnealerJobId(id) && !/^annealer-check-[a-z]+-[0-9a-f]{8}$/.test(id)) return false;
    if (this.store.job(id) || this.store.asks('waiting').some((ask) => ask.id === id)) return false;
    const client = this.client();
    if (!client) throw new AssignRefused('CronLord is not set up.');
    await client.deleteJob(id);
    return true;
  }
}

import { describe, expect, it } from 'bun:test';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import {
  cleanPrefs, DEFAULT_PREFS, isTimezone, nextStep, NO_PROBE, parseDoctor, parseModels, scheduleCron, SETUP_STEPS, setupDone, type SchedulerState,
} from '../../src/shared/annealer/companions.js';
import { CompanionService } from '../../src/services/annealer/companions.js';
import { CronLordClient, lookNearby, NEARBY_URL } from '../../src/services/annealer/cronlord.js';
import { doctorCommand, doctorTools, PROBE_GIVEN_UP_MS, SchedulerService } from '../../src/services/annealer/scheduler.js';
import { AnnealerStore } from '../../src/services/annealer/store.js';
import { AnnealerRoutes } from '../../src/services/worker/http/routes/AnnealerRoutes.js';

const NOW = '2026-12-02T10:00:00.000Z';

describe('how jobs are timed', () => {
  it('puts daily and weekly jobs at the chosen hour and leaves the others alone', () => {
    expect(scheduleCron('daily', 5)).toBe('7 5 * * *');
    expect(scheduleCron('daily', 22)).toBe('7 22 * * *');
    expect(scheduleCron('weekly', 0)).toBe('7 0 * * 1');
    expect(scheduleCron('hourly', 22)).toBe('7 * * * *');
    expect(scheduleCron('six-hourly', 22)).toBe('7 */6 * * *');
    // Anything that is not an hour falls back; nothing typed can become part of the line.
    for (const bad of [24, -1, 5.5, Number.NaN, '5; rm' as unknown as number]) expect(scheduleCron('daily', bad)).toBe('7 5 * * *');
  });

  it('keeps only settings it can name', () => {
    expect(cleanPrefs(null)).toEqual(DEFAULT_PREFS);
    expect(cleanPrefs({ timezone: 'America/New_York', dailyHour: 22, defaultSchedule: 'weekly', autoCheck: 'minute' })).toEqual({ timezone: 'America/New_York', dailyHour: 22, defaultSchedule: 'weekly', autoCheck: 'minute' });
    expect(cleanPrefs({ timezone: 'Mars/Olympus', dailyHour: 99, defaultSchedule: '* * * * *', autoCheck: 'always' })).toEqual(DEFAULT_PREFS);
    expect(isTimezone('Europe/Berlin')).toBe(true);
    for (const bad of ['', 'UTC; id', '../etc/passwd', 'America/New York', 7, 'x'.repeat(80)]) expect(isTimezone(bad)).toBe(false);
  });
});

describe('what a check printed', () => {
  it('is read line by line, and only for the tools that were asked about', () => {
    const out = ['noise', 'ANNEALER-DOCTOR user cronlord', 'ANNEALER-DOCTOR os Linux x86_64', 'ANNEALER-DOCTOR state ok /var/lib/cronlord/.annealer/rituals',
      'ANNEALER-DOCTOR tool curl yes', 'ANNEALER-DOCTOR tool subfinder no', 'ANNEALER-DOCTOR tool nmap yes', 'ANNEALER-DOCTOR tool claude maybe', 'ANNEALER-DOCTOR launch missiles'].join('\n');
    expect(parseDoctor(out, ['curl', 'subfinder', 'claude'])).toEqual({ user: 'cronlord', os: 'Linux x86_64', stateDir: '/var/lib/cronlord/.annealer/rituals', stateWritable: true, tools: { curl: true, subfinder: false, claude: false } });
    expect(parseDoctor('ANNEALER-DOCTOR state no /root/.annealer/rituals', []).stateWritable).toBe(false);
    expect(parseDoctor('', ['curl'])).toEqual({ user: '', os: '', stateDir: '', stateWritable: false, tools: {} });
  });

  it('lists model names from an OpenAI-compatible answer and nothing else', () => {
    expect(parseModels(JSON.stringify({ object: 'list', data: [{ id: 'qwen2.5-coder:14b' }, { id: 'hermes3:8b' }, { id: 'hermes3:8b' }, { id: 'bad name; rm' }, { id: 7 }, {}] }))).toEqual(['hermes3:8b', 'qwen2.5-coder:14b']);
    expect(parseModels(JSON.stringify({ data: [] }))).toEqual([]);
    expect(parseModels('<html>')).toBeNull();
    expect(parseModels(JSON.stringify({ models: [] }))).toBeNull();
  });

  it('comes from a command that only ever names programs from the shipped rituals', () => {
    expect(doctorTools()).toEqual(['sh', 'curl', 'grep', 'sort', 'comm', 'sha256sum', 'subfinder', 'claude']);
    const command = doctorCommand([...doctorTools(), 'x; rm -rf ~', '$(id)', 'UPPER']);
    expect(command).toContain('for tool in sh curl grep sort comm sha256sum subfinder claude; do');
    expect(command).not.toMatch(/rm -rf|\$\(id\)|UPPER|eval/);
  });
});

const state = (change: Partial<SchedulerState>): SchedulerState => ({
  cronlord: { state: 'not-set-up', url: null, version: null, open: false }, settingsFile: '/data/annealer/cronlord.json', nearby: { found: false, version: null, open: false },
  localModel: false, jobs: [], missing: [], probes: { tools: { ...NO_PROBE }, models: { ...NO_PROBE } }, prefs: DEFAULT_PREFS, ...change,
});
const connected = { state: 'connected' as const, url: 'http://127.0.0.1:7070', version: '0.3.6', open: false };
const toolsOk = { state: 'done' as const, at: NOW, note: '', found: { user: 'u', os: 'Linux', stateDir: '/s', stateWritable: true, tools: {} } };

describe('the setup steps', () => {
  it('are done only from what the worker saw, in order', () => {
    const next = (change: Partial<SchedulerState>, jobs = 0) => nextStep(setupDone(state(change), jobs));
    expect(next({})).toBe('install');
    expect(next({ nearby: { found: true, version: '0.3.6', open: true } })).toBe('secure');
    expect(next({ nearby: { found: true, version: '0.3.6', open: false } })).toBe('connect');
    // Connected, but it would take a request with no token: locking it comes back as the next thing to do.
    expect(next({ cronlord: { ...connected, open: true } })).toBe('secure');
    expect(next({ cronlord: { ...connected, state: 'refused' } })).toBe('connect');
    expect(next({ cronlord: connected })).toBe('tools');
    expect(next({ cronlord: connected, probes: { tools: { ...toolsOk, found: { ...toolsOk.found, stateWritable: false } }, models: { ...NO_PROBE } } })).toBe('tools');
    // A local model is optional: without one the next step is the first job.
    expect(next({ cronlord: connected, probes: { tools: toolsOk, models: { ...NO_PROBE } } })).toBe('first-job');
    expect(next({ cronlord: connected, probes: { tools: toolsOk, models: { ...NO_PROBE } } }, 1)).toBeNull();
    const all = setupDone(state({ cronlord: connected, localModel: true, probes: { tools: toolsOk, models: { state: 'done', at: NOW, note: '', found: ['m'] } } }), 2);
    expect(SETUP_STEPS.every((step) => all[step])).toBe(true);
  });
});

/** A CronLord that exists only in this test. */
function fakeCronLord(localModelUrl: string | null = 'http://127.0.0.1:1234/v1') {
  const calls: { method: string; path: string; body: Record<string, unknown> | null }[] = [];
  const jobs = new Map<string, Record<string, unknown>>();
  const runs = new Map<string, { id: string; job_id: string; status: string; started_at: number; finished_at: number | null }[]>();
  const logs = new Map<string, string>();
  let down = false;
  const fetchImpl = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    calls.push({ method, path: url.pathname, body: typeof init.body === 'string' ? JSON.parse(init.body) : null });
    if (down) throw new Error('connection refused');
    if (url.pathname === '/healthz') return Response.json({ status: 'ok', version: '0.3.6' });
    if ((init.headers as Record<string, string> | undefined)?.Authorization !== 'Bearer t') return Response.json({ error: 'unauthorized' }, { status: 401 });
    if (url.pathname === '/api/jobs' && method === 'GET') return Response.json([...jobs.values()]);
    if (url.pathname === '/api/jobs' && method === 'POST') { const body = JSON.parse(String(init.body)); jobs.set(body.id, body); return Response.json(body, { status: 201 }); }
    if (url.pathname === '/api/runs') return Response.json(runs.get(url.searchParams.get('job_id') ?? '') ?? []);
    const log = /^\/api\/runs\/([^/]+)\/log$/.exec(url.pathname);
    if (log) return new Response(logs.get(log[1]) ?? '');
    const job = /^\/api\/jobs\/([^/]+)(\/run)?$/.exec(url.pathname);
    if (job && method === 'GET') return jobs.has(job[1]) ? Response.json(jobs.get(job[1])) : Response.json({ error: 'not found' }, { status: 404 });
    if (job && method === 'DELETE') return jobs.delete(job[1]) ? Response.json({ deleted: true }) : Response.json({ error: 'not found' }, { status: 404 });
    if (job && method === 'POST') return Response.json({ id: 'r', status: 'queued' }, { status: 202 });
    return Response.json({ error: 'not found' }, { status: 404 });
  };
  const finish = (jobId: string, status: string, stdout: string) => {
    runs.set(jobId, [{ id: `run-${jobId}`, job_id: jobId, status, started_at: 100, finished_at: 101 }]);
    logs.set(`run-${jobId}`, stdout.split('\n').map((line) => `data: t stdout ${line}\n\n`).join(''));
  };
  return { calls, jobs, finish, fetchImpl, setDown: (value: boolean) => { down = value; }, client: new CronLordClient({ url: 'http://cronlord.test:7070', token: 't', localModelUrl }, fetchImpl) };
}

function world(options: { configured?: boolean; localModelUrl?: string | null } = {}) {
  const cronlord = fakeCronLord(options.localModelUrl === undefined ? 'http://127.0.0.1:1234/v1' : options.localModelUrl);
  const store = new AnnealerStore(':memory:');
  let now = new Date(NOW);
  const client = () => (options.configured === false ? null : cronlord.client);
  const nearbyCalls: string[] = [];
  const scheduler = new SchedulerService(store, '/data', client, () => now, async () => { nearbyCalls.push('looked'); return { found: true, version: '0.3.6', open: true }; });
  const companions = new CompanionService(store, client, () => now);
  return { cronlord, store, scheduler, companions, nearbyCalls, at: (iso: string) => { now = new Date(iso); } };
}
const probeJob = (cronlord: ReturnType<typeof fakeCronLord>, kind: string) => [...cronlord.jobs.keys()].find((id) => id.startsWith(`annealer-check-${kind}-`))!;

describe('the scheduler page\'s state', () => {
  it('with nothing set up looks only at this machine\'s default port', async () => {
    const { scheduler, nearbyCalls, cronlord } = world({ configured: false });
    const seen = await scheduler.state();
    expect(seen).toMatchObject({ cronlord: { state: 'not-set-up' }, settingsFile: '/data/annealer/cronlord.json', nearby: { found: true, open: true }, jobs: [], localModel: false });
    expect(nearbyCalls).toEqual(['looked']);
    expect(cronlord.calls).toEqual([]);
    expect(NEARBY_URL).toBe('http://127.0.0.1:7070');
    const asked: string[] = [];
    await lookNearby(async (input) => { asked.push(input); throw new Error('refused'); });
    expect(asked.every((url) => url.startsWith('http://127.0.0.1:7070/'))).toBe(true);
  });

  it('sets Annealer\'s jobs in CronLord beside what it remembers, and leaves everyone else\'s out', async () => {
    const { scheduler, companions, cronlord, store, nearbyCalls } = world();
    const job = await companions.assign({ species: 'moth', ritual: 'subdomain-watch', params: { TARGET: 'example.com' }, schedule: 'daily', branchId: null });
    cronlord.jobs.set('annealer-cinder-hypotheses-0badf00d', { id: 'annealer-cinder-hypotheses-0badf00d', name: 'left behind', category: 'annealer', enabled: false, schedule: '0 0 1 1 *', timezone: 'UTC' });
    cronlord.jobs.set('nightly-backup', { id: 'nightly-backup', name: 'backup', category: 'ops', enabled: true, schedule: '0 2 * * *', timezone: 'UTC' });
    store.saveJob({ id: 'annealer-bolt-endpoint-watch-00000002', species: 'bolt', ritual: 'endpoint-watch', target: 'https://a.example.com/', schedule: 'daily', branchId: null }, NOW);
    const seen = await scheduler.state();
    expect(seen.jobs.map((entry) => [entry.id, entry.known, entry.enabled])).toEqual([[job.id, true, true], ['annealer-cinder-hypotheses-0badf00d', false, false]]);
    expect(seen.missing).toEqual(['annealer-bolt-endpoint-watch-00000002']);
    expect(seen.localModel).toBe(true);
    expect(nearbyCalls).toEqual([]);
  });
});

describe('a one-off check', () => {
  it('runs the tools check once, reads it, removes its job, and never starts it again by itself', async () => {
    const { scheduler, cronlord } = world();
    await scheduler.startProbe('tools');
    const id = probeJob(cronlord, 'tools');
    expect(cronlord.jobs.get(id)).toMatchObject({ kind: 'shell', enabled: false, retry_count: 0, env: {} });
    expect(String(cronlord.jobs.get(id)!.command)).toBe(doctorCommand(doctorTools()));
    // Pressed twice: still one job.
    await scheduler.startProbe('tools');
    expect([...cronlord.jobs.keys()].filter((key) => key.startsWith('annealer-check-')).length).toBe(1);
    // In flight: not listed as one of Annealer's jobs, so it cannot be removed as a leftover.
    expect((await scheduler.state()).jobs).toEqual([]);
    expect((await scheduler.state()).probes.tools.state).toBe('waiting');
    await scheduler.readProbes();
    expect((await scheduler.state()).probes.tools.state).toBe('waiting');
    cronlord.finish(id, 'success', 'ANNEALER-DOCTOR user kd\nANNEALER-DOCTOR os Linux x86_64\nANNEALER-DOCTOR state ok /home/kd/.annealer/rituals\nANNEALER-DOCTOR tool curl yes\nANNEALER-DOCTOR tool subfinder no');
    await scheduler.readProbes();
    const probe = (await scheduler.state()).probes.tools;
    expect(probe).toMatchObject({ state: 'done', found: { user: 'kd', stateWritable: true, tools: { curl: true, subfinder: false } } });
    expect(cronlord.jobs.size).toBe(0);
    cronlord.calls.length = 0;
    await scheduler.readProbes();
    expect(cronlord.calls).toEqual([]);
  });

  it('lists a local server\'s models through CronLord, and says plainly when it cannot', async () => {
    const { scheduler, cronlord, at } = world();
    await scheduler.startProbe('models');
    const id = probeJob(cronlord, 'models');
    expect(cronlord.jobs.get(id)).toMatchObject({ kind: 'http', enabled: false });
    expect(JSON.parse(String(cronlord.jobs.get(id)!.command))).toEqual({ method: 'GET', url: 'http://127.0.0.1:1234/v1/models', headers: { Accept: 'application/json' }, expect_status: 200, follow: false });
    cronlord.finish(id, 'success', JSON.stringify({ data: [{ id: 'hermes3:8b' }, { id: 'qwen2.5-coder:14b' }] }, null, 2));
    await scheduler.readProbes();
    expect((await scheduler.state()).probes.models).toMatchObject({ state: 'done', found: ['hermes3:8b', 'qwen2.5-coder:14b'] });

    await scheduler.startProbe('models');
    cronlord.finish(probeJob(cronlord, 'models'), 'fail', 'connection refused');
    await scheduler.readProbes();
    expect((await scheduler.state()).probes.models).toMatchObject({ state: 'failed', found: null, note: 'CronLord could not reach the model server at that address.' });

    await scheduler.startProbe('models');
    cronlord.finish(probeJob(cronlord, 'models'), 'success', '<html>It works!</html>');
    await scheduler.readProbes();
    expect((await scheduler.state()).probes.models.note).toContain('not with a list of models');

    // No answer in time: given up on, its job removed, and nothing run to replace it.
    await scheduler.startProbe('models');
    at(new Date(Date.parse(NOW) + PROBE_GIVEN_UP_MS + 1000).toISOString());
    await scheduler.readProbes();
    expect((await scheduler.state()).probes.models).toMatchObject({ state: 'failed', note: 'No run finished in time.' });
    expect(cronlord.jobs.size).toBe(0);
  });

  it('is refused with nothing to run it, or no address to ask', async () => {
    await expect(world({ configured: false }).scheduler.startProbe('tools')).rejects.toThrow('not set up');
    const none = world({ localModelUrl: null });
    await expect(none.scheduler.startProbe('models')).rejects.toThrow('no address for a local model');
    expect(none.cronlord.calls).toEqual([]);
  });
});

describe('managing a job', () => {
  it('pauses and re-times a job by sending CronLord its own copy back, command untouched', async () => {
    const { scheduler, companions, cronlord, store } = world();
    scheduler.savePrefs({ timezone: 'America/New_York', dailyHour: 22 });
    const job = await companions.assign({ species: 'moth', ritual: 'subdomain-watch', params: { TARGET: 'example.com' }, schedule: 'daily', branchId: null });
    // A new job is timed the way the page says.
    expect(cronlord.jobs.get(job.id)).toMatchObject({ schedule: '7 22 * * *', timezone: 'America/New_York', enabled: true });
    const command = cronlord.jobs.get(job.id)!.command;
    // CronLord's copy has been edited by hand since; that edit survives a pause.
    cronlord.jobs.set(job.id, { ...cronlord.jobs.get(job.id)!, webhook_url: 'https://hooks.example.net/x' });
    expect(await scheduler.setPaused(job.id, true)).toBe(true);
    expect(cronlord.jobs.get(job.id)).toMatchObject({ enabled: false, command, webhook_url: 'https://hooks.example.net/x', env: { TARGET: 'example.com', ANNEALER_JOB: job.id } });
    expect(await scheduler.setPaused(job.id, false)).toBe(true);
    expect(await scheduler.setSchedule(job.id, 'weekly')).toBe(true);
    expect(cronlord.jobs.get(job.id)).toMatchObject({ enabled: true, schedule: '7 22 * * 1', timezone: 'America/New_York', command });
    expect(store.job(job.id)?.schedule).toBe('weekly');
    expect(await scheduler.setPaused('annealer-moth-subdomain-watch-ffffffff', true)).toBe(false);
  });

  it('removes only leftovers: never a job it remembers, a question in flight, or someone else\'s job', async () => {
    const { scheduler, companions, cronlord, store } = world();
    const job = await companions.assign({ species: 'moth', ritual: 'subdomain-watch', params: { TARGET: 'example.com' }, schedule: 'daily', branchId: null });
    cronlord.jobs.set('annealer-cinder-hypotheses-0badf00d', { id: 'annealer-cinder-hypotheses-0badf00d' });
    cronlord.jobs.set('annealer-check-tools-0badf00d', { id: 'annealer-check-tools-0badf00d' });
    cronlord.jobs.set('nightly-backup', { id: 'nightly-backup' });
    store.addAsk({ id: 'annealer-rime-challenge-0000abcd', species: 'rime', ritual: 'challenge', target: 'example.com', engine: 'local', sources: [] }, NOW);
    cronlord.jobs.set('annealer-rime-challenge-0000abcd', { id: 'annealer-rime-challenge-0000abcd' });
    expect(await scheduler.removeLeftover(job.id)).toBe(false);
    expect(await scheduler.removeLeftover('annealer-rime-challenge-0000abcd')).toBe(false);
    expect(await scheduler.removeLeftover('nightly-backup')).toBe(false);
    expect(await scheduler.removeLeftover('annealer-check-tools-0badf00d/../../jobs/nightly-backup')).toBe(false);
    expect(await scheduler.removeLeftover('annealer-cinder-hypotheses-0badf00d')).toBe(true);
    expect(await scheduler.removeLeftover('annealer-check-tools-0badf00d')).toBe(true);
    expect([...cronlord.jobs.keys()].sort()).toEqual([job.id, 'annealer-rime-challenge-0000abcd', 'nightly-backup'].sort());
  });
});

describe('the scheduler routes', () => {
  it('answer the worker\'s own page and refuse every other', async () => {
    const { scheduler, companions, cronlord, store } = world();
    const app = express();
    app.use(express.json());
    new AnnealerRoutes(() => '/data', { store, companions, scheduler }).setupRoutes(app);
    const server = await new Promise<Server>((resolve) => { const started = app.listen(0, '127.0.0.1', () => resolve(started)); });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const send = (path: string, method: string, body?: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    try {
      const seen = await (await send('/api/annealer/scheduler', 'GET')).json() as SchedulerState & { token?: unknown };
      expect(seen.cronlord.state).toBe('connected');
      // The token is the worker's alone.
      expect(JSON.stringify(seen)).not.toContain('"t"');
      expect(seen.token).toBeUndefined();

      expect((await send('/api/annealer/scheduler/prefs', 'POST', { timezone: 'Europe/Berlin', dailyHour: 3, autoCheck: 'minute', url: 'http://evil.example' })).status).toBe(200);
      expect(scheduler.prefs()).toEqual({ timezone: 'Europe/Berlin', dailyHour: 3, defaultSchedule: 'daily', autoCheck: 'minute' });

      expect((await send('/api/annealer/scheduler/probes/tools', 'POST')).status).toBe(202);
      expect((await send('/api/annealer/scheduler/probes/everything', 'POST')).status).toBe(404);
      cronlord.finish(probeJob(cronlord, 'tools'), 'success', 'ANNEALER-DOCTOR user kd\nANNEALER-DOCTOR state ok /s');
      const checked = await (await send('/api/annealer/scheduler/check', 'POST')).json() as SchedulerState;
      expect(checked.probes.tools.state).toBe('done');

      const job = await companions.assign({ species: 'moth', ritual: 'subdomain-watch', params: { TARGET: 'example.com' }, schedule: 'daily', branchId: null });
      expect((await send(`/api/annealer/jobs/${job.id}/pause`, 'POST', { paused: true })).status).toBe(200);
      expect(cronlord.jobs.get(job.id)?.enabled).toBe(false);
      expect((await send(`/api/annealer/jobs/${job.id}/pause`, 'POST', { paused: 'yes' })).status).toBe(400);
      expect((await send(`/api/annealer/jobs/${job.id}/schedule`, 'POST', { schedule: '* * * * *' })).status).toBe(400);
      expect((await send(`/api/annealer/jobs/${job.id}/schedule`, 'POST', { schedule: 'hourly' })).status).toBe(200);
      expect((await send('/api/annealer/jobs/nightly-backup/pause', 'POST', { paused: true })).status).toBe(404);
      expect((await send(`/api/annealer/scheduler/leftovers/${job.id}`, 'DELETE')).status).toBe(404);

      for (const origin of ['https://example.com', 'http://localhost:5173']) {
        expect((await send('/api/annealer/scheduler', 'GET', undefined, { Origin: origin })).status).toBe(403);
        expect((await send('/api/annealer/scheduler/probes/tools', 'POST', undefined, { Origin: origin })).status).toBe(403);
        expect((await send('/api/annealer/scheduler/prefs', 'POST', { dailyHour: 1 }, { Origin: origin })).status).toBe(403);
        expect((await send(`/api/annealer/jobs/${job.id}/pause`, 'POST', { paused: false }, { Origin: origin })).status).toBe(403);
      }
      expect(scheduler.prefs().dailyHour).toBe(3);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

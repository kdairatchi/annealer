// The CronLord page: set it up step by step, see what it holds of Annealer's, and choose how jobs are timed.
//
// Every step is done or not from what the worker can see; none is ticked by hand. The commands are for you to run in
// a terminal: the page installs nothing, and it never holds CronLord's token or tells the worker where CronLord is.
import { useEffect, useState } from 'react'
import { ArrowRightIcon, CheckIcon, ChevronDownIcon, CopyIcon, ExternalLinkIcon, PlayIcon, RefreshCwIcon, ShieldAlertIcon, Trash2Icon, XIcon } from 'lucide-react'
import { interpolate, useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { creatureName, shortTime } from '@/companion/companion-words'
import { askWorker, loadCompanions, patchCompanions, useCompanions, useCompanionSource, COMPANION_LOAD_NOTE } from '@/companion/use-companions'
import { loadScheduler, takeScheduler, useAutoCheck, useScheduler } from '@/companion/use-scheduler'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { toCompanionState } from '@/growth/companions'
import {
  connectCommand, DEFAULT_CRONLORD_URL, DEFAULT_MODEL_URL, INSTALL_METHOD_LABEL, INSTALL_METHOD_NOTE, INSTALL_METHODS, installCommands, isInstallMethod, isLoopback, secureCommands,
  TOKEN_FILE, TOOL_USE, upgradeCommands, type InstallMethod,
} from '@/growth/scheduler'
import {
  AUTO_CHECK_LABEL, AUTO_CHECKS, CRONLORD_STATE_LABEL, isTimezone, nextStep, PROBE_STATE_LABEL, SCHEDULE_LABEL, SCHEDULES, SETUP_STEP_LABEL, SETUP_STEPS, setupDone, stepOptional,
  type CompanionState, type CronLordState, type ProbeKind, type SchedulePrefs, type SchedulerState, type SetupStep,
} from '../../../../shared/annealer/companions.ts'

const METHOD_KEY = 'annealer:scheduler:method'
const PROBE_CHECK_MS = 2000
const CRONLORD_TONE: Record<CronLordState, string> = {
  connected: 'border-shipped-foreground/40 text-shipped-foreground', 'not-set-up': 'border-border text-muted-foreground',
  unreachable: 'border-attention-foreground/50 text-attention-foreground', refused: 'border-attention-foreground/50 text-attention-foreground',
}
type Say = (text: string, failed?: boolean) => void

/** A command to run in a terminal, with a button that copies it. */
function Command({ text, label }: { text: string; label: string }) {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); window.setTimeout(() => setCopied(false), 1600) } catch { setCopied(false) }
  }
  return (
    <div className="relative">
      <pre aria-label={label} tabIndex={0} className="overflow-x-auto rounded-lg border border-border/70 bg-background p-3 pr-20 font-mono text-[11px] leading-relaxed whitespace-pre">{text}</pre>
      <Button size="xs" variant="outline" className="absolute top-2 right-2" onClick={() => void copy()}>{copied ? <CheckIcon /> : <CopyIcon />}{t(copied ? 'Copied' : 'Copy')}</Button>
    </div>
  )
}

function Segments<T extends string>({ label, options, value, labels, disabled, onPick }: { label: string; options: readonly T[]; value: T; labels: Record<T, string>; disabled?: boolean; onPick: (option: T) => void }) {
  const { t } = useI18n()
  return (
    <fieldset className="space-y-1">
      <legend className="text-xs font-medium">{label}</legend>
      <div className="flex w-fit max-w-full flex-wrap rounded-[10px] border border-control-edge p-0.5">
        {options.map((option) => <Button key={option} type="button" size="xs" variant={value === option ? 'default' : 'ghost'} aria-pressed={value === option} disabled={disabled} onClick={() => onPick(option)}>{t(labels[option])}</Button>)}
      </div>
    </fieldset>
  )
}

/** What one step says about itself in a line, from what the worker saw. */
function stepNote(step: SetupStep, state: SchedulerState, jobs: number, t: (text: string) => string): string {
  const { cronlord, nearby, probes } = state
  const connected = cronlord.state === 'connected'
  const version = cronlord.version ?? nearby.version
  if (step === 'install') return connected || cronlord.state === 'refused' ? interpolate(t('CronLord {version} is answering.'), { version: version ?? '' }) : nearby.found ? interpolate(t('CronLord {version} is answering on this machine’s default port.'), { version: version ?? '' }) : t('Nothing answers as CronLord on this machine’s default port yet.')
  if (step === 'secure') return (connected ? cronlord.open : nearby.open) ? t('It takes requests that carry no token. Anything that can reach it can make it run a command.') : connected || cronlord.state === 'refused' || nearby.found ? t('It refuses a request that carries no token.') : t('Waiting for CronLord.')
  if (step === 'connect') return connected ? interpolate(t('The worker reaches it at {url}.'), { url: cronlord.url ?? '' }) : cronlord.state === 'refused' ? t('The worker’s settings file has a token CronLord does not accept.') : cronlord.state === 'unreachable' ? interpolate(t('The worker’s settings point at {url}, and nothing answers there.'), { url: cronlord.url ?? '' }) : t('The worker has no settings file for CronLord yet.')
  if (step === 'tools') {
    if (probes.tools.state !== 'done' || !probes.tools.found) return probes.tools.note || t(PROBE_STATE_LABEL[probes.tools.state])
    const missing = Object.entries(probes.tools.found.tools).filter(([, there]) => !there).map(([name]) => name)
    return !probes.tools.found.stateWritable ? t('Jobs cannot write where rituals keep their state.') : missing.length === 0 ? t('Everything a ritual needs is there.') : interpolate(t('Missing: {tools}.'), { tools: missing.join(', ') })
  }
  if (step === 'model') return !state.localModel ? t('Optional. The worker has no address for a model server.') : probes.models.state === 'done' ? interpolate(t(probes.models.found?.length === 1 ? '{count} model offered.' : '{count} models offered.'), { count: probes.models.found?.length ?? 0 }) : probes.models.note || t(PROBE_STATE_LABEL[probes.models.state])
  return jobs === 0 ? t('No creature has a job yet.') : interpolate(t(jobs === 1 ? '{count} job given.' : '{count} jobs given.'), { count: jobs })
}

function StepBody({ step, state, companions, method, setMethod, readOnly, say, onOpenGrove, keepOpen }: {
  step: SetupStep; state: SchedulerState; companions: CompanionState; method: InstallMethod; setMethod: (method: InstallMethod) => void; readOnly: boolean; say: Say; onOpenGrove: () => void
  /** Called when you act in a step, so its result stays in view after the step is done. */
  keepOpen: () => void
}) {
  const { t } = useI18n()
  const [address, setAddress] = useState(state.cronlord.url ?? DEFAULT_CRONLORD_URL)
  const [modelAddress, setModelAddress] = useState(DEFAULT_MODEL_URL)
  const [busy, setBusy] = useState<ProbeKind | null>(null)
  const [model, setModel] = useState<string | null>(null)
  const connected = state.cronlord.state === 'connected'
  const probe = async (kind: ProbeKind) => {
    keepOpen()
    setBusy(kind)
    const answer = await askWorker(`/api/annealer/scheduler/probes/${kind}`, 'POST')
    setBusy(null)
    if (answer.ok) takeScheduler(answer.body)
    else say(answer.message, true)
  }
  const giveModel = async (species: CompanionState['rituals'][number]['owner'], name: string) => {
    const answer = await askWorker(`/api/annealer/souls/${species}`, 'POST', { ...companions.souls[species], engine: 'local', model: name })
    if (!answer.ok) { say(answer.message, true); return }
    patchCompanions({ souls: toCompanionState({ souls: answer.body.souls }).souls })
    say(interpolate(t('{name} now thinks with {model}.'), { name: creatureName(companions, species, t), model: name }))
  }

  if (step === 'install') {
    return (
      <div className="space-y-3">
        <Segments label={t('How will you run it?')} options={INSTALL_METHODS} value={method} labels={INSTALL_METHOD_LABEL} onPick={setMethod} />
        <p className="text-xs text-muted-foreground">{t(INSTALL_METHOD_NOTE[method])}</p>
        <Command text={installCommands(method)} label={t('Install commands')} />
        {method === 'service' && <p className="text-xs text-muted-foreground">{t('If the service exits at start saying it cannot find its migrations, that release was built with a path only its container has. Use one of the other two ways until a release fixes it.')}</p>}
        <p className="text-xs text-muted-foreground">{t('These are CronLord’s own install steps. It is started in the next step, with a token.')} <a className="underline underline-offset-2" href="https://github.com/kdairatchi/CronLord#readme" target="_blank" rel="noreferrer">{t('CronLord’s readme')}</a></p>
      </div>
    )
  }
  if (step === 'secure') {
    return (
      <div className="space-y-3">
        <p className="text-xs text-muted-foreground">{interpolate(t('This makes a token once, keeps it in {file} where only you can read it, and starts CronLord with it, listening on this machine only. The token is never shown here; every command reads it from that file.'), { file: TOKEN_FILE })}</p>
        <Command text={secureCommands(method)} label={t('Commands to lock and start CronLord')} />
        <p className="flex items-start gap-2 text-xs text-muted-foreground"><ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0" />{t('The token locks CronLord’s API. Its own web pages are not locked by it, so keep CronLord on this machine or behind something that asks who you are.')}</p>
      </div>
    )
  }
  if (step === 'connect') {
    const command = connectCommand(state.settingsFile, address, null)
    return (
      <div className="space-y-3">
        <div className="max-w-md space-y-1">
          <Label htmlFor="cronlord-address" className="text-xs">{t('Where CronLord is')}</Label>
          <Input id="cronlord-address" value={address} autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={300} onChange={(event) => setAddress(event.target.value)} />
        </div>
        {command ? <Command text={command} label={t('Command to write the worker’s settings')} /> : <p className="text-sm text-attention-foreground">{t('Enter a full http or https address, such as http://127.0.0.1:7070.')}</p>}
        <p className="text-xs text-muted-foreground">{t('The address above only fills in the command. The worker reads the file the command writes; this page cannot point it anywhere.')} {command && !isLoopback(address) && <span className="text-attention-foreground">{t('That is another machine: use https or a private network address, or the token crosses the network in the clear. You will be asked for the token at a hidden prompt.')}</span>}</p>
        {!readOnly && <Button size="sm" variant="outline" onClick={() => void loadScheduler().then((answer) => { if (!answer.ok) say(answer.message, true) })}><RefreshCwIcon />{t('I ran it. Check again')}</Button>}
      </div>
    )
  }
  if (step === 'tools') {
    const found = state.probes.tools.found
    return (
      <div className="space-y-3">
        <p className="text-xs text-muted-foreground">{t('Runs one small job on the machine that runs CronLord, as the account it uses, and reports which programs the rituals need are there. It reads nothing else and is removed once it is read.')}</p>
        {!readOnly && <Button size="sm" busy={busy === 'tools' || state.probes.tools.state === 'waiting'} disabled={!connected || state.probes.tools.state === 'waiting'} onClick={() => void probe('tools')}><PlayIcon />{t(state.probes.tools.state === 'never' ? 'Run the check' : 'Run it again')}</Button>}
        {found && (
          <div className="space-y-2">
            <p className="flex flex-wrap gap-x-4 text-xs text-muted-foreground"><span>{interpolate(t('Runs as {user}'), { user: found.user || '?' })}</span><span>{found.os}</span>{shortTime(state.probes.tools.at) && <span>{shortTime(state.probes.tools.at)}</span>}</p>
            <ul className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
              <li className="flex items-start gap-2 text-sm sm:col-span-2">{found.stateWritable ? <CheckIcon className="mt-0.5 size-4 shrink-0 text-shipped-foreground" /> : <XIcon className="mt-0.5 size-4 shrink-0 text-attention-foreground" />}<span><span className="font-mono text-xs break-all">{found.stateDir}</span> <span className="text-xs text-muted-foreground">{t(found.stateWritable ? 'where rituals remember what they saw last time' : 'cannot be written, so no ritual can remember what it saw last time')}</span></span></li>
              {Object.entries(found.tools).map(([name, there]) => (
                <li key={name} className="flex items-start gap-2 text-sm">{there ? <CheckIcon className="mt-0.5 size-4 shrink-0 text-shipped-foreground" /> : <XIcon className="mt-0.5 size-4 shrink-0 text-attention-foreground" />}<span><span className="font-mono text-xs">{name}</span> <span className="text-xs text-muted-foreground">{t(there ? 'for' : 'missing, needed for')} {t(TOOL_USE[name] ?? 'a ritual')}</span></span></li>
              ))}
            </ul>
          </div>
        )}
        {state.probes.tools.state === 'failed' && <p className="text-sm text-attention-foreground">{state.probes.tools.note}</p>}
      </div>
    )
  }
  if (step === 'model') {
    const command = connectCommand(state.settingsFile, state.cronlord.url ?? address, modelAddress)
    const models = state.probes.models.found ?? []
    const thinkers = [...new Set(companions.rituals.filter((ritual) => ritual.runner === 'model').map((ritual) => ritual.owner))]
    return (
      <div className="space-y-3">
        <p className="text-xs text-muted-foreground">{t('Optional. LM Studio, Ollama or any OpenAI-compatible server lets a creature answer questions for free. CronLord makes the call, so give the address as the machine that runs CronLord reaches it.')}</p>
        <div className="max-w-md space-y-1">
          <Label htmlFor="model-address" className="text-xs">{t('The model server, ending in /v1')}</Label>
          <Input id="model-address" value={modelAddress} autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={300} onChange={(event) => setModelAddress(event.target.value)} />
        </div>
        {command ? <Command text={command} label={t('Command to add the model server to the worker’s settings')} /> : <p className="text-sm text-attention-foreground">{t('Enter a full http or https address, such as http://127.0.0.1:1234/v1.')}</p>}
        {!readOnly && (
          <div className="flex flex-wrap gap-1.5">
            <Button size="sm" variant="outline" onClick={() => { keepOpen(); void loadScheduler() }}><RefreshCwIcon />{t('I ran it. Check again')}</Button>
            <Button size="sm" busy={busy === 'models' || state.probes.models.state === 'waiting'} disabled={!connected || !state.localModel || state.probes.models.state === 'waiting'} onClick={() => void probe('models')}><PlayIcon />{t('List its models')}</Button>
          </div>
        )}
        {state.probes.models.state === 'failed' && <p className="text-sm text-attention-foreground">{state.probes.models.note}</p>}
        {state.probes.models.state === 'done' && models.length === 0 && <p className="text-sm text-muted-foreground">{t('The server answered, with no models loaded. Load one there and list again.')}</p>}
        {models.length > 0 && (
          <div className="space-y-2">
            <fieldset className="space-y-1">
              <legend className="text-xs font-medium">{t('Pick a model, then the creature that should think with it')}</legend>
              <div className="flex flex-wrap gap-1.5">{models.map((name) => <Button key={name} size="xs" variant={model === name ? 'default' : 'outline'} aria-pressed={model === name} onClick={() => setModel(model === name ? null : name)}><span className="font-mono">{name}</span></Button>)}</div>
            </fieldset>
            {model && !readOnly && (
              <div className="flex flex-wrap items-center gap-1.5">
                {thinkers.map((species) => {
                  const has = companions.souls[species].engine === 'local' && companions.souls[species].model === model
                  return <Button key={species} size="xs" variant="outline" disabled={has} onClick={() => void giveModel(species, model)}>{has && <CheckIcon />}{creatureName(companions, species, t)}</Button>
                })}
              </div>
            )}
          </div>
        )}
      </div>
    )
  }
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">{t('Jobs are given in the Grove, on the Companions panel: pick Moth, Bolt or Weevil, name a target, and it is scheduled here.')}</p>
      <Button size="sm" onClick={onOpenGrove}>{t('Open the Grove')}<ArrowRightIcon /></Button>
    </div>
  )
}

function Wizard({ state, companions, readOnly, say, onOpenGrove }: { state: SchedulerState; companions: CompanionState; readOnly: boolean; say: Say; onOpenGrove: () => void }) {
  const { t } = useI18n()
  const done = setupDone(state, companions.jobs.length)
  const next = nextStep(done)
  const [opened, setOpened] = useState<SetupStep | null | undefined>(undefined)
  // Until you open a step yourself, the one to do next is open.
  const open = opened === undefined ? next : opened
  const [method, setMethodState] = useState<InstallMethod>(() => { try { const saved = localStorage.getItem(METHOD_KEY); return isInstallMethod(saved) ? saved : 'yourself' } catch { return 'yourself' } })
  const setMethod = (picked: InstallMethod) => { setMethodState(picked); try { localStorage.setItem(METHOD_KEY, picked) } catch { /* Remembered for this visit only. */ } }
  const finished = SETUP_STEPS.filter((step) => done[step]).length
  return (
    <section aria-labelledby="setup-heading" className="rounded-xl border bg-card/70 p-4 md:p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="setup-heading" className="section-label">{t('Set it up')}</h2>
        <p className="text-xs text-muted-foreground tabular-nums">{interpolate(t('{done} of {total} done'), { done: finished, total: SETUP_STEPS.length })}{next === null && ` · ${t('nothing left that has to be done')}`}</p>
      </div>
      <ol className="mt-3 divide-y border-t">
        {SETUP_STEPS.map((step, index) => {
          const isOpen = open === step
          return (
            <li key={step} className="py-3">
              <Button variant="bare" aria-expanded={isOpen} aria-controls={`step-${step}`} onClick={() => setOpened(isOpen ? null : step)} className="flex w-full items-start gap-3 text-left font-normal whitespace-normal">
                <span aria-hidden="true" className={cn('mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border font-mono text-[11px]', done[step] ? 'border-shipped-foreground/50 bg-shipped-foreground/15 text-shipped-foreground' : step === next ? 'border-primary text-primary' : 'border-border text-muted-foreground')}>{done[step] ? <CheckIcon className="size-3.5" /> : index + 1}</span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-baseline gap-x-2"><span className="font-medium">{t(SETUP_STEP_LABEL[step])}</span>
                    <span className="text-[11px] text-muted-foreground">{done[step] ? t('Done') : step === next ? t('Next') : stepOptional(step) ? t('Optional') : t('Later')}</span></span>
                  <span className={cn('block text-xs', !done[step] && step === 'secure' && (state.cronlord.open || state.nearby.open) ? 'text-attention-foreground' : 'text-muted-foreground')}>{stepNote(step, state, companions.jobs.length, t)}</span>
                </span>
                <ChevronDownIcon className={cn('mt-1 size-4 shrink-0 text-muted-foreground transition-transform', isOpen && 'rotate-180')} />
              </Button>
              {isOpen && <div id={`step-${step}`} className="mt-3 pl-9"><StepBody step={step} state={state} companions={companions} method={method} setMethod={setMethod} readOnly={readOnly} say={say} onOpenGrove={onOpenGrove} keepOpen={() => setOpened(step)} /></div>}
            </li>
          )
        })}
      </ol>
    </section>
  )
}

function Jobs({ state, companions, readOnly, say }: { state: SchedulerState; companions: CompanionState; readOnly: boolean; say: Say }) {
  const { t } = useI18n()
  const [busy, setBusy] = useState<string | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const act = async (id: string, path: string, method: 'POST' | 'DELETE', body?: unknown, done?: string) => {
    setBusy(id)
    const answer = await askWorker(path, method, body)
    setBusy(null); setRemoving(null)
    if (!answer.ok) { say(answer.message, true); return }
    if (answer.body.state) takeScheduler(answer.body.state); else if (answer.body.cronlord) takeScheduler(answer.body)
    void loadCompanions()
    if (done) say(done)
  }
  const known = state.jobs.filter((job) => job.known)
  const leftovers = state.jobs.filter((job) => !job.known)
  return (
    <section aria-labelledby="jobs-heading" className="space-y-3 rounded-xl border bg-card/70 p-4 md:p-5">
      <div>
        <h2 id="jobs-heading" className="section-label">{t('Annealer’s jobs in CronLord')} · {known.length}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{t('What CronLord holds for your creatures, as CronLord reports it. Switching one off keeps it and its history; it just stops firing.')}</p>
      </div>
      {known.length === 0 ? <p className="text-sm text-muted-foreground">{t('No jobs yet.')}</p> : (
        <ul className="divide-y border-t">
          {known.map((job) => {
            const mine = companions.jobs.find((entry) => entry.id === job.id)
            const last = mine?.recent[0]
            return (
              <li key={job.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5">
                <div className="min-w-0 flex-1 basis-64">
                  <p className={cn('text-sm break-all', !job.enabled && 'text-muted-foreground')}>{job.name}</p>
                  <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                    {mine && <span>{creatureName(companions, mine.species, t)}</span>}
                    <span className="font-mono">{job.schedule}</span><span>{job.timezone}</span>
                    {!job.enabled && <span className="text-attention-foreground">{t('Paused')}</span>}
                    {last && shortTime(last.at) && <span>{interpolate(t('last run {when}'), { when: shortTime(last.at) ?? '' })}</span>}
                  </p>
                </div>
                {!readOnly && mine && (
                  <div className="flex flex-wrap rounded-[10px] border border-control-edge p-0.5" role="group" aria-label={interpolate(t('How often {name} runs'), { name: job.name })}>
                    {SCHEDULES.map((option) => <Button key={option} size="xs" variant={mine.schedule === option ? 'default' : 'ghost'} aria-pressed={mine.schedule === option} disabled={busy === job.id} onClick={() => void act(job.id, `/api/annealer/jobs/${encodeURIComponent(job.id)}/schedule`, 'POST', { schedule: option })}>{t(SCHEDULE_LABEL[option])}</Button>)}
                  </div>
                )}
                {!readOnly && (
                  <span className="flex items-center gap-2">
                    <Switch size="sm" checked={job.enabled} disabled={busy === job.id} aria-label={interpolate(t('{name} is switched on'), { name: job.name })} onCheckedChange={(on) => void act(job.id, `/api/annealer/jobs/${encodeURIComponent(job.id)}/pause`, 'POST', { paused: !on })} />
                    <Button size="xs" variant="outline" disabled={busy === job.id} onClick={() => void act(job.id, `/api/annealer/jobs/${encodeURIComponent(job.id)}/run`, 'POST', undefined, t('Started. Its leads appear in the Grove once the run is read.'))}><PlayIcon />{t('Run now')}</Button>
                  </span>
                )}
                {state.cronlord.url && <a className="inline-flex items-center gap-1 text-xs underline underline-offset-2" href={`${state.cronlord.url}/jobs/${encodeURIComponent(job.id)}`} target="_blank" rel="noreferrer">{t('In CronLord')}<ExternalLinkIcon className="size-3" /></a>}
              </li>
            )
          })}
        </ul>
      )}
      {state.missing.length > 0 && <p className="text-sm text-attention-foreground">{interpolate(t(state.missing.length === 1 ? 'CronLord no longer has {count} job Annealer remembers. Remove it on the Grove’s Companions panel, or give it again there.' : 'CronLord no longer has {count} jobs Annealer remembers. Remove them on the Grove’s Companions panel, or give them again there.'), { count: state.missing.length })}</p>}
      {leftovers.length > 0 && (
        <div>
          <p className="section-label pb-1">{t('Leftovers')} · {leftovers.length}</p>
          <p className="pb-1 text-xs text-muted-foreground">{t('Jobs CronLord files as Annealer’s that this worker does not remember: a question or check that was never read, or a job from another data folder. They are switched off unless you switched them on.')}</p>
          <ul className="divide-y border-t">
            {leftovers.map((job) => (
              <li key={job.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2">
                <p className="min-w-0 flex-1 basis-64 text-sm break-all">{job.name || job.id} <span className="font-mono text-xs text-muted-foreground">{job.id}</span>{job.enabled && <span className="text-xs text-attention-foreground"> · {t('switched on')}</span>}</p>
                {!readOnly && (removing === job.id ? (
                  <span className="flex gap-1.5">
                    <Button size="xs" variant="destructive" busy={busy === job.id} onClick={() => void act(job.id, `/api/annealer/scheduler/leftovers/${encodeURIComponent(job.id)}`, 'DELETE', undefined, t('Removed from CronLord.'))}>{t('Remove it')}</Button>
                    <Button size="xs" variant="ghost" onClick={() => setRemoving(null)}>{t('Keep')}</Button>
                  </span>
                ) : <Button size="icon-sm" variant="ghost" aria-label={interpolate(t('Remove the leftover job {id}'), { id: job.id })} onClick={() => setRemoving(job.id)}><Trash2Icon /></Button>)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

const HOURS = Array.from({ length: 24 }, (_, hour) => hour)
const hourLabel = (hour: number) => `${String(hour).padStart(2, '0')}:07`

function Timing({ prefs, readOnly, say }: { prefs: SchedulePrefs; readOnly: boolean; say: Say }) {
  const { t } = useI18n()
  const [zone, setZone] = useState(prefs.timezone)
  const here = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone } catch { return 'UTC' } })()
  const save = async (change: Partial<SchedulePrefs>) => {
    const answer = await askWorker('/api/annealer/scheduler/prefs', 'POST', { ...prefs, ...change })
    if (!answer.ok) { say(answer.message, true); return }
    await loadScheduler()
  }
  const zoneOk = isTimezone(zone.trim())
  return (
    <section aria-labelledby="timing-heading" className="space-y-4 rounded-xl border bg-card/70 p-4 md:p-5">
      <div>
        <h2 id="timing-heading" className="section-label">{t('How jobs are timed')}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{t('Used for every job given from now on. To re-time a job you already gave, pick its schedule again above.')}</p>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <form className="space-y-1" onSubmit={(event) => { event.preventDefault(); if (zoneOk && !readOnly) void save({ timezone: zone.trim() }) }}>
          <Label htmlFor="prefs-zone" className="text-xs">{t('Timezone')}</Label>
          <div className="flex flex-wrap gap-1.5">
            <Input id="prefs-zone" value={zone} className="max-w-56" autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={64} disabled={readOnly} onChange={(event) => setZone(event.target.value)} />
            {!readOnly && <Button type="submit" size="sm" variant="outline" disabled={!zoneOk || zone.trim() === prefs.timezone}>{t('Save')}</Button>}
            {!readOnly && here !== prefs.timezone && <Button type="button" size="sm" variant="ghost" onClick={() => { setZone(here); void save({ timezone: here }) }}>{interpolate(t('Use {zone}'), { zone: here })}</Button>}
          </div>
          {!zoneOk && <p className="text-xs text-attention-foreground">{t('That is not a timezone name, such as America/New_York.')}</p>}
        </form>
        <fieldset className="space-y-1">
          <legend className="text-xs font-medium">{t('Daily and weekly jobs run at')}</legend>
          <div className="flex flex-wrap gap-1">
            {HOURS.map((hour) => <Button key={hour} type="button" size="xs" className="font-mono tabular-nums" variant={prefs.dailyHour === hour ? 'default' : 'ghost'} aria-pressed={prefs.dailyHour === hour} disabled={readOnly} onClick={() => void save({ dailyHour: hour })}>{hourLabel(hour)}</Button>)}
          </div>
          <p className="text-[11px] text-muted-foreground">{t('Seven past the hour, so jobs do not land with everything else that runs on the hour. Weekly jobs run on Monday.')}</p>
        </fieldset>
        <Segments label={t('A new job starts as')} options={SCHEDULES} value={prefs.defaultSchedule} labels={SCHEDULE_LABEL} disabled={readOnly} onPick={(defaultSchedule) => void save({ defaultSchedule })} />
        <div className="space-y-1">
          <Segments label={t('Read new runs while a page with leads is open')} options={AUTO_CHECKS} value={prefs.autoCheck} labels={AUTO_CHECK_LABEL} disabled={readOnly} onPick={(autoCheck) => void save({ autoCheck })} />
          <p className="text-[11px] text-muted-foreground">{t('Reading only. It starts no job and asks no creature anything.')}</p>
        </div>
      </div>
    </section>
  )
}

export function Scheduler({ onOpenGrove }: { onOpenGrove: () => void }) {
  const { t } = useI18n()
  const source = useCompanionSource()
  const { load, state } = useScheduler(source)
  const { state: companions } = useCompanions(source)
  useAutoCheck(source)
  const readOnly = source !== 'local'
  const [notice, setNotice] = useState<{ text: string; failed: boolean } | null>(null)
  const say: Say = (text, failed = false) => setNotice({ text, failed })
  const [checking, setChecking] = useState(false)
  const probing = state.probes.tools.state === 'waiting' || state.probes.models.state === 'waiting'
  const method = (() => { try { const saved = localStorage.getItem(METHOD_KEY); return isInstallMethod(saved) ? saved : 'yourself' } catch { return 'yourself' as const } })()

  // While a one-off check is running, read CronLord for its result. Reading only.
  useEffect(() => {
    if (source !== 'local' || !probing) return
    const timer = window.setInterval(() => void loadScheduler(true), PROBE_CHECK_MS)
    return () => window.clearInterval(timer)
  }, [source, probing])

  return (
    <section aria-labelledby="scheduler-heading" className="space-y-4 pb-24">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="max-w-2xl">
          <h1 id="scheduler-heading" className="text-2xl font-semibold tracking-tight">{t('CronLord')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('The scheduler that runs every creature’s job and carries every question to a model. Annealer has no scheduler of its own: it gives CronLord jobs and reads their runs back.')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={cn('rounded-full border px-2 py-0.5 text-xs', CRONLORD_TONE[state.cronlord.state])}>{t(CRONLORD_STATE_LABEL[state.cronlord.state])}{state.cronlord.version && ` · ${state.cronlord.version}`}</span>
          {!readOnly && <Button size="sm" variant="outline" busy={checking} onClick={() => { setChecking(true); void loadScheduler(true).then((answer) => { setChecking(false); if (!answer.ok) say(answer.message, true); else setNotice(null) }) }}><RefreshCwIcon />{t('Check again')}</Button>}
        </div>
      </header>

      {source === 'sample' && <p className="text-xs text-muted-foreground">{t('Sample data. Nothing here is installed or scheduled, and the buttons that change things are off.')}</p>}
      {source === 'cloud' && <p className="rounded-xl border border-dashed p-6 text-sm text-muted-foreground">{t('CronLord is reached from the machine that runs the worker. Open My Work on that machine to set it up.')}</p>}
      {source === 'local' && COMPANION_LOAD_NOTE[load] && <p className={cn('text-sm', load === 'failed' ? 'text-attention-foreground' : 'text-muted-foreground')}>{t(load === 'failed' ? 'The scheduler could not be loaded. It comes from the local worker; check it is running and is this fork’s build.' : 'Loading the scheduler…')}</p>}
      {notice && <p role="status" className={cn('text-sm', notice.failed ? 'text-attention-foreground' : 'text-muted-foreground')}>{notice.text}</p>}

      {source !== 'cloud' && source !== null && (load === 'ready' || source === 'sample') && (
        <>
          <Wizard state={state} companions={companions} readOnly={readOnly} say={say} onOpenGrove={onOpenGrove} />
          {state.cronlord.state === 'connected' && <Jobs state={state} companions={companions} readOnly={readOnly} say={say} />}
          <Timing key={state.prefs.timezone} prefs={state.prefs} readOnly={readOnly} say={say} />
          <section aria-labelledby="upgrade-heading" className="space-y-3 rounded-xl border bg-card/70 p-4 md:p-5">
            <div>
              <h2 id="upgrade-heading" className="section-label">{t('Upgrade CronLord')}</h2>
              <p className="mt-1 text-xs text-muted-foreground">
                {state.cronlord.version ? interpolate(t('Running {version}.'), { version: state.cronlord.version }) : t('Its version shows here once the worker reaches it.')}{' '}
                <a className="underline underline-offset-2" href="https://github.com/kdairatchi/CronLord/releases" target="_blank" rel="noreferrer">{t('See its releases')}</a>. {interpolate(t('Commands for the way you run it ({method}); change that under Install.'), { method: t(INSTALL_METHOD_LABEL[method]) })} {t('Jobs, runs and logs are kept across an upgrade.')}
              </p>
            </div>
            <Command text={upgradeCommands(method)} label={t('Upgrade commands')} />
          </section>
        </>
      )}
    </section>
  )
}

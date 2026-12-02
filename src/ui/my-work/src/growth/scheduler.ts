// The page's side of the scheduler: what the worker sent, read back without trusting it, and the commands the setup
// steps show. The commands are text for you to run in a terminal. Nothing here runs anything, and the page never
// holds CronLord's token: it is made, kept and read by the shell.
// Pure, so `node --test` can load it.
import {
  cleanPrefs, cleanText, isCronLordState, isProbeState, NO_PROBE, type CronLordStatus, type Probe, type SchedulerJob, type SchedulerState, type ToolsFound,
} from '../../../../shared/annealer/companions.ts'

const NO_CRONLORD: CronLordStatus = { state: 'not-set-up', url: null, version: null, open: false }
export const EMPTY_SCHEDULER: SchedulerState = {
  cronlord: NO_CRONLORD, settingsFile: '', nearby: { found: false, version: null, open: false }, localModel: false, jobs: [], missing: [],
  probes: { tools: { ...NO_PROBE }, models: { ...NO_PROBE } }, prefs: cleanPrefs(null),
}

const fields = (value: unknown) => (value !== null && typeof value === 'object' ? value : {}) as Record<string, unknown>
const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object') : [])
const word = (value: unknown, max = 200) => cleanText(value, max)

function probe<Found>(value: unknown, read: (found: unknown) => Found | null): Probe<Found> {
  const from = fields(value)
  if (!isProbeState(from.state)) return { ...NO_PROBE }
  return { state: from.state, at: typeof from.at === 'string' ? word(from.at, 40) : null, note: word(from.note, 200), found: from.state === 'done' ? read(from.found) : null }
}

/** The worker's answer, with anything this page cannot name dropped. */
export function toSchedulerState(body: unknown): SchedulerState {
  const from = fields(body)
  const cronlord = fields(from.cronlord)
  const nearby = fields(from.nearby)
  const probes = fields(from.probes)
  return {
    cronlord: isCronLordState(cronlord.state)
      ? { state: cronlord.state, url: typeof cronlord.url === 'string' ? word(cronlord.url) : null, version: typeof cronlord.version === 'string' ? word(cronlord.version, 20) : null, open: cronlord.open === true }
      : NO_CRONLORD,
    settingsFile: word(from.settingsFile, 400),
    nearby: { found: nearby.found === true, version: typeof nearby.version === 'string' ? word(nearby.version, 20) : null, open: nearby.open === true },
    localModel: from.localModel === true,
    jobs: list(from.jobs).flatMap((job): SchedulerJob[] => typeof job.id === 'string'
      ? [{ id: word(job.id, 200), name: word(job.name, 200), enabled: job.enabled === true, schedule: word(job.schedule, 80), timezone: word(job.timezone, 64), known: job.known === true }]
      : []),
    missing: Array.isArray(from.missing) ? from.missing.filter((id): id is string => typeof id === 'string').map((id) => word(id, 200)) : [],
    probes: {
      tools: probe<ToolsFound>(probes.tools, (found) => {
        const seen = fields(found)
        const tools = fields(seen.tools)
        return { user: word(seen.user, 40), os: word(seen.os, 60), stateDir: word(seen.stateDir, 300), stateWritable: seen.stateWritable === true, tools: Object.fromEntries(Object.keys(tools).filter((name) => /^[a-z0-9][a-z0-9._-]{0,40}$/.test(name)).slice(0, 40).map((name) => [name, tools[name] === true])) }
      }),
      models: probe<string[]>(probes.models, (found) => (Array.isArray(found) ? found.filter((name): name is string => typeof name === 'string').map((name) => word(name, 100)).slice(0, 60) : [])),
    },
    prefs: cleanPrefs(from.prefs),
  }
}

// --- The commands the setup steps show --------------------------------------------------------------------------

/** How CronLord is run. Each has its own commands; they are CronLord's own documented ones. */
export const INSTALL_METHODS = ['yourself', 'docker', 'service'] as const
export type InstallMethod = (typeof INSTALL_METHODS)[number]
export const INSTALL_METHOD_LABEL: Record<InstallMethod, string> = { yourself: 'As you, on this machine', docker: 'Docker', service: 'System service' }
export const INSTALL_METHOD_NOTE: Record<InstallMethod, string> = {
  yourself: 'Jobs run as you, so they find the tools on your PATH and your Claude login. The right choice when rituals need subfinder or the Claude CLI. Needs Crystal to build.',
  docker: 'Quick to stand up and to upgrade. Jobs run inside the container, which ships without curl, subfinder or the Claude CLI: shell rituals will fail the tools check unless you build an image that has them.',
  service: 'Runs at boot as its own locked-down account. That account cannot see your home folder, so tools installed there are invisible to its jobs.',
}
export const isInstallMethod = (value: unknown): value is InstallMethod => INSTALL_METHODS.includes(value as InstallMethod)

/** Where the token lives: one file only you can read. Every command reads it from there, so it is never on screen. */
export const TOKEN_FILE = '~/.config/annealer/cronlord-token'
export const DEFAULT_CRONLORD_URL = 'http://127.0.0.1:7070'
export const DEFAULT_MODEL_URL = 'http://127.0.0.1:1234/v1'

/** A string as one shell word: single-quoted, with any single quote inside it closed, escaped and reopened. */
export const shellWord = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

/** An http or https address with nothing but an origin and a path, or null. What the worker itself would accept. */
export function cleanAddress(value: string, keepPath = false): string | null {
  try {
    const url = new URL(value.trim())
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) return null
    return keepPath ? `${url.origin}${url.pathname.replace(/\/+$/, '')}` : url.origin
  } catch {
    return null
  }
}

/** True when the address is this machine. Anything else sends the token over the network. */
export function isLoopback(address: string): boolean {
  try { const host = new URL(address).hostname; return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' } catch { return false }
}

export function installCommands(method: InstallMethod): string {
  if (method === 'docker') return 'docker pull ghcr.io/kdairatchi/cronlord:latest'
  if (method === 'service') return 'curl -fsSL https://github.com/kdairatchi/CronLord/releases/latest/download/install.sh | sudo sh'
  return ['git clone https://github.com/kdairatchi/CronLord', 'cd CronLord', 'shards install', 'shards build --release'].join('\n')
}

const MAKE_TOKEN = `umask 077 && mkdir -p ~/.config/annealer && [ -s ${TOKEN_FILE} ] || openssl rand -hex 32 > ${TOKEN_FILE}`

/** Makes the token once, then starts CronLord with it, listening on this machine only. */
export function secureCommands(method: InstallMethod): string {
  if (method === 'docker') {
    return [MAKE_TOKEN, 'docker rm -f cronlord 2>/dev/null',
      `docker run -d --name cronlord --restart unless-stopped -p 127.0.0.1:7070:7070 \\\n  -e CRONLORD_ADMIN_TOKEN="$(cat ${TOKEN_FILE})" \\\n  -v cronlord-data:/var/lib/cronlord \\\n  ghcr.io/kdairatchi/cronlord:latest server`].join('\n')
  }
  if (method === 'service') {
    return [MAKE_TOKEN, 'sudo mkdir -p /etc/systemd/system/cronlord.service.d',
      `printf '[Service]\\nEnvironment=CRONLORD_ADMIN_TOKEN=%s\\n' "$(cat ${TOKEN_FILE})" | sudo tee /etc/systemd/system/cronlord.service.d/token.conf >/dev/null`,
      'sudo chmod 600 /etc/systemd/system/cronlord.service.d/token.conf', 'sudo systemctl daemon-reload && sudo systemctl restart cronlord'].join('\n')
  }
  return [MAKE_TOKEN, `CRONLORD_HOST=127.0.0.1 CRONLORD_ADMIN_TOKEN="$(cat ${TOKEN_FILE})" ./bin/cronlord server`].join('\n')
}

/**
 * Writes the worker's settings file. The address is the only thing typed on the page that ends up in a command, and
 * it goes in as one quoted shell word. On another machine the token is typed at a hidden prompt instead of read
 * from the file here. Null when the address is not one the worker would accept.
 */
export function connectCommand(settingsFile: string, address: string, modelAddress: string | null): string | null {
  const url = cleanAddress(address)
  const model = modelAddress === null ? null : cleanAddress(modelAddress, true)
  if (!url || !settingsFile || (modelAddress !== null && !model)) return null
  const folder = settingsFile.replace(/\/[^/]+$/, '')
  const token = isLoopback(url) ? `TOKEN="$(cat ${TOKEN_FILE})"` : `printf 'CronLord token: ' && read -rs TOKEN && echo`
  const body = model ? `printf '{"url":"%s","token":"%s","localModelUrl":"%s"}\\n' ${shellWord(url)} "$TOKEN" ${shellWord(model)}` : `printf '{"url":"%s","token":"%s"}\\n' ${shellWord(url)} "$TOKEN"`
  return [token, `umask 077 && mkdir -p ${shellWord(folder)}`, `${body} > ${shellWord(settingsFile)}`].join('\n')
}

export function upgradeCommands(method: InstallMethod): string {
  if (method === 'docker') return ['docker pull ghcr.io/kdairatchi/cronlord:latest', '# then run the start command from the "Lock it" step again; the data volume is kept'].join('\n')
  if (method === 'service') {
    return ['sudo systemctl stop cronlord', 'curl -fsSL https://github.com/kdairatchi/CronLord/releases/latest/download/cronlord-linux-amd64.tar.gz | tar -xz -C /tmp',
      'sudo install -m 0755 /tmp/cronlord /usr/local/bin/cronlord', 'sudo systemctl start cronlord'].join('\n')
  }
  return ['cd CronLord && git pull', 'shards install && shards build --release', '# stop the running one, then start it again with the command from the "Lock it" step'].join('\n')
}

/** What each tool is for, so a missing one says what will not work. */
export const TOOL_USE: Record<string, string> = {
  sh: 'every shell ritual', curl: 'Endpoint watch and Script endpoints', grep: 'Script endpoints', sort: 'Subdomain watch and Script endpoints', comm: 'Subdomain watch and Script endpoints',
  sha256sum: 'Endpoint watch', subfinder: 'Subdomain watch', claude: 'questions to a creature that thinks with Claude',
}

/** What the fixtures show, so the page can be read without a worker or a scheduler. Nothing here runs. */
export const SAMPLE_SCHEDULER: SchedulerState = {
  cronlord: { state: 'connected', url: DEFAULT_CRONLORD_URL, version: '0.3.6', open: false },
  settingsFile: '~/.claude-mem/annealer/cronlord.json', nearby: { found: false, version: null, open: false }, localModel: true,
  jobs: [
    { id: 'annealer-moth-subdomain-watch-0a1b2c3d', name: 'Subdomain watch: example.com', enabled: true, schedule: '7 5 * * *', timezone: 'America/New_York', known: true },
    { id: 'annealer-bolt-endpoint-watch-4e5f6a7b', name: 'Endpoint watch: https://app.example.com/main.js', enabled: false, schedule: '7 */6 * * *', timezone: 'America/New_York', known: true },
    { id: 'annealer-cinder-hypotheses-9f8e7d6c', name: 'Cinder · Hypotheses: example.com', enabled: false, schedule: '0 0 1 1 *', timezone: 'UTC', known: false },
  ],
  missing: [],
  probes: {
    tools: { state: 'done', at: '2026-12-02T09:12:00.000Z', note: '', found: { user: 'kd', os: 'Linux x86_64', stateDir: '/home/kd/.annealer/rituals', stateWritable: true, tools: { sh: true, curl: true, grep: true, sort: true, comm: true, sha256sum: true, subfinder: true, claude: false } } },
    models: { state: 'done', at: '2026-12-02T09:13:00.000Z', note: '', found: ['hermes3:8b', 'qwen2.5-coder:14b'] },
  },
  prefs: { timezone: 'America/New_York', dailyHour: 5, defaultSchedule: 'daily', autoCheck: 'five-minutes' },
}

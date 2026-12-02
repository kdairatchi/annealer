import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cleanAddress, connectCommand, EMPTY_SCHEDULER, INSTALL_METHODS, installCommands, isLoopback, secureCommands, shellWord, TOKEN_FILE, toSchedulerState, upgradeCommands } from './scheduler.ts'

test('reads the worker\'s answer back and drops what it cannot name', () => {
  assert.deepEqual(toSchedulerState(null), EMPTY_SCHEDULER)
  assert.deepEqual(toSchedulerState({ cronlord: { state: 'haunted' }, jobs: 'no', probes: 7, prefs: { dailyHour: 99 } }), EMPTY_SCHEDULER)
  const seen = toSchedulerState({
    cronlord: { state: 'connected', url: 'http://127.0.0.1:7070', version: '0.3.6', open: 'yes', token: 'secret' }, settingsFile: '/home/kd/.claude-mem/annealer/cronlord.json',
    nearby: { found: 1 }, localModel: true, jobs: [{ id: 'annealer-moth-x-00000001', name: 'a\u0000b', enabled: true, schedule: '7 5 * * *', timezone: 'UTC', known: true }, { name: 'no id' }], missing: ['x', 7],
    probes: { tools: { state: 'done', at: '2026-12-02T10:00:00Z', found: { user: 'kd', stateWritable: true, tools: { curl: true, subfinder: 'yes', 'bad name': true } } }, models: { state: 'waiting', found: ['ignored while waiting'] } },
    prefs: { timezone: 'Europe/Berlin', dailyHour: 3 },
  })
  assert.deepEqual(seen.cronlord, { state: 'connected', url: 'http://127.0.0.1:7070', version: '0.3.6', open: false })
  assert.equal(JSON.stringify(seen).includes('secret'), false)
  assert.deepEqual(seen.nearby, { found: false, version: null, open: false })
  assert.deepEqual(seen.jobs, [{ id: 'annealer-moth-x-00000001', name: 'a b', enabled: true, schedule: '7 5 * * *', timezone: 'UTC', known: true }])
  assert.deepEqual(seen.missing, ['x'])
  assert.deepEqual(seen.probes.tools.found, { user: 'kd', os: '', stateDir: '', stateWritable: true, tools: { curl: true, subfinder: false } })
  assert.deepEqual(seen.probes.models, { state: 'waiting', at: null, note: '', found: null })
  assert.deepEqual([seen.prefs.timezone, seen.prefs.dailyHour], ['Europe/Berlin', 3])
})

test('an address is an origin, and a path only where one is wanted', () => {
  assert.equal(cleanAddress(' http://127.0.0.1:7070/jobs '), 'http://127.0.0.1:7070')
  assert.equal(cleanAddress('http://127.0.0.1:1234/v1/', true), 'http://127.0.0.1:1234/v1')
  for (const bad of ['', 'cronlord', 'file:///etc/passwd', 'http://user:pw@host/', 'http://host/?x=1', 'javascript:alert(1)']) assert.equal(cleanAddress(bad), null)
  assert.equal(isLoopback('http://127.0.0.1:7070'), true)
  assert.equal(isLoopback('http://localhost:7070'), true)
  assert.equal(isLoopback('https://cron.example.net'), false)
  assert.equal(isLoopback('http://127.0.0.1.evil.net'), false)
})

test('every command keeps the token in its file and off the screen', () => {
  for (const method of INSTALL_METHODS) {
    assert.ok(installCommands(method).length > 0)
    const secure = secureCommands(method)
    assert.ok(secure.includes(`openssl rand -hex 32 > ${TOKEN_FILE}`), method)
    assert.ok(secure.includes(`$(cat ${TOKEN_FILE})`), method)
    assert.ok(secure.includes('umask 077'), method)
    assert.ok(upgradeCommands(method).length > 0)
  }
  // CronLord listens on this machine only, however it is run.
  assert.ok(secureCommands('docker').includes('-p 127.0.0.1:7070:7070'))
  assert.ok(secureCommands('yourself').includes('CRONLORD_HOST=127.0.0.1'))
  // An existing token is kept: running the step twice does not lock the worker out.
  assert.ok(secureCommands('yourself').includes(`[ -s ${TOKEN_FILE} ] ||`))
})

test('the connect command is refused for an address the worker would not take', () => {
  assert.equal(connectCommand('/d/annealer/cronlord.json', 'not an address', null), null)
  assert.equal(connectCommand('/d/annealer/cronlord.json', 'http://127.0.0.1:7070', 'nope'), null)
  assert.equal(connectCommand('', 'http://127.0.0.1:7070', null), null)
  const remote = connectCommand('/d/annealer/cronlord.json', 'https://cron.example.net', null)!
  // Another machine: the token is typed at a hidden prompt, not read from a file that is not there.
  assert.ok(remote.includes('read -rs TOKEN'))
  assert.equal(remote.includes('cat ~/.config'), false)
})

test('the connect command, run for real, writes a file only its owner can read, whatever is in the path or the address', () => {
  const home = mkdtempSync(join(tmpdir(), 'annealer-wizard-'))
  try {
    execFileSync('sh', ['-c', 'mkdir -p ~/.config/annealer && printf "tok-123" > ~/.config/annealer/cronlord-token'], { env: { ...process.env, HOME: home } })
    // A data folder with a space, a quote and shell syntax in its name.
    const file = join(home, `data $(touch ${home}/pwned) 'q'`, 'annealer', 'cronlord.json')
    const command = connectCommand(file, 'http://127.0.0.1:7070', 'http://127.0.0.1:1234/v1/')!
    execFileSync('sh', ['-c', command], { env: { ...process.env, HOME: home } })
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { url: 'http://127.0.0.1:7070', token: 'tok-123', localModelUrl: 'http://127.0.0.1:1234/v1' })
    assert.equal(statSync(file).mode & 0o077, 0)
    assert.throws(() => statSync(join(home, 'pwned')))
    assert.equal(shellWord(`a'b`), `'a'\\''b'`)
    writeFileSync(join(home, 'x'), '')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

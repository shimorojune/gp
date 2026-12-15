import { execFileSync } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { format } from 'node:util'
import {
  EngineerSession,
  type NoteCategory,
  NotesStore,
  PitPlan,
  attachHistory,
  attachLapCoach,
  attachLapTargets,
  attachRaceCalls,
  attachRadio,
  debriefSession,
  radioPrefsText,
} from '@gp/engineer'
import {
  HistoryDb,
  HistorySync,
  PgStore,
  SessionCollector,
  assignSeason,
  backfill,
  ingestRecording,
  listCareers,
  listSessions,
  mergeCareers,
  pbTrace,
  pruneRecordings,
  recentSessionsView,
  renameCareer,
  sessionDetail,
  setProgram,
  unassignedSeasons,
} from '@gp/history'
import {
  DEFAULT_PORT,
  GAME_MODES,
  RaceState,
  RecordingWriter,
  TelemetryListener,
} from '@gp/telemetry'
import { inlineSkinCss, skinDir } from '@gp/ui/skin'
import { gpHome, loadDotEnv } from '@gp/voice'
import {
  BrowserWindow,
  app,
  globalShortcut,
  ipcMain,
  safeStorage,
  systemPreferences,
} from 'electron'
import HID from 'node-hid'
import { BUILD } from '../build-info.ts'
import {
  type AppInfo,
  type AppSettings,
  type AudioMessage,
  type CareersInfo,
  type ChatEvent,
  type DataInfo,
  IPC,
  type NotesData,
  type Program,
  type RecordingState,
  type SessionDetail,
  type SessionFilter,
  type SessionListItem,
  type SettingsPatch,
  type SnapshotMessage,
  type StatusInfo,
  type UpdateState,
} from '../ipc.ts'
import { preflight } from './preflight.ts'
import { RadioCardWindow } from './radio-card.ts'
import { SecretStore } from './secrets.ts'
import {
  Cached,
  type ElevenLabsCredits,
  defaultOutputDevice,
  fetchElevenLabsCredits,
} from './service-status.ts'
import { SettingsStore } from './settings.ts'
import { Updater } from './updater.ts'
import { RadioVoice } from './voice.ts'

const PORT = Number(process.env.GP_UDP_PORT ?? DEFAULT_PORT)
const GP_HOME = gpHome()
/** `GP.app/Contents/MacOS/GP --smoke-test`: start up, check the package, print GP_SMOKE {...}, quit. */
const SMOKE = process.argv.includes('--smoke-test')

// Opened from Finder or the Dock, the app gets launchd's PATH (/usr/bin:/bin:...), which has no
// Homebrew: ffmpeg (mic) and whisper-cli would go missing. Add the usual places.
process.env.PATH = [
  ...new Set([
    ...(process.env.PATH ?? '').split(':').filter(Boolean),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]),
].join(':')

// Opened from Finder there is no terminal, so the log also goes to ~/Documents/GP/logs/gp.log
// (the previous run's log is kept as gp.prev.log).
if (!SMOKE) {
  const logDir = join(GP_HOME, 'logs')
  mkdirSync(logDir, { recursive: true })
  const logFile = join(logDir, 'gp.log')
  if (existsSync(logFile)) renameSync(logFile, join(logDir, 'gp.prev.log'))
  const out = createWriteStream(logFile, { flags: 'a' })
  for (const level of ['log', 'warn', 'error'] as const) {
    const orig = console[level].bind(console)
    console[level] = (...args: unknown[]) => {
      orig(...args)
      out.write(`${new Date().toISOString()} ${format(...args)}\n`)
    }
  }
}
const appInfo = (): AppInfo => ({ ...BUILD, packaged: app.isPackaged })
console.log(`[main] GP ${appInfo().packaged ? 'v' : 'dev '}${BUILD.version} (${BUILD.commit})`)

/**
 * The Agent SDK finds its native Claude Code binary with require.resolve, which inside the
 * packaged app points into app.asar, where nothing can be executed. The binary ships unpacked
 * next to it (asarUnpack in scripts/package.mjs); point the SDK there. From the repo the SDK
 * finds it itself.
 */
function claudeExecutable(): string | undefined {
  if (!app.isPackaged) return undefined
  const p = require.resolve(
    `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`,
  )
  return p.replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`)
}
const CLAUDE_BIN = claudeExecutable()
const sdk = CLAUDE_BIN ? { pathToClaudeCodeExecutable: CLAUDE_BIN } : {}
// ~/Documents/GP/.env is only for GP_* settings (GP_MIC, GP_MODEL...). Secrets come from
// Infisical and nowhere else: SecretStore removes any key the shell or .env put in the
// environment, then fetches in whenReady, before voice and Claude start.
const envFile = loadDotEnv(GP_HOME)
const secrets = new SecretStore(GP_HOME, {
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (text) => safeStorage.encryptString(text),
  decrypt: (data) => safeStorage.decryptString(data),
})
const RECORDINGS_DIR = process.env.GP_RECORDINGS_DIR ?? join(GP_HOME, 'recordings')
/** Toggles the chat overlay. */
const CHAT_HOTKEY = process.env.GP_CHAT_HOTKEY ?? 'CommandOrControl+Shift+G'
/** Keyboard push-to-talk fallback (press to talk, press again to send). Main PTT is the DualSense mute button. */
const TALK_HOTKEY = process.env.GP_TALK_HOTKEY ?? 'CommandOrControl+Shift+T'

/**
 * Raw recordings kept on disk once they're in the history database (~400 MB per race). What GP
 * learnt lives in the database (and Postgres); the raw files are only kept for bug reports.
 */
const settings = new SettingsStore(GP_HOME)
/** GP_KEEP_RECORDINGS still wins (0 there = never prune); otherwise the Data tab's choice. */
const keepRecordings = (): number =>
  process.env.GP_KEEP_RECORDINGS !== undefined
    ? Number(process.env.GP_KEEP_RECORDINGS)
    : settings.get().keepRecordings
const history = new HistoryDb(join(GP_HOME, 'gp.db'))
/** Live copy of what the history will record, for corner comparisons during the session. */
const liveStart = Date.now()
const live = new SessionCollector(liveStart)

const listener = new TelemetryListener({ port: PORT })
const state = new RaceState()
let writer: RecordingWriter | null = null
let writerPath: string | null = null
let win: BrowserWindow | null = null
let chatWin: BrowserWindow | null = null

const notes = new NotesStore(join(GP_HOME, 'notes.json'))
const engineerCwd = join(GP_HOME, 'engineer')
mkdirSync(engineerCwd, { recursive: true })
const pitPlan = new PitPlan()
/** Claude runs on the setup token from Infisical or not at all. */
const claudeBlocked = () =>
  process.env.CLAUDE_CODE_OAUTH_TOKEN
    ? null
    : 'CLAUDE_CODE_OAUTH_TOKEN is missing from Infisical, so the engineer is off'
const engineer = new EngineerSession({
  blocked: claudeBlocked,
  pitPlan,
  radioPrefs: () => settings.get().radio,
  snapshot: () => state.snapshot(),
  notes,
  history,
  liveBest: () => live.liveBest(),
  liveLaps: () => live.live(),
  cwd: engineerCwd,
  sdk,
  ...(process.env.GP_MODEL ? { model: process.env.GP_MODEL } : {}),
  ...(process.env.GP_CHECK_MODEL ? { checkModel: process.env.GP_CHECK_MODEL } : {}),
})
const toChat = (e: ChatEvent) => {
  chatWin?.webContents.send(IPC.chatEvent, e)
  win?.webContents.send(IPC.chatEvent, e)
}
/** Last Claude answer, for the status view. */
const claudeStat: { lastLatencyMs: number | null; lastError: string | null } = {
  lastLatencyMs: null,
  lastError: null,
}
const outputDevice = new Cached<string | null>(null, defaultOutputDevice, 30_000)
const elevenCredits = new Cached<ElevenLabsCredits>(
  { charactersLeft: null, characterLimit: null, resetsAt: null },
  async () => {
    const key = process.env.ELEVENLABS_API_KEY
    return key
      ? fetchElevenLabsCredits(key)
      : { charactersLeft: null, characterLimit: null, resetsAt: null }
  },
  10 * 60_000,
)
const toAudio = (m: AudioMessage) => win?.webContents.send(IPC.audio, m)
// GP_RADIO_CARD=0 turns the overlay radio card off.
const radioCard =
  process.env.GP_RADIO_CARD === '0'
    ? null
    : new RadioCardWindow({
        snapshot: () => state.snapshot(),
        dir: __dirname,
        log: (l) => console.log(l),
      })
// Dev builds only: lets scripts/screens.mjs put lines on the radio card without a Claude login.
if (!app.isPackaged && process.env.GP_DEV_HOOKS === '1')
  Object.assign(globalThis, {
    __gpDev: { radioLine: (who: 'gp' | 'driver', text: string) => radioCard?.line(who, text) },
  })
const voice = new RadioVoice({
  engineer,
  state,
  toAudio,
  toChat,
  log: (l) => console.log(l),
  onRadio: ({ who, text }) => void radioCard?.line(who, text),
  talkInCorners: () => settings.get().radio.callsInCorners,
})
engineer.on('delta', ({ id, kind, text }) => {
  if (kind === 'ask') toChat({ type: 'delta', id, text })
})
engineer.on('error', (e) => {
  console.error(`[engineer] error: ${e.message}`)
  toChat({ type: 'error', message: e.message })
})
engineer.on('turn', (t) => console.log(`[engineer] ${t.phase} #${t.id} ${t.kind} ${t.detail}`))
const historyHooks = attachHistory(state, history, (t) => engineer.addContext(t), {
  liveLaps: () => live.live(),
  onNewWeekend: () => {
    console.log('[engineer] new race weekend: fresh conversation')
    void engineer.restart().catch((e) => console.error('[engineer] restart failed', e))
  },
})
attachRadio(state, engineer, {
  lapNote: historyHooks.lapNote,
  locate: historyHooks.locate,
  incidentMemory: historyHooks.incidentMemory,
  pitPlan,
  prefs: () => settings.get().radio,
  onCall: (r, { urgent }) => {
    toChat({ type: 'radio', text: r.text, model: r.model })
    voice.radioCall(r.text, urgent)
    console.log(`[radio] ${r.text}`)
  },
  onPositionChange: (from, to) => {
    console.log(`[radio] position P${from} -> P${to}`)
    voice.positionChanged()
  },
})

// Where he's losing time: one corner and the fix, only on a long enough straight.
attachLapCoach({
  state,
  lastLap: () => live.lastLap(),
  sessionBest: () => live.liveBest(),
  storedBest: (trackId) => {
    const car = live.liveCar()
    if (!car) return null
    try {
      return pbTrace(history, trackId, car)
    } catch {
      return null
    }
  },
  locate: historyHooks.locate,
  canTalk: () => voice.idle(),
  say: (text) => {
    toChat({ type: 'radio', text, model: 'coach' })
    voice.radioCall(text)
    console.log(`[radio] ${text}`)
  },
  addContext: (t) => engineer.addContext(t),
  prefs: () => settings.get().radio,
  log: (l) => console.log(l),
})

// Racecraft on the straights: gap trends ahead and behind, DRS for the car behind, battery.
attachRaceCalls({
  state,
  refTrace: () => live.liveBest()?.trace ?? null,
  locate: historyHooks.locate,
  canTalk: () => voice.idle(),
  say: (text) => {
    toChat({ type: 'radio', text, model: 'race' })
    voice.radioCall(text)
    console.log(`[radio] ${text}`)
  },
  addContext: (t) => engineer.addContext(t),
  prefs: () => settings.get().radio,
  log: (l) => console.log(l),
})

// Quali, practice and time trial: the time to beat and a target before each push lap.
attachLapTargets({
  state,
  refTrace: () => live.liveBest()?.trace ?? null,
  storedBest: (trackId) => {
    const car = live.liveCar()
    if (!car) return null
    try {
      return pbTrace(history, trackId, car)
    } catch {
      return null
    }
  },
  canTalk: () => voice.idle(),
  say: (text) => {
    toChat({ type: 'radio', text, model: 'target' })
    voice.radioCall(text)
    console.log(`[radio] ${text}`)
  },
  addContext: (t) => engineer.addContext(t),
  prefs: () => settings.get().radio,
  log: (l) => console.log(l),
})

listener.on('packet', (p) => {
  // Live collector first, so a lap event already sees that lap (setup check on the radio).
  live.feed(p, Date.now() - liveStart)
  state.ingest(p)
})
// Record every session automatically (one file per session) unless GP_AUTO_RECORD=0 or the
// driver switched recording off in the dashboard.
let autoRecord = process.env.GP_AUTO_RECORD !== '0'
/** When the last UDP packet arrived: the updater only downloads and installs when it's quiet. */
let lastPacketAt = 0
const UPDATE_IDLE_MS = Number(process.env.GP_UPDATE_IDLE_MS ?? 120_000)
listener.on('raw', ({ buf, at }) => {
  lastPacketAt = Date.now()
  if (!writer && autoRecord) startRecording()
  writer?.write(buf, at)
})
state.on('sessionStarted', () => {
  // The first packets of the app run start a file and a session at the same moment.
  if (!writer || !autoRecord || writer.count < 100) return
  void closeRecording()
  startRecording()
})
listener.on('error', (err) => console.error('[udp]', err))
state.on('lapCompleted', (l) => {
  if (l.isPlayer) console.log(`[lap] ${l.lapNumber} ${l.lapTimeMs}ms valid=${l.valid}`)
})

function recordingState(): RecordingState {
  return { recording: writer !== null, path: writerPath, packets: writer?.count ?? 0 }
}

function startRecording(): void {
  mkdirSync(RECORDINGS_DIR, { recursive: true })
  writerPath = join(RECORDINGS_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}.gprec`)
  writer = new RecordingWriter(writerPath)
  console.log(`[rec] recording to ${writerPath}`)
}

/** Serial queue: one recording read at a time, in the background. */
let historyQueue: Promise<unknown> = Promise.resolve()
function queueHistory(job: () => Promise<void>): void {
  historyQueue = historyQueue.then(job).catch((e) => console.error('[history]', e))
}

/** Postgres sync, once DATABASE_URL has come from Infisical. */
let sync: HistorySync | null = null
const emptySync = {
  lastSyncAt: null,
  pending: 0,
  oldestPendingAt: null,
  pushed: 0,
  pulled: 0,
  error: null,
}
function startSync(): void {
  const url = process.env.DATABASE_URL
  if (sync || !url) return
  // First sync ever: keep a copy of the local store as it was before Postgres.
  const first = !history.db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_state'")
    .get()
  const bak = join(GP_HOME, 'gp.db.bak-pg')
  if (first && !existsSync(bak)) history.db.exec(`VACUUM INTO '${bak.replace(/'/g, "''")}'`)
  sync = new HistorySync(history, new PgStore(url))
  const run = () =>
    void sync?.sync().then((s) => {
      if (s.error) console.error(`[sync] ${s.error} (${s.pending} session(s) waiting)`)
      else if (s.pushed || s.pulled) console.log(`[sync] pushed ${s.pushed}, pulled ${s.pulled}`)
    })
  run()
  setInterval(run, 5 * 60_000)
}

function afterIngest(): void {
  void sync?.sync()
  const keep = keepRecordings()
  if (!Number.isFinite(keep) || (keep <= 0 && process.env.GP_KEEP_RECORDINGS !== undefined)) return
  const gone = pruneRecordings(history, RECORDINGS_DIR, Math.max(0, keep), writerPath)
  if (gone.length)
    console.log(`[history] deleted ${gone.length} old raw recording(s): ${gone.join(', ')}`)
}

/** Summary for the records and an updated driver profile, by the cheap model. */
async function debrief(ids: number[]): Promise<void> {
  const why = claudeBlocked()
  if (why) {
    // Left undebriefed: the next start with the token picks them up.
    if (ids.length) console.log(`[history] ${ids.length} debrief(s) waiting: ${why}`)
    return
  }
  for (const id of ids) {
    try {
      const d = await debriefSession(history, id, { cwd: engineerCwd, sdk })
      if (!d) continue
      console.log(`[history] debrief #${id}: ${d.summary}`)
      engineer.addContext(`Session debrief saved: ${d.summary} Updated profile: ${d.profile}`)
    } catch (e) {
      console.error(`[history] debrief #${id} failed:`, e instanceof Error ? e.message : e)
    }
  }
  // The debrief text and profile are part of what Postgres keeps.
  if (ids.length) void sync?.sync()
}

function logIngest(r: Awaited<ReturnType<typeof ingestRecording>>): void {
  if (r.error) console.error(`[history] ${r.file}: ${r.error}`)
  else
    console.log(
      `[history] ${r.file}: ${r.sessions.map((s) => `${s.track} ${s.sessionType} (${s.mode}, ${s.laps.length} laps)`).join('; ') || 'nothing driven'}`,
    )
}

/** Close the current recording and save its sessions to the history database. */
async function closeRecording(): Promise<void> {
  const w = writer
  const path = writerPath
  writer = null
  if (!w) return
  await w.close()
  if (path)
    queueHistory(async () => {
      const r = await ingestRecording(history, path)
      logIngest(r)
      afterIngest()
      await debrief(r.ids)
    })
}

async function toggleRecording(): Promise<RecordingState> {
  if (writer) {
    autoRecord = false
    await closeRecording()
  } else {
    autoRecord = true
    startRecording()
  }
  return recordingState()
}

/** macOS mic permission; Linux (the cloud test harness) has no such API and no prompt. */
const micAccess = () =>
  process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('microphone') : 'granted'

function createWindow(): void {
  // UI-only block (renderer thread): the debrief window, sized for the library plus a session.
  win = new BrowserWindow({
    width: 1240,
    height: 800,
    minWidth: 720,
    minHeight: 560,
    title: 'GP',
    backgroundColor: '#0e0e10',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      // This window plays GP's voice; keep audio timing tight when it's in the background.
      backgroundThrottling: false,
    },
  })
  win.loadFile(join(__dirname, 'renderer', 'index.html'))
  // The dashboard plays GP's voice; get its console and crashes into the app log.
  win.webContents.on('console-message', (e) => {
    if (e.level !== 'debug') console.log(`[renderer] ${e.message}`)
  })
  win.webContents.on('render-process-gone', (_e, d) =>
    console.error(`[renderer] gone: ${d.reason}`),
  )
  win.on('closed', () => {
    win = null
    // The hidden overlays would otherwise keep the app alive.
    chatWin?.destroy()
    radioCard?.destroy()
  })
}

function createChatWindow(): BrowserWindow {
  const w = new BrowserWindow({
    width: 460,
    height: 380,
    title: 'GP radio',
    frame: false,
    transparent: true,
    resizable: true,
    alwaysOnTop: true,
    show: false,
    skipTaskbar: true,
    // A non-activating NSPanel: floats over the fullscreen game and takes clicks and typing
    // without activating the app, so macOS doesn't switch out of the game's Space.
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
    },
  })
  // Float above a fullscreen game (CrossOver) and follow across Spaces.
  w.setAlwaysOnTop(true, 'screen-saver')
  // skipTransformProcessType: otherwise Electron turns the whole app into an accessory app on
  // macOS, which drops it from the Dock and Cmd+Tab.
  w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  w.loadFile(join(__dirname, 'renderer', 'chat.html'))
  w.on('closed', () => {
    chatWin = null
  })
  return w
}

function toggleChat(): void {
  chatWin ??= createChatWindow()
  // show()/focus() would activate the app and pull the driver out of the fullscreen game.
  // Show it inactive; click into it to type.
  if (chatWin.isVisible()) chatWin.hide()
  else chatWin.showInactive()
}

// A second copy would share UDP 20777 with the first and split the telemetry between them
// (each sees only some packets), so the radio calls silently go missing. One copy only.
// The self-check (also run by the updater on a downloaded version while GP is open) gets its own
// profile, so it neither trips over the running copy's lock nor touches its profile.
if (SMOKE) app.setPath('userData', mkdtempSync(join(tmpdir(), 'gp-smoke-profile-')))
if (!app.requestSingleInstanceLock()) {
  console.log('[main] GP is already running; quitting this copy')
  app.quit()
  process.exit(0)
}
app.on('second-instance', () => {
  win?.show()
  win?.focus()
})

app.whenReady().then(async () => {
  ipcMain.handle(IPC.appInfo, () => appInfo())
  // Fonts you own in ~/Documents/GP/skin, inlined (the renderers can't read that folder).
  let skin: string | null = null
  ipcMain.handle(IPC.skinCss, () => {
    try {
      skin ??= inlineSkinCss()
      if (skin) console.log(`[skin] using ${skinDir()}`)
    } catch (e) {
      console.error('[skin]', e instanceof Error ? e.message : e)
      skin = ''
    }
    return skin
  })
  ipcMain.handle(IPC.chatAsk, async (_e, text: string) => {
    try {
      const r = await engineer.ask(text)
      claudeStat.lastLatencyMs = r.firstTextMs
      claudeStat.lastError = null
      toChat({
        type: 'reply',
        id: r.id,
        text: r.text,
        model: r.model,
        firstTextMs: r.firstTextMs,
        totalMs: r.totalMs,
        tools: r.toolCalls.map((t) => t.replace('mcp__race__', '')),
      })
    } catch (err) {
      claudeStat.lastError = err instanceof Error ? err.message : String(err)
      toChat({ type: 'error', message: err instanceof Error ? err.message : String(err) })
    }
  })
  ipcMain.on(IPC.chatHide, () => chatWin?.hide())
  if (!globalShortcut.register(CHAT_HOTKEY, toggleChat))
    console.error(`[chat] could not register hotkey ${CHAT_HOTKEY}`)
  else console.log(`[chat] ${CHAT_HOTKEY} toggles the GP radio overlay`)
  if (globalShortcut.register(TALK_HOTKEY, () => voice.toggleTalk()))
    console.log(`[voice] ${TALK_HOTKEY} = push-to-talk fallback (press, talk, press again)`)
  console.log(`[env] ${envFile ? `GP_* settings from ${envFile}` : `no ${join(GP_HOME, '.env')}`}`)
  if (secrets.ignored.length)
    console.log(
      `[secrets] ignored ${secrets.ignored.join(', ')} from the shell or .env: secrets only come from Infisical`,
    )

  // Notes tab: GP's profile of him, his notes, recent sessions. Edits reach GP as [context].
  const notesData = (): NotesData => ({
    profile: history.profile(),
    notes: notes.all().map(({ id, category, track, text, source }) => ({
      id,
      category,
      track,
      text,
      source,
    })),
    sessions: recentSessionsView(history, 15).map((r) => ({
      date: String(r.date),
      program: String(r.program),
      track: String(r.track),
      type: String(r.type),
      mode: String(r.mode),
      best: (r.best as string | null) ?? null,
      result: (r.result as string | null) ?? null,
      summary: (r.summary as string | null) ?? null,
    })),
  })
  ipcMain.handle(IPC.notesGet, () => notesData())
  const careersInfo = (): CareersInfo => ({
    careers: listCareers(history),
    unassigned: unassignedSeasons(history),
  })
  const careerChange = (f: () => unknown): CareersInfo | { error: string } => {
    try {
      f()
      void sync?.sync()
      return careersInfo()
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) }
    }
  }
  ipcMain.handle(IPC.careers, () => careersInfo())
  ipcMain.handle(IPC.careerMerge, (_e, fromId: string, intoId: string) =>
    careerChange(() => mergeCareers(history, fromId, intoId)),
  )
  ipcMain.handle(IPC.settingsGet, (): AppSettings => settings.get())
  ipcMain.handle(IPC.settingsSave, (_e, patch: SettingsPatch): AppSettings | { error: string } => {
    try {
      const before = settings.get()
      const after = settings.set(patch)
      if (JSON.stringify(before.radio) !== JSON.stringify(after.radio))
        engineer.addContext(
          `The driver changed his radio settings. From now on:${radioPrefsText(after.radio) || ' the defaults (normal chattiness, encouragement on, lost places called).'}`,
        )
      if (after.keepRecordings !== before.keepRecordings) afterIngest()
      return after
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) }
    }
  })
  ipcMain.handle(IPC.voiceTest, () => voice.testLine())
  ipcMain.handle(IPC.setProgram, (_e, uid: string, program: Program) => {
    try {
      setProgram(history, uid, program)
      void sync?.sync()
      return sessionDetail(history, uid, sync?.pendingUids()) ?? { error: 'No such session' }
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) }
    }
  })
  ipcMain.handle(
    IPC.dataInfo,
    (): DataInfo => ({
      sessions: (history.db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n,
      firstSyncAt: sync?.firstSyncAt() ?? null,
      recordingsKept: settings.get().keepRecordings,
      recordingsOverride: process.env.GP_KEEP_RECORDINGS !== undefined,
    }),
  )
  ipcMain.handle(IPC.sessions, (_e, f?: SessionFilter): SessionListItem[] =>
    listSessions(history, f ?? {}, sync?.pendingUids()),
  )
  ipcMain.handle(IPC.sessionDetail, (_e, uid: string): SessionDetail | null =>
    sessionDetail(history, uid, sync?.pendingUids()),
  )
  ipcMain.handle(
    IPC.careerAssign,
    (_e, link: number, to: { careerId: string } | { newCareer: string }) =>
      careerChange(() => assignSeason(history, link, to)),
  )
  ipcMain.handle(IPC.careerRename, (_e, id: string, name: string) =>
    careerChange(() => renameCareer(history, id, name)),
  )
  ipcMain.handle(IPC.profileSave, (_e, text: string) => {
    history.setProfile(text, 'driver')
    engineer.addContext(`The driver edited your profile of him. It now reads: ${text.trim()}`)
    return notesData()
  })
  ipcMain.handle(IPC.noteAdd, (_e, n: { category: NoteCategory; text: string; track?: string }) => {
    const note = notes.add({
      category: n.category,
      text: n.text,
      source: 'driver',
      track: n.track ?? null,
    })
    engineer.addContext(`He added a note for you to remember (id ${note.id}): ${note.text}`)
    return notesData()
  })
  ipcMain.handle(IPC.noteRemove, (_e, id: string) => {
    if (notes.remove(id)) engineer.addContext(`He deleted note ${id}; forget it.`)
    return notesData()
  })

  ipcMain.handle(IPC.toggleRecording, () => toggleRecording())
  ipcMain.handle(IPC.toggleOnTop, () => {
    if (!win) return false
    win.setAlwaysOnTop(!win.isAlwaysOnTop(), 'floating')
    return win.isAlwaysOnTop()
  })

  const sec = await secrets.refresh()
  console.log(
    `[secrets] ${sec.configured ? `${sec.source}${sec.fetchedAt ? ` (fetched ${sec.fetchedAt})` : ''}${sec.error ? `, ${sec.error}` : ''}` : 'Infisical not set up'}; found ${
      Object.entries(sec.found)
        .filter(([, v]) => v)
        .map(([k]) => k)
        .join(', ') || 'none'
    }`,
  )
  startSync()
  outputDevice.start()
  elevenCredits.start()
  ipcMain.handle(IPC.secretsStatus, () => secrets.status())
  ipcMain.handle(IPC.secretsSave, async (_e, cfg) => {
    try {
      secrets.saveConfig(cfg)
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) }
    }
    const st = await secrets.refresh()
    voice.reloadKeys()
    startSync()
    void elevenCredits.refresh()
    return st
  })
  ipcMain.handle(IPC.status, (): StatusInfo => {
    const snap = state.snapshot()
    const v = voice.info()
    const ago = lastPacketAt ? Date.now() - lastPacketAt : null
    return {
      at: new Date().toISOString(),
      game: {
        receiving: ago !== null && ago < 3000,
        lastPacketAgoMs: ago,
        packetsPerSecond: snap.packetsPerSecond,
        port: PORT,
        mode: snap.session
          ? (GAME_MODES[snap.session.gameMode] ?? `mode #${snap.session.gameMode}`)
          : null,
        track: snap.session?.track ?? null,
        sessionType: snap.session?.sessionType ?? null,
      },
      recording: recordingState(),
      mic: {
        permission: micAccess(),
        running: v.micRunning,
      },
      controller: {
        connected: v.controller !== null,
        transport: v.controller,
        pushToTalk: v.pushToTalk,
      },
      voice: { stt: v.stt, sttFallbackReady: v.sttFallbackReady, tts: v.tts, speaking: v.speaking },
      micLevel: v.micLevel,
      outputDevice: outputDevice.value,
      claude: { ...claudeStat, auth: claudeBlocked() ? 'none' : 'setup token' },
      elevenLabs: elevenCredits.value,
      secrets: secrets.status(),
      database: { configured: !!sync, ...(sync?.localStatus() ?? emptySync) },
    }
  })
  ipcMain.handle(IPC.secretsTest, (_e, cfg) => secrets.test(cfg))
  ipcMain.handle(IPC.secretsClear, () => {
    secrets.clear()
    voice.reloadKeys()
    return secrets.status()
  })

  await listener.start()
  console.log(`[udp] listening on 0.0.0.0:${PORT}`)
  if (SMOKE) {
    createWindow()
    chatWin = createChatWindow()
    radioCard?.create()
    await smokeTest()
    return
  }
  // Recordings from earlier runs (or ones the app quit before reading) go into the history.
  queueHistory(async () => {
    const rs = await backfill(history, RECORDINGS_DIR, {
      skip: (p) => p === writerPath,
      onResult: logIngest,
    })
    afterIngest()
    // New sessions, plus recent ones whose debrief failed last time.
    await debrief([...new Set([...history.undebriefed(), ...rs.flatMap((r) => r.ids)])])
  })
  createWindow()
  // Pre-create the overlay (hidden) and warm the engineer so the first answer is quick.
  chatWin = createChatWindow()
  radioCard?.create()
  engineer.start()
  voice.start()
  startUpdater()
  startPreflight()

  // 10 Hz is plenty for a dashboard; the store itself ingests at full rate.
  setInterval(() => {
    state.tick()
    if (!win) return
    const msg: SnapshotMessage = {
      race: state.snapshot(),
      listener: {
        port: PORT,
        received: listener.stats.received,
        parsed: listener.stats.parsed,
        rejected: listener.stats.rejected as Record<string, number>,
      },
      recording: recordingState(),
    }
    win.webContents.send(IPC.snapshot, msg)
  }, 100)
})

// Self-updater: GitHub Releases -> ~/Documents/GP/updates -> helper-script swap (updater.ts).
const toDash = (s: UpdateState) => win?.webContents.send(IPC.updateState, s)
const updater = new Updater({
  currentVersion: BUILD.version,
  // .../GP.app/Contents/MacOS/GP -> .../GP.app
  appPath: app.isPackaged ? resolve(app.getPath('exe'), '..', '..', '..') : null,
  packaged: app.isPackaged,
  dir: join(GP_HOME, 'updates'),
  ...(process.env.GP_UPDATE_FEED ? { feed: process.env.GP_UPDATE_FEED } : {}),
  isIdle: () => Date.now() - lastPacketAt > UPDATE_IDLE_MS,
  onState: (s) => {
    toDash(s)
    // Only for the end-to-end updater test in CI: install as soon as it's ready.
    if (s.phase === 'ready' && process.env.GP_UPDATE_AUTO_INSTALL === '1') void installUpdate()
  },
  log: (l) => console.log(l),
})

async function installUpdate(): Promise<string | null> {
  const err = await updater.install(process.pid)
  if (!err) app.quit()
  return err
}

function startPreflight(): void {
  ipcMain.handle(IPC.preflight, async () => {
    // Re-checking means "look again": fetch the secrets fresh so a key added in Infisical
    // since start-up shows up here and reaches the voice without a restart.
    if (secrets.status().configured) {
      await secrets.refresh()
      voice.reloadKeys()
      void elevenCredits.refresh()
    }
    return {
      checks: await preflight({
        home: GP_HOME,
        port: PORT,
        telemetryAgeMs: () => (lastPacketAt ? Date.now() - lastPacketAt : null),
        micAccess,
        secrets: () => secrets.status(),
        database: async () => (sync ? sync.check() : null),
      }),
      firstRun: !secrets.status().configured,
    }
  })
  ipcMain.on(IPC.relaunch, () => {
    app.relaunch()
    app.quit()
  })
}

function startUpdater(): void {
  ipcMain.handle(IPC.updateCheck, () => updater.check(true))
  ipcMain.handle(IPC.updateInstall, () => installUpdate())
  win?.webContents.once('did-finish-load', () => {
    toDash(updater.state)
    // Healthy = windows loaded and still running a few seconds later; tells a pending update's
    // helper script not to roll back.
    // GP_E2E_SKIP_HEALTH: the updater test's way of faking a version that won't start.
    if (process.env.GP_E2E_SKIP_HEALTH === '1') return
    setTimeout(() => void updater.reportHealthy().catch((e) => console.error('[update]', e)), 8000)
  })
  void updater
    .start(Number(process.env.GP_UPDATE_FIRST_CHECK_MS ?? 30_000))
    .catch((e) => console.error('[update]', e))
}

/** Packaging check, run by scripts/package.mjs on the built app (no Claude login needed). */
async function smokeTest(): Promise<void> {
  const r: Record<string, unknown> = { ...appInfo(), home: GP_HOME }
  const errors: string[] = []
  const check = async (name: string, fn: () => unknown) => {
    try {
      r[name] = await fn()
    } catch (e) {
      errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  const loaded = (w: BrowserWindow | null) =>
    new Promise<void>((resolve, reject) => {
      if (!w) return reject(new Error('no window'))
      if (!w.webContents.isLoading()) return resolve()
      w.webContents.once('did-finish-load', () => resolve())
      w.webContents.once('did-fail-load', (_e, _c, d) => reject(new Error(d)))
    })
  /** The version label, once the renderer has asked for it over IPC. */
  const shownVersion = async (w: BrowserWindow | null) => {
    await loaded(w)
    for (let i = 0; i < 50; i++) {
      const t = String(
        await w!.webContents.executeJavaScript("document.getElementById('ver').textContent"),
      )
      if (t.includes(BUILD.version)) return t
      await new Promise((res) => setTimeout(res, 100))
    }
    throw new Error('version label never showed')
  }
  await check('dashboardVersion', () => shownVersion(win))
  await check('overlayVersion', () => shownVersion(chatWin))
  // The radio card page and its bundled fonts load (gp-ui.css next to the renderer HTML).
  if (radioCard)
    await check('radioCard', async () => {
      const w = radioCard.window
      await loaded(w)
      const ok = await w!.webContents.executeJavaScript(
        "getComputedStyle(document.body).getPropertyValue('--gp-color-surface').trim()",
      )
      if (!ok) throw new Error('gp-ui.css not loaded')
      return ok
    })
  // The running GP owns the hotkey while the updater checks a new version beside it.
  if (!process.env.GP_SMOKE_BESIDE_RUNNING)
    await check('hotkey', () => {
      if (!globalShortcut.isRegistered(CHAT_HOTKEY))
        throw new Error(`${CHAT_HOTKEY} not registered`)
      return CHAT_HOTKEY
    })
  // node-hid's native addon (N-API prebuild) loads in this Electron.
  await check('hidDevices', () => HID.devices().length)
  await check('claude', () => {
    if (!CLAUDE_BIN) return 'SDK default (not packaged)'
    if (!existsSync(CLAUDE_BIN)) throw new Error(`missing ${CLAUDE_BIN}`)
    const v = execFileSync(CLAUDE_BIN, ['--version'], { encoding: 'utf8', timeout: 30_000 })
    return `${v.trim()} at ${CLAUDE_BIN}`
  })
  // node:sqlite opened ~/Documents/GP/gp.db (or GP_HOME) and the schema is in place.
  await check('historyDb', () => {
    history.profile()
    return join(GP_HOME, 'gp.db')
  })
  r.ok = errors.length === 0
  r.errors = errors
  console.log(`GP_SMOKE ${JSON.stringify(r)}`)
  app.exit(errors.length ? 1 : 0)
}

process.on('uncaughtException', (e) => console.error('[main] uncaught', e))
process.on('unhandledRejection', (e) => console.error('[main] unhandled rejection', e))
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
  process.on(sig, () => {
    console.log(`[main] ${sig}, quitting`)
    app.quit()
  })
app.on('before-quit', () => console.log('[main] quitting'))

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
  voice.stop()
})

app.on('window-all-closed', async () => {
  await engineer.close().catch(() => {})
  // Read at the next launch: don't hold up quitting for a few seconds of parsing.
  if (writer) await writer.close()
  await historyQueue
  history.close()
  await listener.stop()
  app.quit()
})

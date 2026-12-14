import { type LapTrace, straightAheadS } from '@gp/history'
import { type CarSnapshot, type RaceState, isDriving, sessionKind } from '@gp/telemetry'
import { DEFAULT_RADIO_PREFS, type RadioPrefs } from './persona.ts'
import { Phrasebook, shortLap, spokenLap } from './phrases.ts'
import { isStraight } from './race-calls.ts'

/**
 * Before each push lap in qualifying, practice and time trial: the time to beat and a target
 * for this lap ("Verstappen fastest, one twenty-nine four. Target nine two.").
 *
 * When: on the out lap once he's into the last part of it, or on the run from the line when
 * he goes straight into another push lap. Only on a straight, and never once he's into the
 * lap proper: nobody talks to a driver mid-lap in qualifying.
 *
 * The target is honest, not a wish: his ideal lap from his best sectors when that's quicker
 * than his best, else his best less a tenth; the fastest time when it's within four tenths of
 * that; with no lap yet, his stored best here in this car, or the fastest time.
 */

export interface LapTargetDeps {
  state: RaceState
  /** His best lap this session, to judge how long the straight ahead is. */
  refTrace?: () => LapTrace | null
  /** His stored best at this track in the car he's driving (history DB). */
  storedBest?: (trackId: number) => { lapMs: number } | null
  canTalk: () => boolean
  say: (text: string) => void
  addContext?: (text: string) => void
  prefs?: () => RadioPrefs
  log?: (line: string) => void
  now?: () => number
  random?: () => number
}

export interface LapTarget {
  /** What we say he's up against: the fastest time (holder), or his own best. */
  fastestMs: number | null
  fastestName: string | null
  /** He holds the fastest time. */
  onTop: boolean
  mineMs: number | null
  targetMs: number
}

/** From this share of the out lap on, the brief can go out (the last sector, roughly). */
const OUT_LAP_FROM = 0.6
/** Into a push lap further than this share and it's too late: he's on it. */
const PUSH_LAP_UNTIL = 0.2
/** Fastest time within this of his own target: go for it. */
const REACH_MS = 400
const WORDS_PER_S = 2.6
const TTS_START_S = 1.2

/** driverStatus values (F1 23 LapData). */
const FLYING = 1
const OUT_LAP = 3

export class LapTargets {
  /** The lap number a brief is ready for, and its text. */
  private ready: { lap: number; text: string } | null = null
  /** Laps already briefed (or skipped), so each lap gets one go. */
  private done = new Set<number>()
  private straightSince: number | null = null
  private readonly phrases: Phrasebook
  private readonly now: () => number

  constructor(private readonly d: LapTargetDeps) {
    this.now = d.now ?? Date.now
    this.phrases = new Phrasebook(d.random)
  }

  private get prefs(): RadioPrefs {
    return this.d.prefs?.() ?? DEFAULT_RADIO_PREFS
  }

  reset(): void {
    this.ready = null
    this.done.clear()
    this.straightSince = null
    this.phrases.reset()
  }

  /** The brief waiting for a straight (tests and the log). */
  get queued(): string | null {
    return this.ready?.text ?? null
  }

  /** Run at ~10 Hz. */
  tick(): boolean {
    const s = this.d.state.snapshot()
    const kind = sessionKind(s.session?.sessionType)
    if (
      !this.prefs.targetCalls ||
      !isDriving(s) ||
      (kind !== 'qualifying' && kind !== 'practice' && kind !== 'time-trial')
    )
      return false
    const me = s.cars.find((c) => c.isPlayer)
    const len = s.session?.trackLengthM ?? 0
    if (!me || me.pitStatus || !len) return false
    const share = me.lapDistanceM / len

    // Which lap the brief is for: the next one, from the last part of the out lap; the one
    // just started, on the run from the line (back-to-back push laps, or a missed out lap).
    let forLap: number | null = null
    if (me.driverStatus === OUT_LAP && share >= OUT_LAP_FROM) forLap = me.currentLap + 1
    else if (me.driverStatus === FLYING && share >= 0 && share < PUSH_LAP_UNTIL)
      forLap = me.currentLap
    if (this.ready && this.ready.lap !== forLap) {
      // No straight long enough in time. Never mid-lap.
      this.d.log?.(`[target] dropped, no straight in time: "${this.ready.text}"`)
      this.ready = null
    }
    if (forLap !== null && !this.ready && !this.done.has(forLap)) {
      this.done.add(forLap)
      const target = lapTarget(s, me, this.d.storedBest)
      const text = target ? this.line(kind, target) : null
      if (text) {
        this.ready = { lap: forLap, text }
        this.d.log?.(`[target] lap ${forLap}: queued "${text}"`)
      }
    }
    if (!this.ready) return false

    const i = this.d.state.playerInputs()
    if (!i || !isStraight(i)) {
      this.straightSince = null
      return false
    }
    this.straightSince ??= this.now()
    if (this.now() - this.straightSince < 300) return false
    const text = this.ready.text
    const ref = this.d.refTrace?.() ?? null
    const need = words(text) / WORDS_PER_S + TTS_START_S
    const left = ref
      ? straightAheadS(ref, Math.max(0, me.lapDistanceM))
      : i.speedKph > 220
        ? need
        : 0
    if (left < need || !this.d.canTalk()) return false
    this.ready = null
    this.d.log?.(`[target] said on a ${left.toFixed(1)}s straight: "${text}"`)
    this.d.say(text)
    this.d.addContext?.(`[target call] Before his lap you told him: "${text}"`)
    return true
  }

  private line(kind: ReturnType<typeof sessionKind>, t: LapTarget): string | null {
    const fast = t.fastestMs ? spokenLap(t.fastestMs) : null
    const mine = t.mineMs ? spokenLap(t.mineMs) : null
    // The target in the short form next to the last time said ("nine two").
    const nextTo = t.mineMs ?? t.fastestMs
    const target = nextTo ? shortLap(t.targetMs, nextTo) : spokenLap(t.targetMs)
    // A target that is just the fastest time again isn't worth saying twice.
    const same = !!t.fastestMs && Math.floor(t.fastestMs / 100) * 100 === t.targetMs
    const slots = {
      leader: t.fastestName,
      fast,
      mine,
      target: same ? null : target,
      full: same ? null : spokenLap(t.targetMs),
    }
    if (kind === 'time-trial') return this.phrases.pick('tt', TT_LINES, slots)
    if (t.onTop)
      return this.phrases.pick(
        'top',
        this.prefs.encouragement ? [...TOP_LINES, ...TOP_PRAISE] : TOP_LINES,
        slots,
      )
    if (!t.mineMs) return this.phrases.pick('first', FIRST_LINES, slots)
    return this.phrases.pick(
      'beat',
      kind === 'qualifying' ? [...BEAT_LINES, ...POLE_LINES] : BEAT_LINES,
      slots,
    )
  }
}

/** The time to beat and a target for his next lap; null when there's nothing to go on. */
export function lapTarget(
  s: ReturnType<RaceState['snapshot']>,
  me: CarSnapshot,
  storedBest?: (trackId: number) => { lapMs: number } | null,
): LapTarget | null {
  const tt = sessionKind(s.session?.sessionType) === 'time-trial'
  const laps = (s.player?.laps ?? []).filter((l) => l.valid && l.lapTimeMs > 0)
  const sessionBest = laps.length ? Math.min(...laps.map((l) => l.lapTimeMs)) : 0
  const mine = sessionBest || (me.bestLapMs > 0 ? me.bestLapMs : 0)
  const stored = s.session ? (storedBest?.(s.session.trackId)?.lapMs ?? 0) : 0
  const ideal = idealLap(laps)

  let fastestMs: number | null = null
  let fastestName: string | null = null
  if (!tt) {
    for (const c of s.cars) {
      if (c.isPlayer || !(c.bestLapMs > 0)) continue
      if (fastestMs === null || c.bestLapMs < fastestMs) {
        fastestMs = c.bestLapMs
        fastestName = c.name
      }
    }
  }
  const onTop = !tt && mine > 0 && (fastestMs === null || mine <= fastestMs)

  // His own number first.
  const base = mine || stored
  let target = 0
  if (base) target = ideal && ideal < base - 50 ? ideal : base - 100
  if (!tt && fastestMs && !onTop) {
    if (!target) target = fastestMs
    // The fastest time is within reach: that's the target.
    else if (fastestMs < target && fastestMs >= target - REACH_MS) target = fastestMs - 50
  }
  if (!target) return null
  // To the tenth, rounded down: "nine two" means under 1:29.3.
  target = Math.floor(target / 100) * 100

  if (tt)
    return {
      fastestMs: stored && (!mine || stored < mine) ? stored : mine || null,
      fastestName: null,
      onTop: false,
      mineMs: mine || null,
      targetMs: target,
    }
  return {
    fastestMs: onTop ? mine : fastestMs,
    fastestName: onTop ? null : fastestName,
    onTop,
    mineMs: mine || null,
    targetMs: target,
  }
}

/** Best sectors added up, from his valid laps; 0 when sector times are missing. */
export function idealLap(
  laps: { sector1Ms: number; sector2Ms: number; sector3Ms: number }[],
): number {
  const best = (k: 'sector1Ms' | 'sector2Ms' | 'sector3Ms') => {
    const xs = laps.map((l) => l[k]).filter((v) => v > 0)
    return xs.length ? Math.min(...xs) : 0
  }
  const s1 = best('sector1Ms')
  const s2 = best('sector2Ms')
  const s3 = best('sector3Ms')
  return s1 && s2 && s3 ? s1 + s2 + s3 : 0
}

const words = (t: string) => t.split(/\s+/).filter(Boolean).length

/*
 * Slots: {leader} who holds the fastest time, {fast} that time, {mine} his best, {target} the
 * target in short form next to the time before it, {full} the target in full.
 */
const BEAT_LINES = [
  '{leader} fastest, {fast}. Target {target}.',
  'Time to beat {fast}, {leader}. Target {target}.',
  'Top time {fast}, {leader}. You {mine}. Target {target}.',
  'Your best {mine}. {leader} has {fast}. Go for {target}.',
] as const
const POLE_LINES = ['Provisional pole {fast}, {leader}. Target {target}.'] as const
const FIRST_LINES = [
  '{leader} fastest, {fast}. Target this lap {full}.',
  "Time to beat {fast}, {leader}. Let's go.",
] as const
const TOP_LINES = [
  "You're fastest, {mine}. Target {target}.",
  'Still on top with {mine}. Find a bit more, {target}.',
  'P1 with {mine}. Target {target}.',
] as const
const TOP_PRAISE = ['Good lap, {mine}, top. Again, target {target}.'] as const
const TT_LINES = [
  'Best here {fast}. Target {target}.',
  'Target this lap {full}. Best {fast}.',
  "Benchmark {fast}. Let's go for {target}.",
] as const

/** Wires the lap targets up: a reset on every new session and a 10 Hz watch. */
export function attachLapTargets(deps: LapTargetDeps): { targets: LapTargets; stop: () => void } {
  const targets = new LapTargets(deps)
  const offSession = deps.state.on('sessionStarted', () => targets.reset())
  const timer = setInterval(() => targets.tick(), 100)
  return {
    targets,
    stop: () => {
      clearInterval(timer)
      offSession()
    },
  }
}

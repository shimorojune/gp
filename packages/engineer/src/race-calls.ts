import { type LapTrace, straightAheadS } from '@gp/history'
import { type CarSnapshot, type RaceState, isDriving, sessionKind } from '@gp/telemetry'
import { tenths } from './lap-coach.ts'
import { DEFAULT_RADIO_PREFS, type RadioPrefs } from './persona.ts'
import { Phrasebook, spokenLap } from './phrases.ts'

/**
 * Racecraft on the radio, only on a straight: the gap to the car ahead and behind when the
 * trend matters, whether the car behind gets DRS, and when to spend or save the battery.
 *
 * Deterministic, like the time-loss calls: no model in the loop, short repeatable lines (TTS
 * cache). The model still gets every line as context, so "how far is he?" after a call works.
 *
 * What the F1 23 feed gives us, and what it doesn't:
 * - Gaps: each car's delta to the car in front (LapData), so the gap behind is the gap of the
 *   car behind to us. Sampled once a lap at our line crossing, which is what the trend uses.
 * - DRS for the car behind: read from his own car status (drsActivationDistance > 0 once he's
 *   eligible, drsAllowed in the zone, the flap from telemetry). Online players with private
 *   telemetry may send zeros, so under a second we also say he's in DRS range from the gap.
 * - DRS zones: not in the feed. Learnt from where any car opens DRS, so "no DRS
 *   for him" only comes once a zone has been seen.
 * - Battery: ours exactly (store %, deploy mode). The car ahead's store is real for AI cars;
 *   a car that never reports above 0 is treated as unknown.
 *
 * Target calls (setting radio.targetCalls) keep him working toward the next car the way a race
 * engineer does: who is next up once a new car is ahead ("Next up, Norris, two point one"),
 * and every few laps the gap with his last lap or our pace against his, plus a push line.
 * Worded from a pool so the same line doesn't come twice in a row.
 */

export interface RaceCallDeps {
  state: RaceState
  /** A lap to read straights from (his session best): how long the straight ahead is. */
  refTrace?: () => LapTrace | null
  /** Names a spot on the lap the way other calls do ("corner 4"). */
  locate?: (lapDistanceM: number) => string | null
  /** Nothing else on the radio right now. */
  canTalk: () => boolean
  say: (text: string) => void
  addContext?: (text: string) => void
  prefs?: () => RadioPrefs
  log?: (line: string) => void
  now?: () => number
  /** For the phrase picks and lap jitter (tests pass a fixed one). */
  random?: () => number
}

export type RaceCallKind =
  | 'drs-behind'
  | 'no-drs-behind'
  | 'attack'
  | 'ahead-low-battery'
  | 'catching'
  | 'losing-ahead'
  | 'closing-behind'
  | 'pulling-away'
  | 'save-battery'
  | 'battery-low'
  | 'next-up'
  | 'target-ahead'
  | 'target-behind'

export interface RaceCall {
  kind: RaceCallKind
  text: string
}

type Side = 'ahead' | 'behind'
type Trend = 'closing' | 'opening' | 'steady'

interface GapLog {
  carIdx: number
  stops: number
  samples: { lap: number; gapMs: number }[]
  /** The last trend we called, and the gap then. */
  called: { trend: Trend; gapMs: number; lap: number } | null
}

/** Gap change per lap that counts as a trend, by chattiness. */
const RATE_MS: Record<RadioPrefs['chattiness'], number> = { quiet: 350, normal: 200, chatty: 150 }
/** Gaps further than this don't get a trend call. */
const AHEAD_MAX_MS = 6000
const BEHIND_MAX_MS = 4000
/** Seconds between calls from here, by chattiness. */
const SPACING_MS: Record<RadioPrefs['chattiness'], number> = {
  quiet: 30_000,
  normal: 14_000,
  chatty: 9_000,
}
/** Laps before the same kind of call again (unless the situation changed). */
const REPEAT_LAPS: Record<RaceCallKind, number> = {
  'drs-behind': 2,
  'no-drs-behind': 3,
  attack: 2,
  'ahead-low-battery': 3,
  catching: 2,
  'losing-ahead': 3,
  'closing-behind': 2,
  'pulling-away': 3,
  'save-battery': 3,
  'battery-low': 4,
  // Next up is limited per car (NEXT_UP_REPEAT_LAPS), not by kind: two passes in two laps
  // both get one.
  'next-up': 0,
  'target-ahead': 2,
  'target-behind': 3,
}
/** Laps between routine target calls, by chattiness (plus sometimes one more, so it's not a clock). */
const TARGET_EVERY: Record<RadioPrefs['chattiness'], number> = { quiet: 5, normal: 3, chatty: 2 }
/** A target further than this isn't one (lapped traffic, a different race). */
const TARGET_AHEAD_MAX_MS = 20_000
/** The car behind gets the routine call only when nobody's in reach ahead and he's this close. */
const TARGET_BEHIND_MAX_MS = 3000
/** Ahead further than this and the car behind is the story. */
const AHEAD_OUT_OF_REACH_MS = 12_000
/** A new car ahead counts once it has held this long (lap 1 swaps, a pass and re-pass). */
const NEXT_UP_SETTLE_MS = 2500
/** The same car isn't announced as "next up" again within this many laps. */
const NEXT_UP_REPEAT_LAPS = 3
/** Lap times this close are "same pace". */
const SAME_PACE_MS = 100
/** A trend call that hasn't found a straight this long after the lap is old news. */
const STALE_MS = 45_000
const DRS_GAP_MS = 1000
const WORDS_PER_S = 2.6
const TTS_START_S = 1.2

export class RaceCalls {
  private logs: Record<Side, GapLog | null> = { ahead: null, behind: null }
  private pending: (RaceCall & { at: number }) | null = null
  private lastSaid = new Map<RaceCallKind, number>()
  private lastSaidAt = Number.NEGATIVE_INFINITY
  private straightSince: number | null = null
  private spokeThisStraight = false
  private offStraightSince: number | null = null
  /** null = not known yet (races start with DRS off; it comes on from lap 3). */
  private drsEnabled: boolean | null = null
  /** Lap distances near DRS zone starts, learnt from where any car opens its flap. */
  private zones: number[] = []
  private drsWas = new Map<number, boolean>()
  /** Lap the car behind last had DRS on us (carIdx -> lap). */
  private behindHadDrs = new Map<number, number>()
  /** Cars that have reported a battery above 0: their ERS figure is real. */
  private ersReal = new Set<number>()
  /** Target calls: the car ahead as last seen, and our position once it had settled. */
  private aheadWatch: { carIdx: number; since: number; settled: boolean } | null = null
  private settledPos: number | null = null
  /** Lap each car was last announced as next up (carIdx -> lap). */
  private announced = new Map<number, number>()
  /** Lap of the last target call of any kind, and laps until the next routine one. */
  private lastTargetLap = 0
  private targetEvery = 0
  private readonly phrases: Phrasebook
  private readonly now: () => number

  constructor(private readonly d: RaceCallDeps) {
    this.now = d.now ?? Date.now
    this.phrases = new Phrasebook(d.random)
  }

  private get prefs(): RadioPrefs {
    return this.d.prefs?.() ?? DEFAULT_RADIO_PREFS
  }

  reset(): void {
    this.logs = { ahead: null, behind: null }
    this.pending = null
    this.lastSaid.clear()
    this.lastSaidAt = Number.NEGATIVE_INFINITY
    this.straightSince = null
    this.spokeThisStraight = false
    this.offStraightSince = null
    this.drsEnabled = null
    this.zones = []
    this.drsWas.clear()
    this.behindHadDrs.clear()
    this.ersReal.clear()
    this.aheadWatch = null
    this.settledPos = null
    this.announced.clear()
    this.lastTargetLap = 0
    this.targetEvery = 0
    this.phrases.reset()
  }

  /** The trend call waiting for a straight (tests and the log). */
  get queued(): RaceCall | null {
    return this.pending
  }

  get drsZones(): readonly number[] {
    return this.zones
  }

  /** DRSE / DRSD events: race-wide DRS on or off. */
  drsEvent(enabled: boolean): void {
    this.drsEnabled = enabled
  }

  /** On each of his completed laps: sample both gaps and queue a call if a trend changed. */
  lapDone(lapNumber: number): RaceCall | null {
    const s = this.d.state.snapshot()
    if (!this.on(s)) return null
    const me = s.cars.find((c) => c.isPlayer)
    if (!me) return null
    const ahead = s.cars.find((c) => c.position === me.position - 1) ?? null
    const behind = s.cars.find((c) => c.position === me.position + 1) ?? null
    const clean = !me.pitStatus && !scOut(s.session?.safetyCar)
    const a = this.sample('ahead', ahead, ahead ? me.deltaToCarInFrontMs : 0, lapNumber, clean)
    const b = this.sample('behind', behind, behind?.deltaToCarInFrontMs ?? 0, lapNumber, clean)
    // Lap 1 is a scramble; the gaps settle from lap 2.
    if (lapNumber < 2) return null
    const trend = this.prefs.raceCalls
      ? (this.trendCall('behind', behind, b, lapNumber) ??
        this.trendCall('ahead', ahead, a, lapNumber))
      : null
    const call = trend ?? (clean ? this.targetCall(me, ahead, behind, lapNumber) : null)
    if (!call) return null
    // A "next up" still waiting for its straight is fresher news than a lap summary.
    if (this.pending?.kind === 'next-up' && this.now() - this.pending.at < STALE_MS) return null
    // A trend call about the car ahead says what a target call would: it counts as one.
    if (call.kind === 'catching' || call.kind === 'losing-ahead') this.lastTargetLap = lapNumber
    this.pending = { ...call, at: this.now() }
    this.d.log?.(`[race] lap ${lapNumber}: queued "${call.text}"`)
    return call
  }

  private on(s: ReturnType<RaceState['snapshot']>): boolean {
    return (
      (this.prefs.raceCalls || this.prefs.targetCalls) &&
      isDriving(s) &&
      sessionKind(s.session?.sessionType) === 'race'
    )
  }

  /**
   * Every few laps: the car ahead as a target (gap, his last lap or our pace against his, a
   * push), or the car behind when nobody ahead is in reach.
   */
  private targetCall(
    me: CarSnapshot,
    ahead: CarSnapshot | null,
    behind: CarSnapshot | null,
    lap: number,
  ): RaceCall | null {
    if (!this.prefs.targetCalls) return null
    if (!this.targetEvery) this.targetEvery = this.cadence()
    if (lap - this.lastTargetLap < this.targetEvery) return null
    const gapAhead = ahead && !ahead.pitStatus ? me.deltaToCarInFrontMs : 0
    const gapBehind = behind && !behind.pitStatus ? behind.deltaToCarInFrontMs : 0
    let call: RaceCall | null = null
    // The car behind is the story when he's close and nobody ahead is in reach.
    if (
      behind &&
      gapBehind > 0 &&
      gapBehind <= TARGET_BEHIND_MAX_MS &&
      (!ahead || !gapAhead || gapAhead > AHEAD_OUT_OF_REACH_MS)
    )
      call = this.behindLine(me, behind, gapBehind)
    // Under a second the straight-line attack call has it.
    else if (ahead && gapAhead >= DRS_GAP_MS && gapAhead <= TARGET_AHEAD_MAX_MS)
      call = this.aheadLine(me, ahead, gapAhead)
    if (!call || !this.fresh(call.kind, lap)) return null
    this.lastTargetLap = lap
    this.targetEvery = this.cadence()
    return call
  }

  private cadence(): number {
    return TARGET_EVERY[this.prefs.chattiness] + (this.phrases.chance(0.35) ? 1 : 0)
  }

  /** Our last lap against his: + when we're quicker. Null when either lap is missing. */
  private paceVs(me: CarSnapshot, other: CarSnapshot): number | null {
    if (!(me.lastLapMs > 0) || !(other.lastLapMs > 0)) return null
    return other.lastLapMs - me.lastLapMs
  }

  private aheadLine(me: CarSnapshot, ahead: CarSnapshot, gapMs: number): RaceCall | null {
    const pace = this.paceVs(me, ahead)
    const slots = {
      name: ahead.name,
      gap: secs(gapMs),
      his: ahead.lastLapMs > 0 ? spokenLap(ahead.lastLapMs) : null,
      delta: pace !== null && Math.abs(pace) >= SAME_PACE_MS ? tenths(Math.abs(pace)) : null,
    }
    // A good lap gets said, but only when it really was one: his best of the race.
    const goodLap = this.prefs.encouragement && me.lastLapMs > 0 && me.lastLapMs === me.bestLapMs
    let pool: readonly string[]
    if (pace === null) pool = AHEAD_LINES.unknown
    else if (pace >= SAME_PACE_MS) pool = goodLap ? AHEAD_LINES.goodLap : AHEAD_LINES.quicker
    else if (pace <= -SAME_PACE_MS) pool = AHEAD_LINES.slower
    else pool = AHEAD_LINES.level
    const text = this.phrases.pick('target-ahead', pool, slots)
    return text ? { kind: 'target-ahead', text } : null
  }

  private behindLine(me: CarSnapshot, behind: CarSnapshot, gapMs: number): RaceCall | null {
    const pace = this.paceVs(me, behind)
    const slots = {
      name: behind.name,
      gap: secs(gapMs),
      his: behind.lastLapMs > 0 ? spokenLap(behind.lastLapMs) : null,
      delta: pace !== null && Math.abs(pace) >= SAME_PACE_MS ? tenths(Math.abs(pace)) : null,
    }
    const pool =
      pace === null
        ? BEHIND_LINES.unknown
        : pace >= SAME_PACE_MS
          ? BEHIND_LINES.quicker
          : pace <= -SAME_PACE_MS
            ? BEHIND_LINES.slower
            : BEHIND_LINES.level
    const text = this.phrases.pick('target-behind', pool, slots)
    return text ? { kind: 'target-behind', text } : null
  }

  /**
   * Watches who is directly ahead. Once a new car has held there (we passed someone, or the
   * car ahead pitted), "next up" goes in the queue. A car ahead because we lost a place is
   * left to the engineer's position call.
   */
  private watchAhead(s: ReturnType<RaceState['snapshot']>, me: CarSnapshot): void {
    if (!this.prefs.targetCalls) return
    if (me.pitStatus || scOut(s.session?.safetyCar) || !me.position) {
      this.aheadWatch = null
      this.settledPos = null
      return
    }
    const ahead = s.cars.find((c) => c.position === me.position - 1) ?? null
    const idx = ahead?.carIdx ?? -1
    const w = this.aheadWatch
    if (!w || w.carIdx !== idx) {
      // First look at the order: nothing has changed yet, just remember it.
      this.aheadWatch = { carIdx: idx, since: this.now(), settled: !w }
      if (!w) this.settledPos = me.position
      return
    }
    if (w.settled || this.now() - w.since < NEXT_UP_SETTLE_MS) return
    w.settled = true
    const from = this.settledPos
    this.settledPos = me.position
    const lap = me.currentLap
    if (from === null || me.position > from || lap < 2) return
    const last = this.announced.get(idx)
    if (last !== undefined && lap - last < NEXT_UP_REPEAT_LAPS) return
    const call = this.nextUpLine(s, me, ahead, from > me.position)
    if (!call) return
    this.announced.set(idx, lap)
    this.lastTargetLap = lap
    this.pending = { ...call, at: this.now() }
    this.d.log?.(`[race] lap ${lap}: queued "${call.text}"`)
  }

  private nextUpLine(
    s: ReturnType<RaceState['snapshot']>,
    me: CarSnapshot,
    ahead: CarSnapshot | null,
    gained: boolean,
  ): RaceCall | null {
    if (!ahead) {
      // Into the lead: the target is the gap behind.
      const behind = s.cars.find((c) => c.position === me.position + 1)
      const gap = behind?.deltaToCarInFrontMs ?? 0
      const text = this.phrases.pick('lead', LEAD_LINES, {
        name: behind?.name,
        gap: gap > 0 ? secs(gap) : null,
      })
      return text ? { kind: 'next-up', text } : null
    }
    const gap = me.deltaToCarInFrontMs
    if (!(gap > 0) || gap > TARGET_AHEAD_MAX_MS) return null
    const team = TEAM_SPOKEN[ahead.teamId]
    const text = this.phrases.pick(
      'next-up',
      gained && this.prefs.encouragement ? [...NEXT_UP_LINES, ...NEXT_UP_GAINED] : NEXT_UP_LINES,
      {
        name: ahead.name,
        gap: secs(gap),
        // Teammates share a team name: say the name only.
        team: ahead.teamId !== me.teamId ? team : null,
        his: ahead.lastLapMs > 0 ? spokenLap(ahead.lastLapMs) : null,
      },
    )
    return text ? { kind: 'next-up', text } : null
  }

  private sample(
    side: Side,
    car: CarSnapshot | null,
    gapMs: number,
    lap: number,
    clean: boolean,
  ): GapLog | null {
    if (!car || car.pitStatus || car.driverStatus === 0 || gapMs <= 0) {
      this.logs[side] = null
      return null
    }
    let log = this.logs[side]
    // A different car, or he stopped since: the old trend is about something else.
    if (!log || log.carIdx !== car.carIdx || log.stops !== car.numPitStops) {
      log = { carIdx: car.carIdx, stops: car.numPitStops, samples: [], called: null }
      this.logs[side] = log
    }
    if (!clean) {
      log.samples = []
      return log
    }
    log.samples.push({ lap, gapMs })
    log.samples = log.samples.slice(-4)
    return log
  }

  private trendCall(
    side: Side,
    car: CarSnapshot | null,
    log: GapLog | null,
    lap: number,
  ): RaceCall | null {
    if (!car || !log || log.samples.length < 3) return null
    const xs = log.samples
    const first = xs[0]!
    const last = xs.at(-1)!
    const rate = (last.gapMs - first.gapMs) / (last.lap - first.lap || 1)
    // Both of the last two laps have to point the same way: one lap in traffic isn't a trend.
    const d1 = xs.at(-1)!.gapMs - xs.at(-2)!.gapMs
    const d2 = xs.at(-2)!.gapMs - xs.at(-3)!.gapMs
    const min = RATE_MS[this.prefs.chattiness]
    let trend: Trend = 'steady'
    if (rate <= -min && d1 < 0 && d2 < 0) trend = 'closing'
    else if (rate >= min && d1 > 0 && d2 > 0) trend = 'opening'
    const gap = last.gapMs
    const prev = log.called
    if (trend === 'steady') {
      if (prev && prev.trend !== 'steady') log.called = { trend, gapMs: gap, lap }
      return null
    }
    // Same trend as last call: only again once the gap has moved a full second more.
    if (prev && prev.trend === trend && Math.abs(prev.gapMs - gap) < 1000) return null
    const name = car.name
    const per = tenths(Math.abs(rate))
    let call: RaceCall | null = null
    if (side === 'ahead' && gap <= AHEAD_MAX_MS) {
      call =
        trend === 'closing'
          ? { kind: 'catching', text: `${name}, ${secs(gap)} ahead. Taking ${per} a lap.` }
          : // Losing touch only matters while he's still in reach.
            gap <= 3000
            ? { kind: 'losing-ahead', text: `${name} pulling away, ${per} a lap. Push.` }
            : null
    }
    if (side === 'behind' && gap <= BEHIND_MAX_MS) {
      call =
        trend === 'closing'
          ? { kind: 'closing-behind', text: `${name} behind, ${secs(gap)}. Closing ${per} a lap.` }
          : {
              kind: 'pulling-away',
              text: `Gap to ${name} ${secs(gap)}, growing.${this.prefs.encouragement ? ' Good job.' : ''}`,
            }
    }
    if (this.prefs.chattiness === 'quiet' && call?.kind === 'pulling-away') call = null
    if (!call || !this.fresh(call.kind, lap)) return null
    log.called = { trend, gapMs: gap, lap }
    return call
  }

  private fresh(kind: RaceCallKind, lap: number): boolean {
    const at = this.lastSaid.get(kind)
    return at === undefined || lap - at >= REPEAT_LAPS[kind]
  }

  /** Run at ~10 Hz. Says at most one thing per straight. */
  tick(): boolean {
    const s = this.d.state.snapshot()
    if (s.status === 'live') this.learn(s.cars)
    const p = this.pending
    if (p && this.now() - p.at > STALE_MS) {
      this.d.log?.(`[race] dropped, no straight in time: "${p.text}"`)
      this.pending = null
    }
    if (!this.on(s)) return false
    const me = s.cars.find((c) => c.isPlayer)
    if (me) this.watchAhead(s, me)
    if (!me || me.pitStatus || scOut(s.session?.safetyCar)) return false
    const i = this.d.state.playerInputs()
    const straight = !!i && isStraight(i)
    if (!straight) {
      this.straightSince = null
      this.offStraightSince ??= this.now()
      // A lift for a kink isn't a new straight.
      if (this.now() - this.offStraightSince > 1000) this.spokeThisStraight = false
      return false
    }
    this.offStraightSince = null
    this.straightSince ??= this.now()
    if (this.now() - this.straightSince < 300 || this.spokeThisStraight) return false
    if (this.now() - this.lastSaidAt < SPACING_MS[this.prefs.chattiness]) return false
    // A new car ahead is the news of the moment; then what's happening on this straight.
    const call =
      (this.pending?.kind === 'next-up' ? this.pending : null) ??
      (this.prefs.raceCalls ? this.live(s, me) : null) ??
      this.pending
    if (!call) return false
    // Long enough to finish the line before the braking zone (without a reference lap: assume
    // a straight once he's well up to speed).
    const ref = this.d.refTrace?.() ?? null
    const need = words(call.text) / WORDS_PER_S + TTS_START_S
    const left = ref ? straightAheadS(ref, me.lapDistanceM) : i!.speedKph > 220 ? need : 0
    if (left < need || !this.d.canTalk()) return false
    if (call === this.pending) this.pending = null
    this.lastSaid.set(call.kind, me.currentLap)
    this.lastSaidAt = this.now()
    this.spokeThisStraight = true
    this.d.log?.(`[race] said on a ${left.toFixed(1)}s straight: "${call.text}"`)
    this.d.say(call.text)
    this.d.addContext?.(`[race call] On the straight you told him: "${call.text}"`)
    return true
  }

  /** Learn DRS zones and which cars report a real battery, from every car. */
  private learn(cars: CarSnapshot[]): void {
    for (const c of cars) {
      if (c.ersPercent > 0) this.ersReal.add(c.carIdx)
      if (c.drsAllowed || c.drsOpen) this.drsEnabled = this.drsEnabled ?? true
      // A flap opening is inside a zone for sure (drsAllowed may come on earlier).
      const was = this.drsWas.get(c.carIdx) ?? false
      if (c.drsOpen && !was && !c.pitStatus && c.lapDistanceM > 0) {
        if (!this.zones.some((z) => Math.abs(z - c.lapDistanceM) < 300))
          this.zones.push(c.lapDistanceM)
      }
      this.drsWas.set(c.carIdx, c.drsOpen)
    }
  }

  private inZone(distM: number): boolean {
    return this.zones.some((z) => distM >= z - 300 && distM <= z + 500)
  }

  /** What's happening right now on this straight, most important first. */
  private live(s: ReturnType<RaceState['snapshot']>, me: CarSnapshot): RaceCall | null {
    const lap = me.currentLap
    if (lap < 2) return null
    const player = s.player
    const ersAssist = s.session?.ersAssist ?? false
    const ers = player?.ersPercent ?? 0
    const mode = player?.ersMode ?? 0
    const behind = s.cars.find((c) => c.position === me.position + 1)
    const ahead = s.cars.find((c) => c.position === me.position - 1)
    const gapBehind = behind && !behind.pitStatus ? behind.deltaToCarInFrontMs : 0
    const gapAhead = ahead && !ahead.pitStatus ? me.deltaToCarInFrontMs : 0
    const drsOn = this.drsEnabled !== false
    const out: RaceCall[] = []

    // The car behind and DRS.
    if (behind && gapBehind > 0 && drsOn) {
      const has =
        behind.drsInM > 0 ||
        behind.drsAllowed ||
        behind.drsOpen ||
        // Private telemetry sends zeros: judge it on the gap.
        (gapBehind < DRS_GAP_MS && !this.ersReal.has(behind.carIdx) && this.inZone(me.lapDistanceM))
      if (has && gapBehind < 1500) {
        this.behindHadDrs.set(behind.carIdx, lap)
        out.push({
          kind: 'drs-behind',
          text:
            !ersAssist && ers >= 25
              ? `${behind.name} has DRS. Deploy, defend.`
              : `${behind.name} has DRS. Defend the inside.`,
        })
      } else if (!has && gapBehind < 1800 && this.inZone(me.lapDistanceM) && this.drsEnabled) {
        // Only worth saying when it was close: he had it lately, or he's just outside.
        const had = this.behindHadDrs.get(behind.carIdx)
        if ((had !== undefined && lap - had <= 2) || gapBehind < 1300)
          out.push({
            kind: 'no-drs-behind',
            text: `${behind.name} ${secs(gapBehind)} behind. No DRS for him.`,
          })
      }
    }

    // Attack: within a second of the car ahead.
    if (ahead && gapAhead > 0 && gapAhead < 1000) {
      if (this.ersReal.has(ahead.carIdx) && ahead.ersPercent < 15)
        out.push({
          kind: 'ahead-low-battery',
          text: `${ahead.name} is low on battery. Attack now.`,
        })
      else if (!ersAssist && ers >= 30 && mode !== 3)
        out.push({
          kind: 'attack',
          text: `${ahead.name} ${secs(gapAhead)} ahead. Overtake mode, go.`,
        })
    }

    // Battery: spending it with nobody near, or running out.
    const near = (gapAhead > 0 && gapAhead < 1500) || (gapBehind > 0 && gapBehind < 1500)
    if (!ersAssist && player) {
      if (mode === 3 && !near && ers < 60) {
        const where = this.longestStraight(me.lapDistanceM)
        out.push({
          kind: 'save-battery',
          text: where
            ? `Nobody close. Save the battery for after ${where}.`
            : 'Nobody close. Overtake mode off, save the battery.',
        })
      } else if (ers < 12 && !near)
        out.push({ kind: 'battery-low', text: 'Battery low. Harvest this lap.' })
    }

    return out.find((c) => this.fresh(c.kind, lap)) ?? null
  }

  /** The corner before the longest straight, if it isn't the one he's on. */
  private longestStraight(distM: number): string | null {
    const ref = this.d.refTrace?.()
    if (!ref || !this.d.locate) return null
    let best = { at: -1, s: 0 }
    for (let i = 0; i < ref.speed.length; i++) {
      const m = i * ref.binM
      const flatHere = straightAheadS(ref, m) > 0
      const flatBefore = i > 0 && straightAheadS(ref, m - ref.binM) > 0
      if (!flatHere || flatBefore) continue
      const len = straightAheadS(ref, m)
      if (len > best.s) best = { at: m, s: len }
    }
    if (best.at < 0) return null
    // He's on it now: nothing to save for.
    if (distM >= best.at && distM <= best.at + best.s * 80) return null
    return this.d.locate(best.at - ref.binM * 3) ?? null
  }
}

const scOut = (sc: string | undefined) => !!sc && sc !== 'None'

/** Flat out and pointing straight: the radio's "on a straight" test. */
export function isStraight(i: {
  throttle: number
  brake: number
  steer: number
  speedKph: number
}): boolean {
  return i.throttle >= 0.9 && i.brake < 0.05 && Math.abs(i.steer) < 0.12 && i.speedKph > 100
}

/** Team names as said on the radio. Unknown teams (F2, My Team) get none. */
const TEAM_SPOKEN: Record<number, string> = {
  0: 'Mercedes',
  1: 'Ferrari',
  2: 'Red Bull',
  3: 'Williams',
  4: 'Aston',
  5: 'Alpine',
  6: 'AlphaTauri',
  7: 'Haas',
  8: 'McLaren',
  9: 'Alfa',
}

/*
 * The lines. Slots: {name} the other driver, {gap} spoken gap, {his} his last lap spoken,
 * {delta} the lap time difference ("three tenths"), {team}. A template is only used when
 * every slot it names is known. One fact and at most one instruction, ~8-12 words: GP's dry
 * radio voice, no jokes that aren't his.
 */
const NEXT_UP_LINES = [
  'Next up, {name}. {gap} ahead.',
  'Next is {name}, the {team}. {gap}.',
  '{name} next, {gap} up the road. Go get him.',
  "Car ahead now {name}, {gap}. Let's go get him.",
  '{name} is next, {gap}. He did {his}.',
  'Next target {name}, {gap} ahead.',
] as const
/** Only after he made a place himself. */
const NEXT_UP_GAINED = [
  'Good move. Next up {name}, {gap}.',
  'Well done. {name} next, {gap} ahead.',
] as const
const LEAD_LINES = [
  "You're leading. {name} {gap} behind.",
  "That's the lead. {name}, {gap} behind. Head down.",
  'P1. Gap to {name} {gap}. Keep it clean.',
] as const
const AHEAD_LINES = {
  quicker: [
    "{name}, {gap} ahead. You're {delta} a lap quicker.",
    "{gap} to {name}. He did {his}. Let's go get him.",
    '{name} {gap} ahead, {delta} slower than you. Keep pushing.',
    'Gap to {name} {gap}. You have the pace, go get him.',
  ],
  goodLap: [
    "Good lap. {gap} to {name}, you're {delta} quicker.",
    'Best lap of your race. {name} {gap} ahead.',
    "That's the pace. {name}, {gap}. Go get him.",
  ],
  level: [
    '{name}, {gap} ahead. Same pace, find a tenth.',
    "{gap} to {name}. He did {his}, you're matching him.",
    'Target {name}, {gap}. Lap times level. Keep chipping away.',
  ],
  slower: [
    '{name} {gap} ahead, {delta} a lap quicker. Stay with him.',
    '{gap} to {name}. He did {his}. Clean laps, stay in touch.',
    "{name}, {gap}. He's {delta} quicker. Keep it tidy.",
  ],
  unknown: ['{name}, {gap} ahead. Keep pushing.', "Gap to {name} {gap}. Let's go get him."],
} as const
const BEHIND_LINES = {
  quicker: [
    "{name} {gap} behind. You're {delta} a lap quicker.",
    'Gap behind {gap}, {name}. You have the pace.',
  ],
  level: ['{name} {gap} behind, same pace. Keep it clean.', 'Gap behind {gap}. {name} did {his}.'],
  slower: [
    '{name} {gap} behind, {delta} quicker. Hit your marks.',
    'Gap behind {gap}. {name} did {his}. Tidy laps.',
  ],
  unknown: ['{name} {gap} behind. Keep it clean.'],
} as const

const words = (t: string) => t.split(/\s+/).filter(Boolean).length

const NUM = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
  'twenty',
]

/** 2400 -> "two point four", 800 -> "point eight", 12300 -> "twelve seconds". Spoken, for the TTS cache. */
export function secs(ms: number): string {
  const t = Math.round(ms / 100)
  if (t >= 100) {
    const s = Math.round(ms / 1000)
    return `${NUM[s] ?? s} seconds`
  }
  const whole = Math.floor(t / 10)
  const tenth = t % 10
  if (whole === 0) return `point ${NUM[Math.max(1, tenth)]}`
  if (whole === 1 && !tenth) return 'one second'
  return tenth ? `${NUM[whole]} point ${NUM[tenth]}` : `${NUM[whole]} seconds`
}

/**
 * Wires the race calls up: a gap sample on each of his laps, DRS on/off events, a reset on
 * every new session, and a 10 Hz watch for the straight. Returns the caller and a stop.
 */
export function attachRaceCalls(deps: RaceCallDeps): { calls: RaceCalls; stop: () => void } {
  const calls = new RaceCalls(deps)
  const offLap = deps.state.on('lapCompleted', (l) => {
    if (l.isPlayer) calls.lapDone(l.lapNumber)
  })
  const offEvent = deps.state.on('event', (e) => {
    if (e.details.code === 'DRSE') calls.drsEvent(true)
    if (e.details.code === 'DRSD') calls.drsEvent(false)
  })
  const offSession = deps.state.on('sessionStarted', () => calls.reset())
  const timer = setInterval(() => calls.tick(), 100)
  return {
    calls,
    stop: () => {
      clearInterval(timer)
      offLap()
      offEvent()
      offSession()
    },
  }
}

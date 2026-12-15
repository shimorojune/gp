import { formatLapTime } from '@gp/shared'
import {
  INFRINGEMENT_TYPES,
  PENALTY_TYPES,
  type RaceState,
  inGarage,
  isDriving,
  sessionKind,
} from '@gp/telemetry'
import { IncidentDetector, type IncidentMemory } from './incidents.ts'
import { type RadioPrefs, SILENT } from './persona.ts'
import type { EngineerSession, Reply } from './session.ts'
import type { PitPlan } from './strategy.ts'
import { paceTargetsView } from './views.ts'

export interface CallInfo {
  /** Safety car, a penalty to serve: say it now, even mid-corner, and cut anything else. */
  urgent: boolean
}

export interface RadioOptions {
  /** Called with each radio call the engineer decides to make (not silent ones). */
  onCall?: (reply: Reply, info: CallInfo) => void
  /** Minimum gap between automatic checks, in ms of wall time. Events in between are batched. */
  minGapMs?: number
  /** A position change has to hold this long before it counts (swaps back and forth, lap 1). */
  settleMs?: number
  /** How often to look at the player's position. */
  pollMs?: number
  /**
   * Called the moment the player's position changes (before the check comes back), so the
   * voice can cut off anything it was saying about the old order.
   */
  onPositionChange?: (from: number, to: number) => void
  now?: () => number
  /** Extra text for the player's lap event, e.g. "New personal best at this track". */
  lapNote?: (lap: { lapTimeMs: number; valid: boolean }) => string | null
  /** Names a spot on the lap ("corner 4") for incident calls. */
  locate?: (lapDistanceM: number) => string | null
  /** Incidents kept across sessions (history DB), so repeats at a spot add up. */
  incidentMemory?: IncidentMemory
  /** The agreed pit plan (set_pit_plan): the radio calls him in from it. */
  pitPlan?: PitPlan
  /** The driver's radio settings: chattiness spaces routine checks, lost places can be muted. */
  prefs?: () => RadioPrefs
}

/** Routine checks are spaced by chattiness: normal uses minGapMs. */
const GAP_FACTOR: Record<RadioPrefs['chattiness'], number> = { quiet: 2.5, normal: 1, chatty: 0.6 }

interface Queued {
  text: string
  kind: 'position' | 'urgent' | 'other'
}

/**
 * Feeds race events to the engineer as [event] turns (which run on the cheap check model).
 * Events are batched: at most one check in flight, at least `minGapMs` apart, and anything
 * that happens meanwhile goes into the next check as one message.
 * Phase 5 replaces this with deterministic callouts and an attention budget.
 */
export function attachRadio(state: RaceState, engineer: EngineerSession, opts: RadioOptions = {}) {
  const minGapMs = opts.minGapMs ?? 8000
  const settleMs = opts.settleMs ?? 2000
  const pollMs = opts.pollMs ?? 500
  const now = opts.now ?? Date.now
  let queued: Queued[] = []
  /** Bumped on every position change; a check that started before one is stale. */
  let positionVersion = 0
  let inFlight = false
  let lastSentAt = Number.NEGATIVE_INFINITY
  let timer: ReturnType<typeof setTimeout> | null = null
  let closed = false

  const schedule = () => {
    if (closed || inFlight || timer || !queued.length) return
    const urgent = queued.some((q) => q.kind !== 'other')
    const gap = minGapMs * GAP_FACTOR[opts.prefs?.().chattiness ?? 'normal']
    const wait = urgent ? 0 : Math.max(0, lastSentAt + gap - now())
    timer = setTimeout(flush, wait)
  }
  const flush = () => {
    timer = null
    if (closed || inFlight || !queued.length) return
    // Keep the latest few if a lot piled up (lap 1 scrambles).
    const batch = queued.slice(-4)
    const dropped = queued.length - batch.length
    queued = []
    inFlight = true
    lastSentAt = now()
    const version = positionVersion
    const urgent = batch.some((q) => q.kind === 'urgent')
    const text = `${dropped ? `(${dropped} earlier events skipped) ` : ''}${batch.map((q) => q.text).join(' ')}`
    engineer
      .notify(text)
      .then((r) => {
        // The order changed while he was thinking: this call is about the old race. The
        // change is queued, so the next check covers it.
        if (version !== positionVersion && !urgent) return
        if (!isSilent(r.text)) opts.onCall?.({ ...r, text: trimCall(r.text) }, { urgent })
      })
      .catch(() => {})
      .finally(() => {
        inFlight = false
        schedule()
      })
  }
  const push = (text: string, kind: Queued['kind'] = 'other', force = false) => {
    // Nothing to say on the radio in menus, while paused or sitting in the garage.
    if (!force && !isDriving(state.snapshot())) return
    // A newer position supersedes an older one that hasn't gone out yet.
    if (kind === 'position') queued = queued.filter((q) => q.kind !== 'position')
    queued.push({ text, kind })
    // Don't make a position change or an emergency wait out the gap between routine checks.
    if (kind !== 'other' && timer) {
      clearTimeout(timer)
      timer = null
    }
    schedule()
  }

  // Position tracking. OVTK events are unreliable (repeats, swaps, pit stops and spins never
  // send one), so diff the timing instead and only count a change once it has held.
  let reported: number | null = null
  let pending: { pos: number; since: number } | null = null
  let safetyCar: string | null = null
  let garage: boolean | null = null
  const poll = setInterval(() => {
    if (closed) return
    const s = state.snapshot()
    // Back from a run in practice or quali: a chance to debrief it before the next one.
    const g = inGarage(s)
    if (s.status === 'live') {
      if (garage === false && g) push('Back in the garage after his run.', 'other', true)
      garage = g
    }
    const sc = s.session?.safetyCar ?? null
    if (s.status === 'live' && sc && sc !== safetyCar) {
      if (safetyCar !== null)
        push(sc === 'None' ? `${safetyCar} ending, green flag soon.` : `${sc} deployed.`, 'urgent')
      safetyCar = sc
    }
    const me = s.cars.find((c) => c.isPlayer)
    if (isDriving(s) && me && sessionKind(s.session?.sessionType) === 'race') raceCalls(me)
    if (!isDriving(s) || !me?.position) return
    // Outside races the position is the timesheet: it moves when others set laps, not when
    // anyone passes him. The lap events carry it instead.
    if (sessionKind(s.session?.sessionType) !== 'race') {
      reported = null
      pending = null
      return
    }
    // In the pit lane places come and go; judge it once he's back out.
    if (me.pitStatus) return
    const pos = me.position
    if (reported === null) {
      reported = pos
      return
    }
    if (pos === reported) {
      pending = null
      return
    }
    if (!pending || pending.pos !== pos) {
      pending = { pos, since: now() }
      return
    }
    if (now() - pending.since < settleMs) return
    const from = reported
    reported = pos
    pending = null
    positionVersion++
    const name = (p: number) => s.cars.find((c) => c.position === p)?.name
    const ahead = name(pos - 1)
    const behind = name(pos + 1)
    const lost = pos > from
    const n = Math.abs(pos - from)
    const between = (lost ? range(from, pos - 1) : range(pos + 1, from))
      .map(name)
      .filter(Boolean)
      .join(', ')
    opts.onPositionChange?.(from, pos)
    const quietLoss = lost && opts.prefs?.().callLostPlaces === false
    const nextUpAuto = !lost && (opts.prefs?.().targetCalls ?? true)
    push(
      `Position change: P${from} to P${pos} (${lost ? 'lost' : 'gained'} ${n}${between ? `, ${lost ? 'passed by' : 'passed'} ${between}` : ''}). Car ahead now ${ahead ?? 'none, leading'}, behind ${behind ?? 'none'}. Earlier plans about the old order no longer apply.${quietLoss ? ' He turned lost-place calls off: no call about this loss.' : ''}${nextUpAuto ? ' A "next up" call with the new car ahead and the gap goes out on the next straight by itself: don\'t name the next car or the gap.' : ''}`,
      // A muted loss still updates the order, but waits for the next routine check.
      quietLoss ? 'other' : 'position',
    )
  }, pollMs)

  // Race calls that come from the car, not from a question: the box call, pit exit.
  let pitStatus: number | null = null
  let stops: number | null = null
  const raceCalls = (me: {
    currentLap: number
    sector: number
    pitStatus: number
    numPitStops: number
    tyreVisual: string | null
  }) => {
    const plan = opts.pitPlan
    if (
      plan?.lap &&
      me.currentLap === plan.lap &&
      me.sector === 2 &&
      plan.calledLap !== plan.lap &&
      !me.pitStatus
    ) {
      plan.calledLap = plan.lap
      push(
        `BOX THIS LAP (agreed plan: lap ${plan.lap}${plan.compound ? `, ${plan.compound}` : ''}). Call him in now: "Box, box." plus the tyre, nothing else.`,
        'urgent',
      )
    }
    // Leaving the box: the pit exit line is a penalty if he crosses it.
    if (pitStatus === 2 && me.pitStatus === 1)
      push(
        'Leaving the pit box. One line: mind the white line on pit exit, stay on the right side of it.',
        'urgent',
      )
    pitStatus = me.pitStatus
    if (stops !== null && me.numPitStops > stops) {
      plan?.clear()
      push(
        `Pit stop ${me.numPitStops} done, now on ${me.tyreVisual ?? 'new tyres'}. The pit plan is cleared: if another stop is needed, agree it (get_strategy, set_pit_plan).`,
      )
    }
    stops = me.numPitStops
  }

  // Spins and impacts, from the player's own car at ~10 Hz.
  const incidents = new IncidentDetector(opts.locate, opts.incidentMemory ?? null)
  const incidentPoll = setInterval(() => {
    if (closed) return
    const s = state.snapshot()
    const inputs = state.playerInputs()
    if (!isDriving(s) || !inputs) return
    const mx = state.latestMotionEx
    for (const line of incidents.update({
      t: now(),
      speedKph: inputs.speedKph,
      localVx: mx?.localVelocityX ?? null,
      localVz: mx?.localVelocityZ ?? null,
      damage: s.player?.damage ?? null,
      lapDistanceM: s.cars.find((c) => c.isPlayer)?.lapDistanceM,
      throttle: inputs.throttle,
      brake: inputs.brake,
      gear: s.player?.gear,
      onLap: (() => {
        const me = s.cars.find((c) => c.isPlayer)
        return !!me && me.driverStatus > 0 && me.pitStatus === 0
      })(),
    }))
      push(line, 'urgent')
  }, 100)

  const offSession = state.on('sessionStarted', () => {
    incidents.reset()
    pitStatus = null
    stops = null
    opts.pitPlan?.clear()
    // A restart or a new session: whatever was queued is about the old one.
    queued = []
    reported = null
    pending = null
    safetyCar = null
    const s = state.snapshot().session
    const isRace = sessionKind(s?.sessionType) === 'race'
    queued.push({
      text: `New session started${s ? ` (${s.track} ${s.sessionType})` : ''}: a restart or a new session. Laps, positions and gaps from before no longer apply.${
        isRace
          ? ' This is a race: before the start, brief him in a few short sentences. The strategy (get_strategy: one stop or two, target box lap, tyre), agreed with set_pit_plan; and the goal for today from the car and the season (get_team_pace, get_career in career mode): a target position and the rival to beat.'
          : ''
      }`,
      kind: 'other',
    })
  })

  const offLap = state.on('lapCompleted', (l) => {
    if (!l.isPlayer) return
    const note = opts.lapNote?.(l)
    const snap = state.snapshot()
    const race = sessionKind(snap.session?.sessionType) === 'race'
    const extra = race
      ? raceLapNotes(snap, l.lapNumber)
      : (opts.prefs?.().targetCalls ?? true)
        ? ' (The time to beat and his target for the next lap go out by themselves before it: no target or fastest-time call from you.)'
        : ''
    // Rounded to the tenth here: given milliseconds, the model reads them all out.
    push(
      `Lap ${l.lapNumber} done: ${formatLapTime(Math.round(l.lapTimeMs / 100) * 100).replace(/(\.\d)00$/, '$1')}${l.valid ? '' : ' (invalid)'}, P${l.position}${race ? '' : ' on the timesheet'}.${note ? ` ${note}` : ''}${extra}`,
    )
  })

  /** Gap trends, the pit plan countdown and race milestones, for the engineer to pick from. */
  const raceLapNotes = (snap: ReturnType<RaceState['snapshot']>, done: number): string => {
    const out: string[] = []
    const t = paceTargetsView(snap)
    if (t.chase)
      out.push(
        `Ahead: ${t.chase.driver} ${t.chase.gap}${t.chase.gapChangePerLap ? ` (${t.chase.gapChangePerLap}/lap)` : ''}${t.chase.lapsToCatchAtCurrentRate ? `, on him in ~${t.chase.lapsToCatchAtCurrentRate} laps` : ''}.`,
      )
    if (t.defend) out.push(`Behind: ${t.defend.driver} ${t.defend.gap}.`)
    // Gap trends, DRS, battery and the target car go out on their own on the straights.
    const p = opts.prefs?.()
    if ((t.chase || t.defend) && ((p?.raceCalls ?? true) || (p?.targetCalls ?? true)))
      out.push(
        '(Gap, target-car, DRS and battery calls go out automatically on the straights: no gap call from you unless it changes the plan.)',
      )
    const plan = opts.pitPlan
    if (plan?.lap && plan.lap > done) {
      const n = plan.lap - done
      out.push(
        n === 1
          ? `Box at the end of the next lap (${plan.compound ?? 'plan'}): warn him.`
          : `Pit plan: box lap ${plan.lap}, in ${n} laps.`,
      )
    }
    const total = snap.session?.totalLaps ?? 0
    if (total >= 8) {
      if (done === Math.floor(total / 2))
        out.push("Halfway: a word on where he is against today's target.")
      if (total - done === 5) out.push('Five laps to go: push him toward the target.')
    }
    return out.length ? ` ${out.join(' ')}` : ''
  }

  const offEvent = state.on('event', (e) => {
    const d = e.details
    if (d.code === 'COLL' && 'vehicle1Idx' in d) {
      const s = state.snapshot()
      const me = state.playerCarIndex
      const other = d.vehicle1Idx === me ? d.vehicle2Idx : d.vehicle2Idx === me ? d.vehicle1Idx : -1
      if (other >= 0)
        incidents.contact(now(), s.cars.find((c) => c.carIdx === other)?.name ?? 'another car')
      return
    }
    if (d.code === 'PENA' && 'penaltyType' in d) {
      const me = state.snapshot().cars.find((c) => c.isPlayer)
      // Warnings and lap invalidations come every few corners; the game shows those itself.
      if (
        !me ||
        d.vehicleIdx !== me.carIdx ||
        d.penaltyType === 5 ||
        (d.penaltyType >= 10 && d.penaltyType <= 15)
      )
        return
      const type = PENALTY_TYPES[d.penaltyType] ?? `penalty type ${d.penaltyType}`
      const why = INFRINGEMENT_TYPES[d.infringementType] ?? `infringement ${d.infringementType}`
      const secs = d.penaltyType === 4 || d.penaltyType === 1 ? ` (${d.time}s)` : ''
      // Stop-go and drive-through need action from him; time penalties can wait for a straight.
      push(`Penalty: ${type}${secs} for ${why}.`, d.penaltyType <= 1 ? 'urgent' : 'other')
      return
    }
    if ((d.code === 'SGSV' || d.code === 'DTSV') && 'vehicleIdx' in d) {
      const me = state.snapshot().cars.find((c) => c.isPlayer)
      if (me && d.vehicleIdx === me.carIdx)
        push(d.code === 'SGSV' ? 'Stop-go penalty served.' : 'Drive-through penalty served.')
      return
    }
  })

  return () => {
    closed = true
    if (timer) clearTimeout(timer)
    clearInterval(poll)
    clearInterval(incidentPoll)
    offSession()
    offLap()
    offEvent()
  }
}

/**
 * Automatic calls are one fact and maybe an instruction. The model still runs long now and
 * then, so keep the first two sentences and stop there.
 */
export function trimCall(text: string, maxSentences = 2, maxWords = 16): string {
  const words = (t: string) =>
    t
      .replace(/<[^>]*>/g, ' ')
      .split(/\s+/)
      .filter(Boolean).length
  const first = trimSentences(text, 1)
  // Two sentences that run long: the first one is the news, keep just that.
  if (words(text) > maxWords && words(first) >= 5) return first
  return trimSentences(text, maxSentences)
}

function trimSentences(text: string, maxSentences: number): string {
  // An ellipsis is a beat, not the end of a sentence.
  const parts = text
    .trim()
    .replace(/\.\.\./g, '\u2026')
    .match(/[^.!?]+(?:[.!?]+(?:\s*<break[^>]*\/>)?|$)/g)
  if (!parts || parts.length <= maxSentences) return text.trim()
  return parts
    .slice(0, maxSentences)
    .join('')
    .replace(/\s*<break[^>]*\/>\s*$/, '')
    .replace(/\u2026/g, '...')
    .trim()
}

export function isSilent(text: string): boolean {
  return text.trim().replace(/[.\s]/g, '').toLowerCase() === SILENT.replace(/[.\s]/g, '')
}

const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i)

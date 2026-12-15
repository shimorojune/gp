import type { LapTrace } from '@gp/history'
import type { RaceState } from '@gp/telemetry'
import { describe, expect, it } from 'vitest'
import { LapTargets, idealLap } from '../src/lap-targets.ts'
import { DEFAULT_RADIO_PREFS, type RadioPrefs } from '../src/persona.ts'
import { Phrasebook, shortLap, spokenLap } from '../src/phrases.ts'

/** 5000 m lap: flat out 4000-5000 m and 0-600 m (the run to the line and into turn 1). */
function trace(): LapTrace {
  const t: LapTrace = { lap: 1, binM: 20, speed: [], throttle: [], brake: [], gear: [] }
  for (let m = 0; m < 5000; m += 20) {
    const flat = m >= 4000 || m < 600
    t.speed.push(flat ? 300 : 150)
    t.throttle.push(flat ? 100 : 30)
    t.brake.push(flat ? 0 : 50)
    t.gear.push(flat ? 8 : 4)
  }
  return t
}

interface Car {
  carIdx: number
  name: string
  isPlayer: boolean
  position: number
  bestLapMs: number
  currentLap: number
  lapDistanceM: number
  driverStatus: number
  pitStatus: number
}

const car = (over: Partial<Car>): Car => ({
  carIdx: 0,
  name: 'Car',
  isPlayer: false,
  position: 1,
  bestLapMs: 0,
  currentLap: 1,
  lapDistanceM: 0,
  driverStatus: 4,
  pitStatus: 0,
  ...over,
})

interface Lap {
  lapTimeMs: number
  valid: boolean
  sector1Ms: number
  sector2Ms: number
  sector3Ms: number
}

class FakeState {
  sessionType = 'Q1'
  inputs = { throttle: 1, brake: 0, steer: 0, speedKph: 290 }
  me = car({ carIdx: 0, name: 'Rohit', isPlayer: true, position: 3, driverStatus: 3 })
  others = [
    car({ carIdx: 1, name: 'Verstappen', position: 1, bestLapMs: 89_400 }),
    car({ carIdx: 2, name: 'Leclerc', position: 2, bestLapMs: 89_700 }),
  ]
  laps: Lap[] = []
  playerInputs() {
    return this.inputs
  }
  on() {
    return () => {}
  }
  snapshot() {
    return {
      status: 'live',
      session: { sessionType: this.sessionType, trackLengthM: 5000, trackId: 3 },
      player: { laps: this.laps },
      cars: [this.me, ...this.others],
    }
  }
}

const lap = (ms: number, s1: number, s2: number, valid = true): Lap => ({
  lapTimeMs: ms,
  valid,
  sector1Ms: s1,
  sector2Ms: s2,
  sector3Ms: ms - s1 - s2,
})

function setup(prefs: Partial<RadioPrefs> = {}, stored: number | null = null) {
  const state = new FakeState()
  let t = 0
  const said: string[] = []
  const targets = new LapTargets({
    state: state as unknown as RaceState,
    refTrace: () => trace(),
    storedBest: () => (stored ? { lapMs: stored } : null),
    canTalk: () => true,
    say: (s) => said.push(s),
    prefs: () => ({ ...DEFAULT_RADIO_PREFS, ...prefs }),
    now: () => t,
    random: () => 0,
  })
  const drive = (dist: number, ms = 1000) => {
    state.me.lapDistanceM = dist
    const before = said.length
    for (let i = 0; i < ms / 100; i++) {
      t += 100
      targets.tick()
    }
    return said.slice(before)
  }
  return { state, targets, said, drive }
}

describe('spoken lap times', () => {
  it('reads them like an engineer', () => {
    expect(spokenLap(89_400)).toBe('one twenty-nine four')
    expect(spokenLap(65_000)).toBe('one oh five oh')
    expect(spokenLap(72_040)).toBe('one twelve oh')
    expect(spokenLap(58_300)).toBe('fifty-eight three')
  })

  it('short form only when it cannot be misheard', () => {
    expect(shortLap(89_200, 89_400)).toBe('nine two')
    expect(shortLap(89_900, 90_100)).toBe('one twenty-nine nine')
  })
})

describe('Phrasebook', () => {
  it('skips templates with a missing slot and does not repeat the last one', () => {
    const p = new Phrasebook(() => 0)
    const pool = ['A {x}.', 'B {x}.', 'C {y}.']
    expect(p.pick('k', pool, { x: 'one' })).toBe('A one.')
    expect(p.pick('k', pool, { x: 'one' })).toBe('B one.')
    expect(p.pick('k', pool, { x: 'one' })).toBe('A one.')
    expect(p.pick('k', ['{y}'], { x: 'one' })).toBeNull()
  })
})

describe('idealLap', () => {
  it('adds up the best sectors', () => {
    expect(idealLap([lap(90_000, 30_000, 30_000), lap(90_100, 29_800, 30_300)])).toBe(89_800)
    expect(idealLap([])).toBe(0)
  })
})

describe('LapTargets', () => {
  it('on the out lap, on the last straight: the time to beat and his target', () => {
    const r = setup()
    r.state.me.bestLapMs = 89_900
    r.state.laps = [lap(89_900, 30_000, 30_000), lap(90_100, 29_800, 30_300)]
    // Mid out lap: nothing yet.
    expect(r.drive(2000)).toEqual([])
    expect(r.targets.queued).toBeNull()
    const said = r.drive(4100)
    // Ideal 89.7 from his sectors; Verstappen's 89.4 is within four tenths: beat it.
    expect(said).toEqual(['Verstappen fastest, one twenty-nine four. Target nine three.'])
    // Once per lap.
    expect(r.drive(4500)).toEqual([])
  })

  it('first run with no lap: the fastest time and its holder', () => {
    const r = setup()
    expect(r.drive(4100)).toEqual(["Time to beat one twenty-nine four, Verstappen. Let's go."])
  })

  it('first run, with a best here from before: his own target', () => {
    const r = setup({}, 89_800)
    expect(r.drive(4100)).toEqual([
      'Verstappen fastest, one twenty-nine four. Target this lap one twenty-nine three.',
    ])
  })

  it('he is on top: his time and a target from his own sectors', () => {
    const r = setup()
    r.state.me.bestLapMs = 89_200
    r.state.laps = [lap(89_200, 29_700, 30_000), lap(89_500, 29_500, 30_100)]
    expect(r.drive(4100)).toEqual(["You're fastest, one twenty-nine two. Target nine oh."])
  })

  it('back-to-back push laps: briefed on the run from the line', () => {
    const r = setup()
    r.state.me.driverStatus = 1
    r.state.me.currentLap = 4
    r.state.me.bestLapMs = 90_500
    r.state.laps = [lap(90_500, 30_000, 30_000)]
    expect(r.drive(100)).toHaveLength(1)
    // Mid push lap: never.
    r.state.me.currentLap = 5
    expect(r.drive(2500)).toEqual([])
  })

  it('drops the brief rather than talk once the lap is under way', () => {
    const r = setup()
    // Out lap into a corner: no straight before the line.
    r.state.inputs = { throttle: 0.3, brake: 0.6, steer: 0.4, speedKph: 140 }
    r.drive(3500)
    expect(r.targets.queued).not.toBeNull()
    r.state.me.driverStatus = 1
    r.state.me.currentLap = 2
    r.drive(1500)
    expect(r.targets.queued).toBeNull()
    r.state.inputs = { throttle: 1, brake: 0, steer: 0, speedKph: 290 }
    expect(r.drive(4500)).toEqual([])
  })

  it('time trial: his best here and a target', () => {
    const r = setup({}, 88_900)
    r.state.sessionType = 'Time Trial'
    r.state.others = []
    expect(r.drive(4100)).toEqual(['Best here one twenty-eight nine. Target eight eight.'])
  })

  it('stays quiet in races and with the setting off', () => {
    const race = setup()
    race.state.sessionType = 'Race'
    expect(race.drive(4100)).toEqual([])
    const off = setup({ targetCalls: false })
    expect(off.drive(4100)).toEqual([])
  })
})

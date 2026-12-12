import type { LapTrace } from '@gp/history'
import { TypedEmitter } from '@gp/shared'
import type { RaceState } from '@gp/telemetry'
import { describe, expect, it } from 'vitest'
import { DEFAULT_RADIO_PREFS, type RadioPrefs } from '../src/persona.ts'
import { RaceCalls, secs } from '../src/race-calls.ts'

/** 0-1000 m flat out, a corner at 1000-1300 m, then flat out again to 3000 m. */
function trace(): LapTrace {
  const t: LapTrace = { lap: 1, binM: 20, speed: [], throttle: [], brake: [], gear: [] }
  for (let m = 0; m < 3000; m += 20) {
    const corner = m >= 1000 && m < 1300
    t.speed.push(corner ? 120 : 300)
    t.throttle.push(corner ? 0 : 100)
    t.brake.push(corner && m < 1100 ? 100 : 0)
    t.gear.push(corner ? 4 : 8)
  }
  return t
}

interface Car {
  carIdx: number
  name: string
  position: number
  deltaToCarInFrontMs: number
  pitStatus: number
  driverStatus: number
  numPitStops: number
  lapDistanceM: number
  currentLap: number
  drsOpen: boolean
  drsAllowed: boolean
  drsInM: number
  ersPercent: number
  ersMode: number
  isPlayer: boolean
}

const car = (over: Partial<Car>): Car => ({
  carIdx: 0,
  name: 'Car',
  position: 1,
  deltaToCarInFrontMs: 0,
  pitStatus: 0,
  driverStatus: 1,
  numPitStops: 0,
  lapDistanceM: 0,
  currentLap: 3,
  drsOpen: false,
  drsAllowed: false,
  drsInM: 0,
  ersPercent: 50,
  ersMode: 1,
  isPlayer: false,
  ...over,
})

class FakeState extends TypedEmitter<Record<string, unknown>> {
  sessionType = 'Race'
  safetyCar = 'None'
  ersAssist = false
  inputs = { throttle: 1, brake: 0, steer: 0, speedKph: 290 }
  ers = 60
  ersMode = 1
  me = car({ carIdx: 0, name: 'Rohit', position: 3, isPlayer: true, deltaToCarInFrontMs: 2500 })
  ahead = car({ carIdx: 1, name: 'Leclerc', position: 2, deltaToCarInFrontMs: 4000 })
  behind = car({ carIdx: 2, name: 'Norris', position: 4, deltaToCarInFrontMs: 3000 })
  playerInputs() {
    return this.inputs
  }
  snapshot() {
    return {
      status: 'live',
      session: {
        sessionType: this.sessionType,
        safetyCar: this.safetyCar,
        ersAssist: this.ersAssist,
      },
      player: { ersPercent: this.ers, ersMode: this.ersMode },
      cars: [this.ahead, this.me, this.behind].sort((a, b) => a.position - b.position),
    }
  }
}

function setup(prefs: Partial<RadioPrefs> = {}) {
  const state = new FakeState()
  let t = 0
  const said: string[] = []
  const context: string[] = []
  const calls = new RaceCalls({
    state: state as unknown as RaceState,
    refTrace: () => trace(),
    locate: (m) => (m > 1000 && m < 1400 ? 'corner 3' : m < 200 || m > 2800 ? 'corner 9' : null),
    canTalk: () => true,
    say: (s) => said.push(s),
    addContext: (c) => context.push(c),
    prefs: () => ({ ...DEFAULT_RADIO_PREFS, ...prefs }),
    now: () => t,
  })
  /** Cross the line: lap `n` done with these gaps (ms). */
  const lap = (n: number, gapAhead: number, gapBehind: number) => {
    state.me.deltaToCarInFrontMs = gapAhead
    state.behind.deltaToCarInFrontMs = gapBehind
    for (const c of [state.me, state.ahead, state.behind]) c.currentLap = n + 1
    return calls.lapDone(n)
  }
  /** Drive at `dist` for `ms`, ticking at 10 Hz. Returns what was said. */
  const drive = (dist: number, ms = 1000) => {
    state.me.lapDistanceM = dist
    const before = said.length
    for (let i = 0; i < ms / 100; i++) {
      t += 100
      calls.tick()
    }
    return said.slice(before)
  }
  /** A corner, so the next straight counts as a new one. */
  const corner = (ms = 2000) => {
    state.inputs = { throttle: 0, brake: 1, steer: 0.4, speedKph: 120 }
    drive(1100, ms)
    state.inputs = { throttle: 1, brake: 0, steer: 0, speedKph: 290 }
  }
  const wait = (ms: number) => {
    t += ms
  }
  return { state, calls, said, context, lap, drive, corner, wait }
}

describe('secs', () => {
  it('speaks gaps the way an engineer reads them', () => {
    expect(secs(2400)).toBe('two point four')
    expect(secs(800)).toBe('point eight')
    expect(secs(1000)).toBe('one second')
    expect(secs(3000)).toBe('three seconds')
    expect(secs(12_300)).toBe('twelve seconds')
  })
})

describe('RaceCalls gap trends', () => {
  it('calls the car behind closing, once, on a straight', () => {
    const r = setup()
    r.lap(2, 5000, 3000)
    r.lap(3, 5000, 2600)
    const call = r.lap(4, 5000, 2200)
    expect(call?.text).toBe('Norris behind, two point two. Closing four tenths a lap.')
    // Not in a corner.
    r.state.inputs = { throttle: 0.2, brake: 0.8, steer: 0.3, speedKph: 150 }
    expect(r.drive(1100)).toEqual([])
    r.state.inputs = { throttle: 1, brake: 0, steer: 0, speedKph: 290 }
    expect(r.drive(200)).toEqual(['Norris behind, two point two. Closing four tenths a lap.'])
    expect(r.context[0]).toContain('Norris behind')
    // Still closing at the same rate next lap: nothing new to say.
    expect(r.lap(5, 5000, 1800)).toBeNull()
  })

  it('says nothing when the gaps hold', () => {
    const r = setup()
    r.lap(2, 2500, 2000)
    r.lap(3, 2550, 2050)
    expect(r.lap(4, 2480, 1990)).toBeNull()
  })

  it('needs two laps the same way, not one big lap in traffic', () => {
    const r = setup()
    r.lap(2, 4000, 5000)
    r.lap(3, 3000, 5000)
    expect(r.lap(4, 3100, 5000)).toBeNull()
  })

  it('calls catching the car ahead with the rate', () => {
    const r = setup()
    r.lap(2, 4000, 6000)
    r.lap(3, 3700, 6000)
    expect(r.lap(4, 3400, 6000)?.text).toBe(
      'Leclerc, three point four ahead. Taking three tenths a lap.',
    )
  })

  it('calls pulling away from the car behind, with earned praise only when it is on', () => {
    const r = setup()
    r.lap(2, 6000, 1500)
    r.lap(3, 6000, 1900)
    expect(r.lap(4, 6000, 2300)?.text).toBe('Gap to Norris two point three, growing. Good job.')
    const q = setup({ encouragement: false })
    q.lap(2, 6000, 1500)
    q.lap(3, 6000, 1900)
    expect(q.lap(4, 6000, 2300)?.text).toBe('Gap to Norris two point three, growing.')
  })

  it('starts the trend again when the car behind changes', () => {
    const r = setup()
    r.lap(2, 6000, 3000)
    r.lap(3, 6000, 2600)
    r.state.behind = car({ carIdx: 5, name: 'Piastri', position: 4 })
    expect(r.lap(4, 6000, 2200)).toBeNull()
  })

  it('drops a trend call that never found a straight', () => {
    const r = setup()
    r.lap(2, 6000, 3000)
    r.lap(3, 6000, 2600)
    r.lap(4, 6000, 2200)
    r.wait(50_000)
    expect(r.drive(200)).toEqual([])
  })

  it('stays quiet outside races and with the setting off', () => {
    const p = setup()
    p.state.sessionType = 'P1'
    p.lap(2, 5000, 3000)
    p.lap(3, 5000, 2600)
    expect(p.lap(4, 5000, 2200)).toBeNull()
    const off = setup({ raceCalls: false })
    off.lap(2, 5000, 3000)
    off.lap(3, 5000, 2600)
    expect(off.lap(4, 5000, 2200)).toBeNull()
  })
})

describe('RaceCalls DRS and battery', () => {
  it('tells him the car behind has DRS, and to deploy', () => {
    const r = setup()
    r.state.behind.deltaToCarInFrontMs = 700
    r.state.behind.drsInM = 150
    expect(r.drive(200)).toEqual(['Norris has DRS. Deploy, defend.'])
  })

  it('says defend instead of deploy with no battery or ERS assist', () => {
    const r = setup()
    r.state.ers = 10
    r.state.behind.deltaToCarInFrontMs = 700
    r.state.behind.drsAllowed = true
    expect(r.drive(200)).toEqual(['Norris has DRS. Defend the inside.'])
  })

  it('learns the DRS zone, then says when the car behind is just out of DRS', () => {
    const r = setup()
    r.calls.drsEvent(true)
    // Someone opens DRS at 1500 m: that's a zone.
    r.state.ahead.lapDistanceM = 1500
    r.state.ahead.drsOpen = true
    r.drive(1400, 200)
    expect(r.calls.drsZones).toEqual([1500])
    r.state.ahead.drsOpen = false
    r.corner()
    r.state.behind.deltaToCarInFrontMs = 1200
    // Not near the zone: no DRS talk.
    expect(r.drive(2600, 500)).toEqual([])
    r.corner()
    expect(r.drive(1450)).toEqual(['Norris one point two behind. No DRS for him.'])
  })

  it('no "no DRS" before DRS is enabled', () => {
    const r = setup()
    r.state.ahead.lapDistanceM = 1500
    r.state.ahead.drsOpen = true
    r.drive(1400, 200)
    r.calls.drsEvent(false)
    r.state.ahead.drsOpen = false
    r.corner()
    r.state.behind.deltaToCarInFrontMs = 1200
    expect(r.drive(1450)).toEqual([])
  })

  it('attacks with overtake mode within a second, or on his empty battery', () => {
    const r = setup()
    r.state.me.deltaToCarInFrontMs = 600
    expect(r.drive(200)).toEqual(['Leclerc point six ahead. Overtake mode, go.'])
    const low = setup()
    low.state.me.deltaToCarInFrontMs = 600
    low.state.ahead.ersPercent = 8
    expect(low.drive(200)).toEqual(['Leclerc is low on battery. Attack now.'])
  })

  it('no overtake call when he is already on it or ERS assist is on', () => {
    const r = setup()
    r.state.me.deltaToCarInFrontMs = 600
    r.state.ersMode = 3
    expect(r.drive(200)).toEqual([])
    const a = setup()
    a.state.ersAssist = true
    a.state.me.deltaToCarInFrontMs = 600
    expect(a.drive(200)).toEqual([])
  })

  it('tells him to save the battery for the long straight when nobody is close', () => {
    const r = setup()
    r.state.ersMode = 3
    r.state.ers = 40
    // On the short run before corner 3... the long straight starts after it, at 1300 m.
    expect(r.drive(600)).toEqual(['Nobody close. Save the battery for after corner 3.'])
  })

  it('one call per straight, and spaced out', () => {
    const r = setup()
    r.state.behind.deltaToCarInFrontMs = 700
    r.state.behind.drsInM = 150
    r.state.me.deltaToCarInFrontMs = 600
    expect(r.drive(200, 3000)).toEqual(['Norris has DRS. Deploy, defend.'])
    r.corner(1500)
    // Next straight, but too soon after the last call.
    expect(r.drive(1400, 1000)).toEqual([])
    r.corner(12_000)
    expect(r.drive(1400, 1000)).toEqual(['Leclerc point six ahead. Overtake mode, go.'])
  })

  it('nothing under the safety car or in the pit lane', () => {
    const r = setup()
    r.state.safetyCar = 'Full'
    r.state.behind.deltaToCarInFrontMs = 700
    r.state.behind.drsInM = 150
    expect(r.drive(200)).toEqual([])
    r.state.safetyCar = 'None'
    r.state.me.pitStatus = 1
    expect(r.drive(200)).toEqual([])
  })

  it('waits for a straight long enough to finish the line', () => {
    const r = setup()
    r.state.behind.deltaToCarInFrontMs = 700
    r.state.behind.drsInM = 150
    // 60 m before the corner at 1000 m: under a second of straight left.
    expect(r.drive(940)).toEqual([])
  })
})

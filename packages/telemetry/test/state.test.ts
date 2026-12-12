import { describe, expect, it } from 'vitest'
import { HEADER_SIZE, PacketId } from '../src/constants.ts'
import { type Packet, parsePacket } from '../src/parse.ts'
import { RaceState } from '../src/state.ts'
import { buildPacket, writeLap } from './build.ts'

function parsed(buf: Buffer): Packet {
  const res = parsePacket(buf)
  if (!res.ok) throw new Error(res.reason)
  return res.packet
}

describe('RaceState', () => {
  it('forgets laps a flashback takes back across the line', () => {
    const state = new RaceState({ now: () => 0 })
    state.ingest(parsed(buildPacket(PacketId.Session)))
    state.ingest(parsed(buildPacket(PacketId.CarTelemetry)))
    state.ingest(parsed(buildPacket(PacketId.CarStatus)))
    const lap = (f: Parameters<typeof writeLap>[2]) => {
      const b = buildPacket(PacketId.LapData)
      writeLap(b, 0, f)
      state.ingest(parsed(b))
    }
    lap({ lapNum: 1 })
    lap({ lapNum: 2, lastLapMs: 80000 })
    lap({ lapNum: 3, lastLapMs: 78000 })
    expect(state.snapshot().player?.bestLapMs).toBe(78000)
    // Flashback to just before the line on lap 2: lap 2's 1:18.0 never happened.
    lap({ lapNum: 2, lastLapMs: 80000 })
    expect(state.snapshot().player?.laps.map((l) => l.lapNumber)).toEqual([1])
    expect(state.snapshot().player?.bestLapMs).toBe(80000)
    lap({ lapNum: 3, lastLapMs: 79000 })
    expect(state.snapshot().player?.laps.map((l) => l.lapTimeMs)).toEqual([80000, 79000])
    expect(state.snapshot().player?.bestLapMs).toBe(79000)
  })

  it('emits a completed lap with sectors when the lap number ticks over', () => {
    let clock = 0
    const state = new RaceState({ now: () => clock })
    const laps: number[] = []
    let s3 = 0
    state.on('lapCompleted', (l) => {
      if (l.isPlayer) {
        laps.push(l.lapTimeMs)
        s3 = l.sector3Ms
      }
    })

    const a = buildPacket(PacketId.LapData)
    writeLap(a, 0, { lapNum: 1, position: 1, s1Ms: 28000, s2Ms: 30000, currentLapMs: 80000 })
    state.ingest(parsed(a))

    clock = 100
    const b = buildPacket(PacketId.LapData)
    writeLap(b, 0, { lapNum: 2, position: 1, lastLapMs: 83456, currentLapMs: 100 })
    state.ingest(parsed(b))

    expect(laps).toEqual([83456])
    expect(s3).toBe(83456 - 28000 - 30000)
    expect(state.snapshot().player).toBeNull() // no telemetry/status yet
    expect(state.snapshot().cars[0]?.bestLapMs).toBe(83456)
  })

  it('files an in-lap under the tyre it was driven on, not the set fitted in the garage', () => {
    const state = new RaceState({ now: () => 0 })
    const tyres: (string | null)[] = []
    const ages: (number | null)[] = []
    state.on('lapCompleted', (l) => {
      tyres.push(l.tyreVisual)
      ages.push(l.tyreAgeLaps)
    })
    const lapPacket = (lapNum: number, pitStatus: number, driverStatus: number) => {
      const b = buildPacket(PacketId.LapData)
      writeLap(b, 0, { lapNum, position: 1, lastLapMs: lapNum > 1 ? 95000 : 0 })
      const pk = parsed(b)
      if (pk.id !== PacketId.LapData) throw new Error('not lap data')
      pk.data.cars[0]!.pitStatus = pitStatus
      pk.data.cars[0]!.driverStatus = driverStatus
      return pk
    }
    const statusPacket = (compound: number, age: number) => {
      const pk = parsed(buildPacket(PacketId.CarStatus))
      if (pk.id !== PacketId.CarStatus) throw new Error('not status')
      pk.data.cars[0]!.visualTyreCompound = compound
      pk.data.cars[0]!.tyresAgeLaps = age
      return pk
    }
    // Out on the road on Hards, age 8.
    state.ingest(lapPacket(1, 0, 4))
    state.ingest(statusPacket(18, 8))
    // Into the garage, new Softs fitted, then the lap counter ticks over.
    state.ingest(lapPacket(1, 2, 0))
    state.ingest(statusPacket(16, 0))
    state.ingest(lapPacket(2, 2, 0))
    expect(tyres).toEqual(['Hard'])
    expect(ages).toEqual([8])
  })

  it('does not count invalid laps as best', () => {
    const state = new RaceState({ now: () => 0 })
    const a = buildPacket(PacketId.LapData)
    writeLap(a, 0, { lapNum: 1, position: 1, invalid: true })
    state.ingest(parsed(a))
    const b = buildPacket(PacketId.LapData)
    writeLap(b, 0, { lapNum: 2, position: 1, lastLapMs: 70000 })
    state.ingest(parsed(b))
    expect(state.snapshot().cars[0]?.bestLapMs).toBe(0)
  })

  it("reads every car's DRS and battery for the race calls", () => {
    const state = new RaceState({ now: () => 0 })
    const lap = buildPacket(PacketId.LapData)
    writeLap(lap, 0, { lapNum: 3, position: 2 })
    writeLap(lap, 1, { lapNum: 3, position: 3 })
    state.ingest(parsed(lap))
    // CarStatus: 55 bytes a car. drsAllowed @22, drsActivationDistance @23, ersStore @37, mode @41.
    const st = buildPacket(PacketId.CarStatus)
    const o = HEADER_SIZE + 55
    st.writeUInt8(1, o + 22)
    st.writeUInt16LE(180, o + 23)
    st.writeFloatLE(1_000_000, o + 37)
    st.writeUInt8(3, o + 41)
    state.ingest(parsed(st))
    // CarTelemetry: 60 bytes a car, drs @18.
    const tel = buildPacket(PacketId.CarTelemetry)
    tel.writeUInt8(1, HEADER_SIZE + 60 + 18)
    state.ingest(parsed(tel))
    const car = state.snapshot().cars.find((c) => c.carIdx === 1)
    expect(car).toMatchObject({ drsAllowed: true, drsInM: 180, drsOpen: true, ersMode: 3 })
    expect(car?.ersPercent).toBeCloseTo(25)
    expect(state.snapshot().cars.find((c) => c.carIdx === 0)?.drsOpen).toBe(false)
  })

  it('goes live, then paused when only events arrive, then no-data', () => {
    let clock = 0
    const state = new RaceState({ now: () => clock })
    const seen: string[] = []
    state.on('status', (s) => seen.push(s))

    state.ingest(parsed(buildPacket(PacketId.Session)))
    state.ingest(parsed(buildPacket(PacketId.CarTelemetry)))
    expect(state.tick()).toBe('live')

    clock = 2000
    const ev = buildPacket(PacketId.Event)
    ev.write('BUTN', HEADER_SIZE, 'latin1')
    state.ingest(parsed(ev))
    expect(state.tick()).toBe('paused')

    clock = 20_000
    expect(state.tick()).toBe('no-data')
    // Session alone (no driving packets yet) reads as paused.
    expect(seen).toEqual(['paused', 'live', 'paused', 'no-data'])
  })

  it('resets when the sessionUID changes', () => {
    const state = new RaceState({ now: () => 0 })
    const starts: string[] = []
    state.on('sessionStarted', (s) => starts.push(s.uid))
    state.ingest(parsed(buildPacket(PacketId.Session, { sessionUID: 1n })))
    state.ingest(parsed(buildPacket(PacketId.Session, { sessionUID: 1n })))
    state.ingest(parsed(buildPacket(PacketId.Session, { sessionUID: 2n })))
    expect(starts).toEqual(['1', '2'])
  })

  it('builds a session snapshot with track names and pit window', () => {
    const state = new RaceState({ now: () => 0 })
    const buf = buildPacket(PacketId.Session)
    const body = HEADER_SIZE
    buf.writeUInt8(10, body + 6) // sessionType Race
    buf.writeInt8(11, body + 7) // Monza
    // pitStopWindowIdealLap sits after marshal zones (21*5) + sc + net + nForecast + 56*8 + 2 + 12
    const pitIdeal = body + 19 + 21 * 5 + 3 + 56 * 8 + 2 + 12
    buf.writeUInt8(18, pitIdeal)
    buf.writeUInt8(24, pitIdeal + 1)
    state.ingest(parsed(buf))
    const s = state.snapshot().session!
    expect(s.track).toBe('Monza')
    expect(s.sessionType).toBe('Race')
    expect(s.pitWindowIdealLap).toBe(18)
    expect(s.pitWindowLatestLap).toBe(24)
  })
})

describe('RaceState menu packets', () => {
  it('ignores packets with sessionUID 0 (sent from menus)', () => {
    const state = new RaceState({ now: () => 0 })
    const starts: string[] = []
    state.on('sessionStarted', (s) => starts.push(s.uid))
    state.ingest(parsed(buildPacket(PacketId.Session, { sessionUID: 5n })))
    state.ingest(parsed(buildPacket(PacketId.Event, { sessionUID: 0n })))
    state.ingest(parsed(buildPacket(PacketId.Session, { sessionUID: 5n })))
    expect(starts).toEqual(['5'])
  })
})

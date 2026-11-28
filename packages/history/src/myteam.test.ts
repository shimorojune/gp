import { describe, expect, it } from 'vitest'
import { HistoryDb } from './db.ts'
import { compareTeams, isMyTeamName, myTeamPace, myTeamPractice, toMyTeamMs } from './myteam.ts'
import { seasonTeamPace } from './team.ts'

let nextId = 1
function session(
  db: HistoryDb,
  s: {
    program: 'career' | 'sim'
    type: string
    team: string
    car?: string
    track?: number
    best?: number
    mate?: number
    season?: number | null
    at: string
  },
) {
  const id = nextId++
  db.db
    .prepare(
      `INSERT INTO sessions (id, uid, started_at, duration_s, track_id, track, session_type, game_mode,
        mode, program, online, season_link, team, car, laps_done, valid_laps, best_lap_ms,
        teammate_best_ms, flashbacks, warnings, corner_cuts)
       VALUES (?, ?, ?, 600, ?, 'Monza', ?, 0, ?, ?, 0, ?, ?, ?, 5, 5, ?, ?, 0, 0, 0)`,
    )
    .run(
      id,
      `u${id}`,
      s.at,
      s.track ?? 11,
      s.type,
      s.type === 'Time Trial' ? 'Time Trial' : 'My Team',
      s.program,
      s.season ?? null,
      s.team,
      s.car ?? null,
      s.best ?? null,
      s.mate ?? null,
    )
  return id
}
function cars(db: HistoryDb, sessionId: number, list: [string, number, boolean?][]) {
  const ins = db.db.prepare(
    'INSERT INTO classification (session_id, position, name, team, is_player, best_lap_ms) VALUES (?, ?, ?, ?, ?, ?)',
  )
  list.forEach(([team, ms, me], i) => ins.run(sessionId, i + 1, `D${i}`, team, me ? 1 : 0, ms))
}

describe('isMyTeamName', () => {
  it('treats every non-2023 team name as the My Team car', () => {
    expect(isMyTeamName('My Team')).toBe(true)
    expect(isMyTeamName('unknown')).toBe(true)
    expect(isMyTeamName('team 104')).toBe(true)
    expect(isMyTeamName('Williams')).toBe(false)
    expect(isMyTeamName(null)).toBe(false)
  })
})

describe('compareTeams', () => {
  it('compares the My Team AI car with each team, ignoring the player and outliers', () => {
    const r = compareTeams([
      { session_id: 1, team: 'unknown', is_player: 1, best_lap_ms: 70_000 },
      { session_id: 1, team: 'unknown', is_player: 0, best_lap_ms: 80_400 },
      { session_id: 1, team: 'Williams', is_player: 0, best_lap_ms: 80_000 },
      { session_id: 1, team: 'Williams', is_player: 0, best_lap_ms: 80_400 },
      { session_id: 1, team: 'Red Bull Racing', is_player: 0, best_lap_ms: 78_000 },
      // DNF / damaged lap: over 107% of the fastest, not car pace
      { session_id: 1, team: 'Haas', is_player: 0, best_lap_ms: 95_000 },
    ])
    expect(r.map((t) => t.team)).toEqual(['Williams', 'Red Bull Racing'])
    expect(r[0]!.deltaPct).toBe(0.25)
    expect(r[1]!.deltaPct).toBeCloseTo(3.08, 2)
  })
})

describe('myTeamPractice', () => {
  const db = new HistoryDb(':memory:')
  db.db
    .prepare(
      "INSERT INTO careers (id, name, created_at, updated_at) VALUES ('c1', 'Tata Racing', 'x', 'x')",
    )
    .run()
  db.db
    .prepare(
      "INSERT INTO seasons (season_link, career_id, number, team, first_seen, updated_at) VALUES (7, 'c1', 1, 'team 104', 'x', 'x')",
    )
    .run()
  const q = session(db, {
    program: 'career',
    type: 'Q3',
    team: 'team 104',
    season: 7,
    best: 80_100,
    mate: 80_500,
    at: '2026-11-20T10:00:00Z',
  })
  cars(db, q, [
    ['Red Bull Racing', 79_000],
    ['unknown', 80_100, true],
    ['unknown', 80_500],
    ['Alpine', 80_400],
    ['Alpine', 80_700],
    ['Williams', 81_000],
  ])
  // A practice session doesn't count once quali/race data exists.
  const p = session(db, {
    program: 'career',
    type: 'P1',
    team: 'team 104',
    season: 7,
    at: '2026-11-20T09:00:00Z',
  })
  cars(db, p, [
    ['unknown', 90_000],
    ['Williams', 70_000],
  ])
  session(db, {
    program: 'sim',
    type: 'Time Trial',
    team: 'Alpine',
    car: 'Alpine',
    best: 79_000,
    at: '2026-11-21T10:00:00Z',
  })

  it('picks the closest real car from career quali and race sessions', () => {
    const pace = myTeamPace(db)!
    expect(pace.career?.name).toBe('Tata Racing')
    expect(pace.basis).toBe('qualifying and races')
    expect(pace.sessionsMeasured).toBe(1)
    expect(pace.closest.team).toBe('Alpine')
    expect(pace.closest.deltaPct).toBe(-0.06)
  })

  it('converts his Time Trial best into My Team pace', () => {
    const r = myTeamPractice(db, 11) as Exclude<ReturnType<typeof myTeamPractice>, { note: string }>
    expect(r.myTeam).toBe('Tata Racing')
    expect(r.driveThis.car).toBe('Alpine')
    expect(r.here.ttPb).toMatchObject({ car: 'Alpine', lap: '1:19.000' })
    expect(r.here.careerBest).toBe('1:20.100')
    expect(r.here.teammateCareerBest).toBe('1:20.500')
  })

  it('compares the car he is in when it is not the closest one', () => {
    const r = myTeamPractice(db, 11, 'Williams') as Exclude<
      ReturnType<typeof myTeamPractice>,
      { note: string }
    >
    expect(r.inCarNow).toMatchObject({ car: 'Williams', isClosest: false })
    expect(r.here.ttPb).toMatchObject({ car: 'Williams' })
  })

  it('folds old "unknown" results into the My Team entry of the season pace ranking', () => {
    const t = seasonTeamPace(db, 7, 'team 104')
    expect(t.myTeam?.team).toBe('My Team')
    expect(t.myTeam?.paceRank).toBe(2)
  })

  it('says what is missing without My Team data', () => {
    expect(myTeamPractice(new HistoryDb(':memory:'), 11)).toHaveProperty('note')
  })
})

describe('toMyTeamMs', () => {
  it('scales a lap by the car delta', () => {
    expect(toMyTeamMs(80_000, 0.5)).toBe(80_400)
  })
})

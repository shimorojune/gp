import { formatLapTime } from '@gp/shared'
import { TEAMS } from '@gp/telemetry'
import type { HistoryDb } from './db.ts'

/**
 * Practising for his My Team car in Time Trial. The game can't put a My Team car in Time Trial
 * (its pace lives in the career save's R&D state, not in a car file), so GP picks the real
 * 2023 car closest to it on pace and converts lap times between the two.
 */

/** The ten real 2023 teams: the cars Time Trial offers. */
export const REAL_TEAMS: readonly string[] = Array.from({ length: 10 }, (_, i) => TEAMS[i]!)
const REAL = new Set(REAL_TEAMS)

/**
 * A My Team car, under any name it has been stored with: 'My Team' (team id 104), the
 * 'team N' fallback, or 'unknown' (what results stored before the id was mapped).
 */
export function isMyTeamName(team: string | null | undefined): boolean {
  return !!team && !REAL.has(team)
}

/** Sessions measured: the most recent career quali and race sessions of his My Team. */
const WINDOW = 8
/** Laps slower than this share of the session's fastest are not car pace (damage, wet, DNF). */
const CUTOFF = 1.07

export interface ProxyTeam {
  team: string
  /** % the My Team car is slower (+) or quicker (-) than this team's AI cars. */
  deltaPct: number
  sessions: number
}

export interface MyTeamPace {
  career: { id: string | null; name: string | null } | null
  seasonLink: number
  sessionsMeasured: number
  basis: 'qualifying and races' | 'practice'
  /** Real teams, closest to the My Team car on pace first. */
  teams: ProxyTeam[]
  closest: ProxyTeam
  confidence: 'low' | 'medium' | 'good'
}

type Row = {
  session_id: number
  team: string | null
  is_player: number
  best_lap_ms: number | null
}

/**
 * How the My Team car compares with every real team, from the AI cars only: his teammate in
 * the My Team car against the average of each team's AI cars, session by session. His own laps
 * are left out so his driving doesn't move the car's rating. Null without My Team data.
 */
export function myTeamPace(h: HistoryDb): MyTeamPace | null {
  const latest = h.db
    .prepare(
      `SELECT season_link, team FROM sessions WHERE program = 'career' AND season_link IS NOT NULL
       ORDER BY started_at DESC`,
    )
    .all() as { season_link: number; team: string | null }[]
  const season = latest.find((s) => isMyTeamName(s.team))?.season_link
  if (season === undefined) return null
  const pick = (types: string) =>
    h.db
      .prepare(
        `SELECT s.id FROM sessions s WHERE s.program = 'career' AND s.season_link = ?
           AND s.session_type IN (${types})
           AND EXISTS (SELECT 1 FROM classification c WHERE c.session_id = s.id AND c.best_lap_ms > 0)
         ORDER BY s.started_at DESC LIMIT ${WINDOW}`,
      )
      .all(season) as { id: number }[]
  let basis: MyTeamPace['basis'] = 'qualifying and races'
  let ids = pick(
    `'Q1', 'Q2', 'Q3', 'Short Qualifying', 'One-Shot Qualifying', 'Race', 'Race 2', 'Race 3'`,
  )
  if (!ids.length) {
    basis = 'practice'
    ids = pick(`'P1', 'P2', 'P3', 'Short Practice'`)
  }
  const rows = ids.length
    ? (h.db
        .prepare(
          `SELECT session_id, team, is_player, best_lap_ms FROM classification
           WHERE session_id IN (${ids.map(() => '?').join(',')})`,
        )
        .all(...ids.map((i) => i.id)) as Row[])
    : []
  const teams = compareTeams(rows)
  if (!teams.length) return null
  const sessions = new Set(rows.map((r) => r.session_id)).size
  const career = h.db
    .prepare(
      `SELECT c.id, c.name FROM seasons se LEFT JOIN careers c ON c.id = se.career_id
       WHERE se.season_link = ?`,
    )
    .get(season) as { id: string | null; name: string | null } | undefined
  const n = teams[0]!.sessions
  return {
    career: career ?? null,
    seasonLink: season,
    sessionsMeasured: sessions,
    basis,
    teams,
    closest: teams[0]!,
    confidence: n >= 5 ? 'good' : n >= 2 ? 'medium' : 'low',
  }
}

/** Per real team: mean % gap from the My Team AI car to that team's AI cars, closest first. */
export function compareTeams(rows: Row[]): ProxyTeam[] {
  const bySession = new Map<number, Row[]>()
  for (const r of rows) {
    if (r.is_player || !r.best_lap_ms || r.best_lap_ms <= 0) continue
    const l = bySession.get(r.session_id) ?? []
    l.push(r)
    bySession.set(r.session_id, l)
  }
  const gaps = new Map<string, number[]>()
  for (const cars of bySession.values()) {
    const fastest = Math.min(...cars.map((c) => c.best_lap_ms!))
    const ok = cars.filter((c) => c.best_lap_ms! <= fastest * CUTOFF)
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
    const mine = ok.filter((c) => isMyTeamName(c.team)).map((c) => c.best_lap_ms!)
    if (!mine.length) continue
    const myMs = mean(mine)
    for (const team of REAL_TEAMS) {
      const theirs = ok.filter((c) => c.team === team).map((c) => c.best_lap_ms!)
      if (!theirs.length) continue
      const t = mean(theirs)
      const l = gaps.get(team) ?? []
      l.push(((myMs - t) / t) * 100)
      gaps.set(team, l)
    }
  }
  return [...gaps.entries()]
    .map(([team, g]) => ({
      team,
      deltaPct: Math.round((g.reduce((a, b) => a + b, 0) / g.length) * 100) / 100,
      sessions: g.length,
    }))
    .sort((a, b) => Math.abs(a.deltaPct) - Math.abs(b.deltaPct))
}

/** A lap in the `from` car, as the same driving would time in the My Team car. */
export const toMyTeamMs = (ms: number, deltaPct: number) => Math.round(ms * (1 + deltaPct / 100))

const signed = (ms: number) => `${ms >= 0 ? '+' : '-'}${(Math.abs(ms) / 1000).toFixed(2)}s`

/**
 * Everything GP needs to run a Time Trial as My Team practice at a track: which car to drive,
 * his best in it here, what that is worth in the My Team car, and his career reference here.
 * `ttCar` is the car he is in now, if he is already on track.
 */
export function myTeamPractice(h: HistoryDb, trackId: number, ttCar?: string | null) {
  const pace = myTeamPace(h)
  if (!pace)
    return {
      note: 'No My Team career sessions with results recorded yet: drive a career quali or race first so GP can rate the car.',
    }
  const name = pace.career?.name ?? 'his My Team car'
  const carFor = (team: string) => pace.teams.find((t) => t.team === team)
  const ttBest = (car: string) =>
    (
      h.db
        .prepare(
          `SELECT MIN(best_lap_ms) AS ms FROM sessions
           WHERE COALESCE(filed_as, CASE WHEN session_type = 'Time Trial' OR mode = 'Time Trial'
             THEN 'time_trial' END) = 'time_trial'
             AND COALESCE(car, team) = ? AND track_id = ? AND status = 'finished' AND best_lap_ms > 0`,
        )
        .get(car, trackId) as { ms: number | null }
    ).ms
  const proxy = pace.closest
  const current = ttCar ? carFor(ttCar) : undefined
  const using = current ?? proxy
  const pb = ttBest(using.team)
  const career = h.db
    .prepare(
      `SELECT MIN(best_lap_ms) AS mine, MIN(teammate_best_ms) AS mate FROM sessions
       WHERE program = 'career' AND season_link = ? AND track_id = ? AND best_lap_ms > 0`,
    )
    .get(pace.seasonLink, trackId) as { mine: number | null; mate: number | null }
  const gapMs = (ms: number, pct: number) => toMyTeamMs(ms, pct) - ms
  return {
    myTeam: name,
    rule: `Positive delta = ${name} is slower than that car. A Time Trial lap converts to ${name} pace as lap x (1 + delta/100). Time Trial has no fuel or tyre wear, so it reads quicker than a career session.`,
    driveThis: {
      car: proxy.team,
      deltaPct: proxy.deltaPct,
      why: `closest real car to ${name} on pace over ${proxy.sessions} recent career ${pace.basis} session(s)`,
    },
    alternatives: pace.teams
      .slice(1, 4)
      .map((t) => `${t.team} ${t.deltaPct > 0 ? '+' : ''}${t.deltaPct}%`),
    confidence: pace.confidence,
    inCarNow: ttCar
      ? current
        ? { car: ttCar, deltaPct: current.deltaPct, isClosest: current.team === proxy.team }
        : { car: ttCar, note: 'not a 2023 F1 car, no comparison' }
      : null,
    here: {
      ttPb: pb
        ? {
            car: using.team,
            lap: formatLapTime(pb),
            asMyTeam: formatLapTime(toMyTeamMs(pb, using.deltaPct)),
            carGap: signed(gapMs(pb, using.deltaPct)),
          }
        : { car: using.team, note: 'no Time Trial lap in this car here yet' },
      careerBest: career.mine ? formatLapTime(career.mine) : null,
      teammateCareerBest: career.mate ? formatLapTime(career.mate) : null,
    },
  }
}

/** What the debrief pane shows on the Time trial tab: the car to practise in for his team. */
export interface MyTeamPracticeCard {
  /** The career's name (e.g. his team's), or 'My Team' before the career is named. */
  name: string
  car: string
  deltaPct: number
  confidence: MyTeamPace['confidence']
  sessions: number
  alternatives: { car: string; deltaPct: number }[]
  /** Time trial runs in `car` from this moment on count as practice for the team. */
  since: string
}

export function myTeamPracticeCard(h: HistoryDb): MyTeamPracticeCard | null {
  const p = myTeamPace(h)
  if (!p) return null
  const first = h.db
    .prepare(
      `SELECT MIN(started_at) AS at FROM sessions WHERE program = 'career' AND season_link = ?`,
    )
    .get(p.seasonLink) as { at: string }
  return {
    name: p.career?.name ?? 'My Team',
    car: p.closest.team,
    deltaPct: p.closest.deltaPct,
    confidence: p.confidence,
    sessions: p.closest.sessions,
    alternatives: p.teams.slice(1, 3).map((t) => ({ car: t.team, deltaPct: t.deltaPct })),
    since: first.at,
  }
}

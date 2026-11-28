import { type Options, query, tool } from '@anthropic-ai/claude-agent-sdk'
import {
  type HistoryDb,
  type LapTrace,
  type LiveSession,
  type Program,
  careerBrief,
  careerOfSeason,
  careerView,
  cornerReport,
  expectedRange,
  findCorners,
  lapVsHistory,
  myTeamPace,
  myTeamPractice,
  pbTrace,
  rankTeams,
  recentSessionsView,
  sessionDetailView,
  setupHistory,
  setupTrial,
  timeAway,
  timeAwayBrief,
  trackBrief,
  trackRecall,
} from '@gp/history'
import { CAREER_GAME_MODES, type RaceSnapshot, type RaceState, TEAMS, TRACKS } from '@gp/telemetry'
import { z } from 'zod'
import type { IncidentMemory } from './incidents.ts'
import { setupGuide } from './setup-guide.ts'

const json = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
})
const readOnly = { annotations: { readOnlyHint: true } }

function trackIdFor(name: string | undefined, s: RaceSnapshot): number | null {
  if (!name) return s.session?.trackId ?? null
  const n = name.toLowerCase()
  const hit = Object.entries(TRACKS).find(([, t]) => t.toLowerCase().includes(n))
  return hit ? Number(hit[0]) : null
}

export type LiveBest = () => { trackId: number | null; lapMs: number; trace: LapTrace } | null
export type LiveLaps = () => LiveSession | null

/** Tools over the long-term history. Every one returns a compact digest, never raw telemetry. */
export function historyTools(
  history: HistoryDb,
  snapshot: () => RaceSnapshot,
  liveBest?: LiveBest,
  liveLaps?: LiveLaps,
) {
  return [
    tool(
      'get_setup_guide',
      'F1 23 setup reference: what every setting does and, for a handling problem he describes (e.g. "oversteer on exit of slow corners"), which changes to try in order with confidence and reasons. Always use this before suggesting a setup change; never suggest one from general intuition.',
      {
        symptom: z
          .string()
          .optional()
          .describe('His words for the problem; omit for the full reference'),
      },
      async ({ symptom }) => json(setupGuide(symptom)),
      readOnly,
    ),
    tool(
      'get_setup_trial',
      'Is the new setup better? Compares the setup he is on now with the one he ran before it in this session: verdict (better / worse / no clear difference / too early), lap and sector deltas (negative = new setup quicker, fuel-corrected), what changed, things that muddy the comparison, and where on the lap it differs. Use it whenever he asks "is that better" after a setup change.',
      {},
      async () => {
        const live = liveLaps?.()
        if (!live) return json({ verdict: 'no session' })
        return json(setupTrial(live))
      },
      readOnly,
    ),
    tool(
      'get_track_history',
      "The driver's history at a track (default: the current one): sessions done, personal best lap and when, best sectors ever and the ideal lap, recent sessions there with best/typical pace and results, career results there. Use it for targets and to tell him how today compares.",
      { track: z.string().optional().describe('Track name, default the current track') },
      async ({ track }) => {
        const id = trackIdFor(track, snapshot())
        if (id === null) return json({ error: 'unknown track' })
        return json(trackRecall(history, id) ?? { note: 'no history at this track yet' })
      },
      readOnly,
    ),
    tool(
      'get_recent_sessions',
      "The driver's most recent sessions anywhere, newest first, with a one-line summary each. program 'sim' = time trial, one-off Grand Prix, events (his simulator work); 'career' = his career season.",
      {
        last: z.number().int().min(1).max(30).optional().describe('How many, default 8'),
        program: z.enum(['sim', 'career']).optional(),
      },
      async ({ last, program }) =>
        json(recentSessionsView(history, last ?? 8, program as Program | undefined)),
      readOnly,
    ),
    tool(
      'get_session_detail',
      'One past session in detail: every lap (time, validity, position, tyre), incidents (penalties, flashbacks, damage, places lost), teammate, result. Session ids come from get_recent_sessions or get_track_history.',
      { sessionId: z.number().int() },
      async ({ sessionId }) =>
        json(sessionDetailView(history, sessionId) ?? { error: 'no such session' }),
      readOnly,
    ),
    tool(
      'get_setup_history',
      'Setups he has driven at a track (default: current), fastest first, each with best and typical lap on it, and the list of changes from that setup to the one in the car right now. Use it for setup advice: what was quicker here, what he changed since.',
      { track: z.string().optional() },
      async ({ track }) => {
        const s = snapshot()
        const id = trackIdFor(track, s)
        if (id === null) return json({ error: 'unknown track' })
        const rows = setupHistory(history, id, s.player?.setup ?? null)
        return json(
          rows.length
            ? rows.map(({ setup: _setup, ...r }) => r)
            : { note: 'no setups recorded at this track yet' },
        )
      },
      readOnly,
    ),
    tool(
      'get_corner_comparison',
      "Corner by corner: his best lap this session (or, between sessions, his latest session's best) against his personal-best lap at this track. For each braking zone: time lost or gained, minimum speed, braking point and where he's back on full throttle. Use it to tell him exactly where the time is.",
      {},
      async () => {
        const s = snapshot()
        const trackId = s.session?.trackId
        if (trackId === undefined) return json({ error: 'no session' })
        const pb = pbTrace(history, trackId)
        if (!pb) return json({ note: 'no reference lap stored at this track yet' })
        const live = liveBest?.()
        if (live && live.trackId === trackId) {
          if (live.lapMs === pb.lapMs) return json({ note: 'this lap is his PB here' })
          return json({
            lap: `this session's best, ${live.lapMs}ms`,
            ...cornerReport(pb.trace, live.trace, `PB ${pb.lapMs}ms from ${pb.date}`),
          })
        }
        const latest = history.db
          .prepare(
            `SELECT t.lap_ms, t.data FROM traces t JOIN sessions s ON s.id = t.session_id
             WHERE s.track_id = ? ORDER BY s.started_at DESC LIMIT 1`,
          )
          .get(trackId) as { lap_ms: number; data: string } | undefined
        if (!latest || latest.lap_ms === pb.lapMs)
          return json({ note: 'no lap this session yet, and his last session here was the PB' })
        return json({
          lap: `latest session's best, ${latest.lap_ms}ms`,
          ...cornerReport(
            pb.trace,
            JSON.parse(latest.data) as LapTrace,
            `PB ${pb.lapMs}ms from ${pb.date}`,
          ),
        })
      },
      readOnly,
    ),
    tool(
      'get_career',
      "His career-mode season so far (career sessions only, never sim): team, teammate, every round's qualifying and race result next to the teammate's, points, wins, podiums, head-to-head, and championship standings from the races recorded.",
      {},
      async () => json(careerView(history) ?? { note: 'no career sessions recorded yet' }),
      readOnly,
    ),
    tool(
      'get_team_pace',
      "How quick his car is compared with the other teams: this session's team ranking by each team's quicker car's best lap (live), and in career mode the season average and constructors' standings. Use it to set realistic expectations: a midfield car's natural finishing range, not the race win.",
      {},
      async () => {
        const s = snapshot()
        const me = s.cars.find((c) => c.isPlayer)
        const team = (id: number) => TEAMS[id] ?? `team ${id}`
        const ranked = rankTeams(
          s.cars.map((c) => ({ team: team(c.teamId), bestLapMs: c.bestLapMs })),
        )
        const mine = me ? ranked.find((r) => r.team === team(me.teamId)) : undefined
        const career = s.session && CAREER_GAME_MODES.has(s.session.gameMode)
        return json({
          thisSession: ranked.length
            ? {
                myTeam: mine
                  ? {
                      ...mine,
                      of: ranked.length,
                      expectation: expectedRange(mine.rank, ranked.length),
                    }
                  : 'no lap from his team yet',
                ranking: ranked.map((r) => `${r.rank}. ${r.team} +${r.gapPct}%`),
                note: 'One session only; fuel loads and tyres differ in practice, so treat it as rough.',
              }
            : 'no laps set yet this session',
          season: career ? (careerView(history, s.session!.seasonLink)?.teamPace ?? null) : null,
        })
      },
      readOnly,
    ),
    tool(
      'get_myteam_practice',
      "Time Trial as practice for his My Team car (his own career team), which the game won't put in Time Trial. Gives the real 2023 car closest to it on pace (from his teammate's career quali and race laps against each team's AI cars), the % gap, his Time Trial PB in that car at this track and what it is worth in the My Team car, and his career best here. Use it when he asks which car to practise in, or for targets while he practises for the My Team car.",
      { track: z.string().optional().describe('Track name, default the current track') },
      async ({ track }) => {
        const s = snapshot()
        const id = trackIdFor(track, s)
        if (id === null) return json({ error: 'unknown track' })
        const me = s.cars.find((c) => c.isPlayer)
        const tt = s.session?.sessionType === 'Time Trial'
        return json(myTeamPractice(history, id, tt && me ? (TEAMS[me.teamId] ?? null) : null))
      },
      readOnly,
    ),
    tool(
      'get_driver_profile',
      "Your running notes on the driver's strengths, weaknesses, habits and progress, built from his sessions.",
      {},
      async () => json(history.profile() ?? { note: 'no profile yet' }),
      readOnly,
    ),
  ]
}

export interface HistoryHooks {
  /** Extra text for a lap-completed event: new PB at this track, close to it. */
  lapNote: (lap: { lapTimeMs: number; valid: boolean }) => string | null
  /** "corner 4", numbered like get_corner_comparison, from his best trace at this track. */
  locate: (lapDistanceM: number) => string | null
  incidentMemory: IncidentMemory
  stop: () => void
}

/**
 * Gives the engineer a short brief about the track once each new session's track is known,
 * and works out PB notes for radio lap events.
 */
export function attachHistory(
  state: RaceState,
  history: HistoryDb,
  addContext: (text: string) => void,
  opts: {
    /** A new race weekend started (not the first one of this app run). */
    onNewWeekend?: () => void
    /** Live laps with setups (must already include the lap being reported). */
    liveLaps?: LiveLaps
  } = {},
): HistoryHooks {
  /** Setup runs we already reported on, by setup key and lap count. */
  const reported = new Set<string>()
  let briefedUid: string | null = null
  let weekend: number | null = null
  let sessionBest = 0
  let corners: { trackId: number; atM: number[] } | null = null
  const myTeamBrief = () => {
    const p = myTeamPace(history)
    if (!p) return null
    const name = p.career?.name ?? 'his My Team car'
    const me = state.snapshot().cars.find((c) => c.isPlayer)
    const car = me ? TEAMS[me.teamId] : undefined
    const c = p.closest
    const inIt =
      car === c.team ? ` He is in the ${c.team} now.` : car ? ` He is in the ${car}.` : ''
    return `My Team practice: the closest Time Trial car to ${name} is the ${c.team} (${name} ${c.deltaPct >= 0 ? '+' : ''}${c.deltaPct}%, ${p.confidence} confidence).${inIt} If he says he is practising for ${name}, use get_myteam_practice for targets.`
  }
  const timer = setInterval(() => {
    const s = state.snapshot().session
    if (!s || s.uid === briefedUid) return
    briefedUid = s.uid
    sessionBest = 0
    // A fresh conversation per weekend keeps the context small; the history carries the rest.
    if (weekend !== null && s.weekendLink !== weekend) opts.onNewWeekend?.()
    weekend = s.weekendLink
    try {
      const career = CAREER_GAME_MODES.has(s.gameMode)
      const brief = trackBrief(history, s.trackId)
      const season = career ? careerBrief(history, s.seasonLink) : null
      const myTeam = s.sessionType === 'Time Trial' ? myTeamBrief() : null
      const filed = career ? careerOfSeason(history, s.seasonLink) : null
      const now = new Date()
      addContext(
        [
          timeAwayBrief(timeAway(history, now, s.uid), now),
          `New session: ${s.track} ${s.sessionType} (${career ? `career${filed ? `, ${filed.name} season ${filed.season}` : ''}` : 'sim time'}).`,
          brief ?? `First time at ${s.track} as far as the history goes.`,
          season,
          myTeam,
        ]
          .filter(Boolean)
          .join(' '),
      )
    } catch (e) {
      console.error('[history] brief failed', e)
    }
  }, 1000)
  return {
    lapNote: (lap) => {
      const trackId = state.snapshot().session?.trackId
      if (trackId === undefined) return null
      try {
        const note = lapVsHistory(history, trackId, lap.lapTimeMs, lap.valid, sessionBest)
        if (lap.valid && lap.lapTimeMs > 0 && (!sessionBest || lap.lapTimeMs < sessionBest))
          sessionBest = lap.lapTimeMs
        return [note, setupNote()].filter(Boolean).join(' ') || null
      } catch {
        return null
      }
    },
    locate: (d) => {
      const trackId = state.snapshot().session?.trackId
      if (trackId === undefined) return null
      try {
        if (corners?.trackId !== trackId) {
          const pb = pbTrace(history, trackId)
          corners = {
            trackId,
            atM: pb ? findCorners(pb.trace).map((i) => i * pb.trace.binM) : [],
          }
        }
        let best = -1
        corners.atM.forEach((m, i) => {
          if (
            Math.abs(m - d) < 250 &&
            (best < 0 || Math.abs(m - d) < Math.abs(corners!.atM[best]! - d))
          )
            best = i
        })
        return best >= 0 ? `corner ${best + 1}` : null
      } catch {
        return null
      }
    },
    incidentMemory: {
      add: (kind, atM) => {
        const s = state.snapshot().session
        if (!s) return
        try {
          history.addTrackIncident({ trackId: s.trackId, sessionUid: s.uid, kind, atM })
        } catch (e) {
          console.error('[history] incident save failed', e)
        }
      },
      near: (atM) => {
        const s = state.snapshot().session
        if (!s) return { session: 0, total: 0, sessions: 0 }
        try {
          return history.trackIncidentsNear(s.trackId, s.uid, atM)
        } catch {
          return { session: 0, total: 0, sessions: 0 }
        }
      },
    },
    stop: () => clearInterval(timer),
  }

  /** After 2 and 4 clean laps on a new setup, tell him whether it's better without being asked. */
  function setupNote(): string | null {
    const live = opts.liveLaps?.()
    if (!live) return null
    const t = setupTrial(live) as ReturnType<typeof setupTrial> & {
      after?: { laps: number }
      delta?: string
      sectors?: Record<string, string | null>
    }
    if (!t.after || !['better', 'worse', 'no clear difference'].includes(t.verdict)) return null
    const key = `${live.laps.at(-1)?.setupKey}:${t.after.laps}`
    if (![2, 4].includes(t.after.laps) || reported.has(key)) return null
    reported.add(key)
    const sectors = Object.entries(t.sectors ?? {})
      .filter(([, v]) => v)
      .map(([k, v]) => `${k} ${v}`)
      .join(', ')
    return `Setup check after ${t.after.laps} clean laps on the new setup: ${t.verdict} (${t.delta}${sectors ? `; ${sectors}` : ''}). Worth a short call.`
  }
}

const DEBRIEF_PROMPT = `You keep a race engineer's private notes on one sim racing driver (F1 23). You get the data for one session he just finished, his history at that track, and the current profile. Reply with JSON only, no prose around it:
{"summary": "...", "well": "...", "cost": "...", "work": "...", "profile": "..."}

summary: one or two plain sentences on this session for the engineer's records. Facts and numbers: pace vs his PB and best sectors there, consistency, result, mistakes (flashbacks, penalties, places lost), and the single most useful thing to work on next. No praise words, no exclamation marks.

well, cost, work: the debrief he reads after the session, in your voice as his engineer, talking to him ("you"). Calm and specific, numbers where they help, no exclamation marks, no gushing.
- well: what went well, one or two sentences. Always find something real (a sector, a clean stint, consistency, a move); never invent it.
- cost: where the time or the result went, one or two sentences, most expensive first (with the time or places if the data shows it).
- work: the one thing to work on next time, one sentence, concrete.

profile: the updated profile, at most 900 characters, exactly these four lines:
Strengths: ...
Working on: ...
Habits: ...
Progress: ...
Rules: only claim what the data across sessions supports; keep earlier points unless this session contradicts them; prefer specific, track-independent patterns (e.g. "lap 1 losses", "fades after 10 laps on a stint", "strong in high-speed sectors") over one-offs; note sim vs career only when it matters. If there is too little data, say so briefly in that line.`

/**
 * After a session is saved: a short summary for the records and an updated driver profile,
 * written by the cheap model in a one-off conversation (not the race conversation).
 */
export async function debriefSession(
  history: HistoryDb,
  sessionId: number,
  opts: { model?: string; cwd?: string; sdk?: Partial<Options> } = {},
): Promise<{ summary: string; profile: string } | null> {
  const detail = sessionDetailView(history, sessionId)
  if (!detail || detail.laps.length < 3) return null
  const { track_id: trackId, started_at: startedAt } = history.db
    .prepare('SELECT track_id, started_at FROM sessions WHERE id = ?')
    .get(sessionId) as { track_id: number; started_at: string }
  // Only what came before this session: a backfilled debrief mustn't see later laps.
  const prev = history.db
    .prepare(
      `SELECT MIN(l.lap_ms) AS pb FROM laps l JOIN sessions s ON s.id = l.session_id
       WHERE s.track_id = ? AND s.started_at < ? AND l.valid = 1 AND l.flashback = 0`,
    )
    .get(trackId, startedAt) as { pb: number | null }
  const recall = trackRecall(history, trackId, 4, startedAt)
  const input = JSON.stringify({
    session: detail,
    previousPbAtTrackMs: prev.pb,
    trackHistory: recall && { ...recall, bestSectorsMs: undefined },
    currentProfile: history.profile()?.text ?? '(none yet)',
  })
  const q = query({
    prompt: input,
    options: {
      model: opts.model ?? 'haiku',
      systemPrompt: DEBRIEF_PROMPT,
      tools: [],
      settingSources: [],
      maxTurns: 1,
      persistSession: false,
      thinking: { type: 'disabled' },
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'gp-race-engineer/0.1' },
      ...opts.sdk,
    },
  })
  let text = ''
  for await (const m of q) if (m.type === 'result' && m.subtype === 'success') text = m.result
  const match = text.match(/\{[\s\S]*\}/)
  if (!match) return null
  const out = JSON.parse(match[0]) as {
    summary?: string
    profile?: string
    well?: string
    cost?: string
    work?: string
  }
  if (!out.summary || !out.profile) return null
  history.setSummary(sessionId, out.summary.trim())
  if (out.well && out.cost && out.work)
    history.setDebriefParts(sessionId, {
      well: out.well.trim(),
      cost: out.cost.trim(),
      work: out.work.trim(),
    })
  // The model saw the current profile (including any edits he made) and refines it.
  history.setProfile(out.profile.slice(0, 1200), 'engineer')
  return { summary: out.summary.trim(), profile: out.profile.trim() }
}

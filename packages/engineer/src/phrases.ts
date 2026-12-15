/**
 * Varied wording for the deterministic radio calls. A real engineer never reads the same line
 * twice in a row, so each call picks from a few templates, skipping the ones used last time for
 * that kind of call. Still no model in the loop: templates stay short and in GP's voice.
 */

const ONES = [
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
]
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty']

/** 0-59 in words: 7 -> "seven", 42 -> "forty-two". */
export function numberWords(n: number): string {
  if (n < 20) return ONES[n] ?? String(n)
  const t = Math.floor(n / 10)
  const o = n % 10
  return `${TENS[t] ?? t}${o ? `-${ONES[o]}` : ''}`
}

/**
 * A lap time read the way an engineer reads it, to the tenth: 89_400 -> "one twenty-nine
 * four", 65_000 -> "one oh five oh", 58_300 -> "fifty-eight three".
 */
export function spokenLap(ms: number): string {
  const tenthsTotal = Math.round(ms / 100)
  const mins = Math.floor(tenthsTotal / 600)
  const secs = Math.floor((tenthsTotal % 600) / 10)
  const tenth = tenthsTotal % 10
  const s = secs < 10 ? `oh ${ONES[secs]}` : numberWords(secs)
  const t = tenth ? ONES[tenth]! : 'oh'
  return mins ? `${ONES[mins]} ${s} ${t}` : `${s} ${t}`
}

/**
 * The short form for a second time next to a first one ("one twenty-nine four ... target nine
 * two"): only the last digit of the seconds and the tenth, when minute and tens agree.
 */
export function shortLap(ms: number, nextTo: number): string {
  const a = Math.round(ms / 100)
  const b = Math.round(nextTo / 100)
  // Same minute and same ten seconds: "nine two" is unambiguous.
  if (Math.floor(a / 100) === Math.floor(b / 100)) {
    const unit = Math.floor((a % 100) / 10)
    const tenth = a % 10
    return `${ONES[unit]} ${tenth ? ONES[tenth] : 'oh'}`
  }
  return spokenLap(ms)
}

/** Fill `{name}`-style slots; a template with a slot left empty is skipped by the caller. */
export function fill(template: string, slots: Record<string, string | null | undefined>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) => slots[k] ?? '')
}

const slotsIn = (t: string) => [...t.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!)

export class Phrasebook {
  private recent = new Map<string, string[]>()

  constructor(
    private readonly random: () => number = Math.random,
    /** Templates of one kind that have to go by before one comes back. */
    private readonly memory = 2,
  ) {}

  /**
   * One line for `key` from `templates`, with the slots filled. Templates whose slots aren't
   * all known are left out, and so are the last few used for this key (unless that's all
   * there is). Null when no template fits.
   */
  pick(
    key: string,
    templates: readonly string[],
    slots: Record<string, string | null | undefined>,
  ): string | null {
    const usable = templates.filter((t) => slotsIn(t).every((k) => !!slots[k]))
    if (!usable.length) return null
    const recent = this.recent.get(key) ?? []
    const fresh = usable.filter((t) => !recent.includes(t))
    const from = fresh.length ? fresh : usable
    const t = from[Math.floor(this.random() * from.length) % from.length]!
    this.recent.set(key, [...recent, t].slice(-Math.min(this.memory, usable.length - 1 || 1)))
    return fill(t, slots)
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/(^|[.?!]\s+)([a-z])/g, (_, p: string, c: string) => p + c.toUpperCase())
  }

  /** True with probability p (so tests can make it deterministic). */
  chance(p: number): boolean {
    return this.random() < p
  }

  reset(): void {
    this.recent.clear()
  }
}

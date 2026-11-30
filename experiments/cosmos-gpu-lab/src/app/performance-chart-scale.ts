const milliseconds = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 })

export type Summary = { n: number; p50: number; p95: number }
export type Timing = { p50: number | null; p95: number | null }

export function pairedMean (summaries: ReadonlyArray<Summary | undefined>, stat: 'p50' | 'p95'): number | null {
  if (summaries.length !== 2 || !summaries.every((s): s is Summary => !!s && s.n > 0 && Number.isFinite(s[stat]))) return null
  const [first, second] = summaries
  return (first[stat] + second[stat]) / 2
}

export function pairedTiming (summaries: ReadonlyArray<Summary | undefined>): Timing {
  return { p50: pairedMean(summaries, 'p50'), p95: pairedMean(summaries, 'p95') }
}

export function formatMs (value: number): string {
  return milliseconds.format(value)
}

export function timeCeiling (values: readonly (number | null)[]): number {
  const maximum = Math.max(0, ...values.filter((value): value is number => value !== null && Number.isFinite(value)))
  if (maximum === 0) return 1
  const magnitude = 10 ** Math.floor(Math.log10(maximum))
  const ceilings = [1, 1.2, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 8, 10]
  return (ceilings.find(tick => tick * magnitude >= maximum) ?? 10) * magnitude
}

const milliseconds = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 })

export function formatMs (value: number): string {
  return milliseconds.format(value)
}

export function timeCeiling (values: readonly (number | null)[]): number {
  const maximum = Math.max(0, ...values.filter((value): value is number => value !== null && Number.isFinite(value)))
  if (maximum === 0) return 1
  const magnitude = 10 ** Math.floor(Math.log10(maximum))
  const step = magnitude / (maximum < 2 * magnitude ? 5 : 2)
  return Math.ceil(maximum / step) * step
}

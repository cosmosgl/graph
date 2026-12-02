import assert from 'node:assert/strict'

export function summarize(samples) {
  const sorted = samples.map(sample => sample.ms).sort((a, b) => a - b)
  assert.ok(sorted.every(value => Number.isFinite(value) && value >= 0), 'Invalid duration')
  const n = sorted.length
  if (!n) return { n: 0, p50: null, p95: null }
  return {
    n,
    p50: (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2,
    p95: sorted[Math.ceil(n * 0.95) - 1],
  }
}

// Keep samples grouped by column in downloadable reports. The browser receipts
// retain the individual operations in execution order.
export function sampleColumns(rows) {
  return Object.fromEntries(Object.keys(rows[0] ?? {}).map(key => [key, rows.map(row => row[key])]))
}

import { overlaps } from '../src/experiments/production-forces/scale-metrics.ts'

export async function measureCollisionSeries({ reset, step, positions, snapshot, warmup, count, ticksPerTrajectory, radii, pins, probe }) {
  // The untimed trajectory supplies tick 1 and tick 8 geometry from a newly
  // seeded graph. Full reads here do not interrupt any measured trajectory.
  const held = new Set(pins)
  async function checkpoint(tick) {
    const xy = await positions()
    const probes = []
    for (let id = 2; id < radii.length; id += 4093) {
      if (!held.has(id) && Number.isFinite(xy[2 * id])) probes.push([id, xy[2 * id], xy[2 * id + 1]])
    }
    return { tick, ...await snapshot(xy), overlap: overlaps(xy, radii, 61), probes }
  }

  const check = { beforeHash: await reset() }
  for (let tick = 1; tick <= ticksPerTrajectory; tick++) {
    await step(tick)
    if (tick === 1) check.first = await checkpoint(tick)
    if (tick === ticksPerTrajectory) check.last = await checkpoint(tick)
  }
  if (probe) await probe.read()

  const samples = []
  const trajectories = []
  for (let i = 0; i < warmup + count; i++) {
    const round = i - warmup + 1
    const beforeHash = await reset()
    const series = []
    for (let tick = 1; tick <= ticksPerTrajectory; tick++) {
      const duration = await step(tick)
      if (round > 0) series.push({ round, ...duration })
    }
    if (probe) {
      const readings = await probe.read()
      if (round > 0 && readings.length) {
        if (readings.length !== series.length) throw new Error('Incomplete GPU timestamps for trajectory')
        for (const [index, reading] of readings.entries()) {
          if (reading.tick !== series[index].tick) throw new Error('GPU timestamps refer to a different tick')
          Object.assign(series[index], reading)
        }
      }
    }
    samples.push(...series)
    const result = await snapshot(await positions())
    if (round > 0) trajectories.push({ round, beforeHash, ...result })
  }
  return { samples, trajectories, check }
}

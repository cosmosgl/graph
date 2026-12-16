import frames from '../src/experiments/production-forces/package-timings.json'
import forces from '../src/experiments/production-forces/force-timings.json'
import drawing from '../src/experiments/production-forces/draw-timings.json'
import collision from '../src/experiments/production-forces/collision-timings.json'
import profile from '../src/experiments/production-forces/collision-profile.json'
import raster from '../src/experiments/production-forces/link-raster-timings.json'
import type { Summary } from '../src/app/performance-chart-scale'

export type WorkloadReport = {
  workloads: Array<{ id: string; title: string }>;
  runs: Array<{ workload: string; engine: string; summary: Record<string, Summary> }>;
}

function workloadReport ({ workloads, runs }: WorkloadReport): WorkloadReport {
  return {
    workloads: workloads.map(({ id, title }) => ({ id, title })),
    runs: runs.map(({ workload, engine, summary }) => ({ workload, engine, summary })),
  }
}

// Vite includes these summaries in the lazy performance route. The download links use the original files.
export const performanceChartData = {
  frames: workloadReport(frames),
  forces: workloadReport(forces),
  drawing: workloadReport(drawing),
  collision: collision.runs.map(({ engine, mode, summary }) => ({ engine, mode, summary })),
  profile: profile.runs.filter(run => run.mode === 'timestamp').map(({ summary }) => ({
    first: summary.first, later: summary.later,
  })),
  raster: {
    cases: raster.cases.map(({ dpr, widthScale }) => ({ dpr, widthScale })),
    runs: raster.runs.map(({ engine, dpr, widthScale, summary }) => ({ engine, dpr, widthScale, summary })),
  },
}

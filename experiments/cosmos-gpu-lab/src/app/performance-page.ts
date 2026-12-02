import { performanceChartData } from 'virtual:performance-chart-data'
import type { WorkloadReport } from '../../scripts/performance-chart-data'
import source from '../docs/performance.md?raw'
import framesUrl from '../experiments/production-forces/package-timings.json?url&no-inline'
import forcesUrl from '../experiments/production-forces/force-timings.json?url&no-inline'
import collisionUrl from '../experiments/production-forces/collision-timings.json?url&no-inline'
import collisionProfileUrl from '../experiments/production-forces/collision-profile.json?url&no-inline'
import drawingUrl from '../experiments/production-forces/draw-timings.json?url&no-inline'
import rasterUrl from '../experiments/production-forces/link-raster-timings.json?url&no-inline'
import { renderMarkdown } from './markdown'
import { pairedMean, pairedTiming, type Summary, type Timing } from './performance-chart-scale'
import { renderCollision } from './performance-collision'
import { renderTimingMatrix } from './performance-matrix'
import { renderOverview } from './performance-overview'
import './performance-page.css'

type Engine = 'webgl' | 'webgpu'
type ProfilePhase = 'first' | 'later'
type ProfileStage = 'grid' | 'slots' | 'contacts' | 'integration'
type TimingPair = [Timing, Timing]

function compareEngines<T extends { engine: string }> (runs: T[], summary: (run: T) => Summary | undefined): TimingPair {
  const forEngine = (engine: Engine): Timing => pairedTiming(runs.filter(run => run.engine === engine).map(summary))
  return [forEngine('webgl'), forEngine('webgpu')]
}

function workloadTiming (report: WorkloadReport, id: string, metric: string): TimingPair {
  return compareEngines(report.runs.filter(run => run.workload === id), run => run.summary[metric])
}

function workloadMatrix (caption: string, report: WorkloadReport, metrics: Record<string, string>, scale: 'row' | 'shared'): HTMLElement {
  return renderTimingMatrix({
    caption,
    columns: Object.values(metrics),
    rows: report.workloads.map(({ id, title }) => ({
      label: title,
      cells: Object.keys(metrics).map(metric => workloadTiming(report, id, metric)),
    })),
    scale,
  })
}

function medians ([first, second]: TimingPair): [number | null, number | null] {
  return [first.p50, second.p50]
}

export function renderPerformancePage (host: HTMLElement): void {
  const { frames, forces, collision, profile, drawing, raster } = performanceChartData
  const stageTiming = (stage: ProfileStage): TimingPair => {
    const phaseTiming = (phase: ProfilePhase): Timing => pairedTiming(profile.map(summary => summary[phase]?.[stage]))
    return [phaseTiming('first'), phaseTiming('later')]
  }
  const linkTiming = (dpr: number, widthScale: number): TimingPair =>
    compareEngines(raster.runs.filter(run => run.dpr === dpr && run.widthScale === widthScale), run => run.summary)
  const collisionMedian = (mode: 'off' | 'on'): number | null =>
    pairedMean(collision.filter(run => run.engine === 'webgpu' && run.mode === mode).map(run => run.summary.later), 'p50')

  renderMarkdown(host, source, {}, {
    sectionNavigation: 'permalinks',
    tables: false,
    examples: {
      overview: slot => slot.append(renderOverview([
        { title: 'Frames', condition: 'Lasso 22,500 · step only', medians: medians(workloadTiming(frames, 'lasso-22500', 'step')) },
        { title: 'Forces', condition: 'Hubs 1M · normal settings', medians: medians(workloadTiming(forces, 'hubs-1000000', 'normal')) },
        { title: 'Collision', condition: 'Hubs 1M · WebGPU · ticks 2–8', series: 'collision', medians: [collisionMedian('off'), collisionMedian('on')] },
        { title: 'WebGPU collision stages', condition: 'Hubs 1M · contact resolution', series: 'phases', medians: medians(stageTiming('contacts')) },
        { title: 'Drawing', condition: 'Dense communities 1M · points and links', medians: medians(workloadTiming(drawing, 'dense-1000000', 'both')) },
        { title: 'Link width and pixel ratio', condition: 'YouTube 1M · default width · 1× pixel ratio', medians: medians(linkTiming(1, 1)) },
      ])),
      frames: slot => slot.append(workloadMatrix('Frame timings', frames, {
        movingCompleted: 'Moving frame interval', step: 'Step only', draw: 'Draw only', stepAndDraw: 'Step and draw',
      }, 'row')),
      forces: slot => slot.append(workloadMatrix('Force settings', forces, {
        normal: 'Normal settings', off: 'All strengths zero', repulsion: 'Repulsion only', springs: 'Link springs only',
      }, 'shared')),
      collision: slot => slot.append(renderCollision(collision)),
      collisionStages: slot => {
        const stages: Array<[ProfileStage, string]> = [
          ['grid', 'Grid construction'], ['slots', 'Slot selection'], ['contacts', 'Contact resolution'], ['integration', 'Apply position corrections'],
        ]
        slot.append(renderTimingMatrix({
          caption: 'WebGPU collision stage durations',
          series: 'phases',
          columns: stages.map(([, title]) => title),
          rows: [{ label: 'Hubs · 1M points · collision on', cells: stages.map(([key]) => stageTiming(key)) }],
        }))
      },
      drawing: slot => slot.append(workloadMatrix('Drawing times', drawing, {
        both: 'Points and links', points: 'Points only', links: 'Links only', owned: 'Ordinary paused frame',
      }, 'shared')),
      links: slot => {
        const sorted = (numbers: number[]): number[] => [...new Set(numbers)].sort((a, b) => a - b)
        const widths = sorted(raster.cases.map(c => c.widthScale))
        const ratios = sorted(raster.cases.map(c => c.dpr))
        slot.append(renderTimingMatrix({
          caption: 'Link draw time by width and pixel ratio',
          columns: widths.map(width => `${width}× link width`),
          rows: ratios.map(dpr => ({ label: `${dpr}× pixel ratio`, cells: widths.map(width => linkTiming(dpr, width)) })),
        }))
      },
      downloads: slot => {
        for (const [title, url, filename] of [
          ['Frames', framesUrl, 'package-timings'], ['Forces', forcesUrl, 'force-timings'],
          ['Collision', collisionUrl, 'collision-timings'], ['Collision stages', collisionProfileUrl, 'collision-profile'],
          ['Drawing', drawingUrl, 'draw-timings'], ['Link width', rasterUrl, 'link-raster-timings'],
        ]) {
          const link = document.createElement('a')
          link.textContent = `${title} JSON`
          link.href = url
          link.download = `cosmos-${filename}.json`
          slot.append(link)
        }
      },
    },
  })
}

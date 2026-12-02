import type { ResultChart } from '../../runtime/result-chart'

// Recorded in youtube-300k-solo-cost.spM29b using the two regular lanes per backend.
export const youtubeMotionResult: ResultChart = {
  title: 'Recorded prototype benchmark',
  context: 'GPU-completed frames at ticks 13–72 · Apple M3, Chrome 157 · ' +
    'Two solo runs each with the built WebGL Graph package and the Lab WebGPU prototype',
  unit: 'FPS',
  bars: [['WebGL', [16.3, 16.4]], ['WebGPU', [57.9, 59.8]]],
}

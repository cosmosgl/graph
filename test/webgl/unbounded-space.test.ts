import { describe, it, expect } from 'vitest'
import { luma, Texture, type Device } from '@luma.gl/core'
import { webgl2Adapter } from '@luma.gl/core/webgl'

import { Graph, type GraphConfig } from '@cosmos.gl/graph'
import { DataBounds, getBucketGridSize, type DataBoundsRunOptions } from '@/graph/modules/Shared/data-bounds'
import { COARSEST_GRID_SIZE } from '@/graph/modules/ForceManyBody'
import { ALL_PAIRS_MAX_POINTS } from '@/graph/modules/ForceCollision'
import { COLLISION_ROTATIONS, collisionRotationSeed, withCollisionGrid } from '@/graph/modules/ForceCollision/collision-grid'

/**
 * `spaceSize` sets the initial framing and bounds no position: graph size, not a
 * config constant, decides how large a layout gets. These tests pin the pieces that
 * make that true at a scale SwiftShader can run; the large-graph behaviour (hundreds
 * of thousands of points) is measured with the Space Size Wall story.
 */

const withCanvasGraph = async (
  config: GraphConfig,
  positions: Float32Array,
  run: (graph: Graph) => Promise<void>
): Promise<void> => {
  const div = document.createElement('div')
  div.style.width = '400px'
  div.style.height = '300px'
  document.body.appendChild(div)
  const graph = new Graph(div, { fitViewOnInit: false, rescalePositions: false, ...config })
  graph.setPointPositions(positions, true)
  graph.render()
  await graph.ready
  try {
    await run(graph)
  } finally {
    graph.destroy()
    div.remove()
  }
}

const createDevice = async (): Promise<Device> => luma.createDevice({
  type: 'webgl',
  adapters: [webgl2Adapter],
  createCanvasContext: { canvas: document.createElement('canvas') },
})

const destroyDevice = (device: Device): void => {
  device.canvasContext?.destroy()
  device.destroy()
}

const createFloatTexture = (device: Device, format: 'rgba32float' | 'rg32float', size: number, data: Float32Array): Texture => {
  const texture = device.createTexture({ width: size, height: size, format, usage: Texture.SAMPLE | Texture.COPY_DST })
  texture.copyImageData({ data, bytesPerRow: size * (format === 'rgba32float' ? 16 : 8), mipLevel: 0, x: 0, y: 0 })
  return texture
}

/** The box DataBounds must publish for these extremes: squared, fitted, floored, with the extent's reciprocal. */
const expectedBox = (lo: [number, number], hi: [number, number], minExtent: number): [number, number, number, number] => {
  const extent = Math.max(Math.max(hi[0] - lo[0], hi[1] - lo[1]), minExtent)
  return [(lo[0] + hi[0]) / 2 - extent / 2, (lo[1] + hi[1]) / 2 - extent / 2, extent, 1 / extent]
}

const expectBox = (actual: Float32Array, expected: [number, number, number, number]): void => {
  // float32 arithmetic in the shader vs float64 here
  for (let i = 0; i < 4; i += 1) {
    const e = expected[i] as number
    expect(Math.abs((actual[i] as number) - e)).toBeLessThanOrEqual(1e-5 * Math.max(i === 3 ? 0 : 1, Math.abs(e)))
  }
}

describe('data bounds (the box the many-body grid divides)', () => {
  // 40000 texels, 39000 points: more points than the 64² partial boxes (each one
  // strides through the list) and point indices past mediump int's 32767.
  const SIZE = 200
  const COUNT = 39000
  const MIN_EXTENT = 64

  const runBounds = (
    device: Device,
    positions: Float32Array,
    exit: Float32Array,
    exitSize: number,
    pointsNumber: number,
    originShift?: DataBoundsRunOptions['originShift']
  ): Float32Array => {
    const positionsTexture = createFloatTexture(device, 'rgba32float', SIZE, positions)
    // The engine's exit texture: rg32float, G = absent (or its 1×1 all-present stand-in)
    const exitTexture = createFloatTexture(device, 'rg32float', exitSize, exit)
    const bounds = new DataBounds(device)
    try {
      bounds.run({ positionsTexture, exitTexture, pointsTextureSize: SIZE, pointsNumber, minExtent: MIN_EXTENT, originShift })
      expect(bounds.texture).toBeDefined()
      return device.readPixelsToArrayWebGL(bounds.texture as Texture) as Float32Array
    } finally {
      bounds.destroy()
      positionsTexture.destroy()
      exitTexture.destroy()
    }
  }

  /** Live points in [100, 300]×[400, 500], with planted extremes, absent and non-finite points, and garbage past the count. */
  const createPoints = (): { positions: Float32Array; exit: Float32Array } => {
    const positions = new Float32Array(SIZE * SIZE * 4)
    const exit = new Float32Array(SIZE * SIZE * 2)
    let seed = 7
    const random = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }
    const set = (index: number, x: number, y: number): void => { positions[index * 4] = x; positions[index * 4 + 1] = y }
    for (let i = 0; i < COUNT; i += 1) set(i, 100 + random() * 200, 400 + random() * 100)
    // Texels past the point count hold leftovers, never points
    for (let i = COUNT; i < SIZE * SIZE; i += 1) set(i, -5000, -5000)
    // The extremes, two of them at indices past 32767
    set(38000, 50, 450)
    set(35000, 320, 450)
    set(100, 200, 380)
    set(5, 200, 510)
    // Absent points: a NaN one and one parked far away — neither is a live coordinate
    set(7, NaN, NaN)
    exit[7 * 2 + 1] = 1
    set(36000, 1e6, -1e6)
    exit[36000 * 2 + 1] = 1
    // Live but diverged: infinities and NaN must not set the box for everyone else
    set(9, Infinity, 450)
    set(33000, NaN, NaN)
    set(34000, 200, -Infinity)
    return { positions, exit }
  }

  it('squares and floors the box of the live, finite points', async () => {
    const device = await createDevice()
    try {
      const { positions, exit } = createPoints()
      const box = runBounds(device, positions, exit, SIZE, COUNT)
      // x spans 50..320 (270), y 380..510 (130): the square takes the larger side
      expectBox(box, expectedBox([50, 380], [320, 510], MIN_EXTENT))
    } finally {
      destroyDevice(device)
    }
  })

  it('floors a single point to minExtent around it, with the 1×1 all-present exit stand-in', async () => {
    const device = await createDevice()
    try {
      const { positions } = createPoints()
      positions[0] = 1234.5
      positions[1] = -987.25
      const box = runBounds(device, positions, new Float32Array(2), 1, 1)
      expectBox(box, expectedBox([1234.5, -987.25], [1234.5, -987.25], MIN_EXTENT))
    } finally {
      destroyDevice(device)
    }
  })

  it('degenerates to a valid minExtent box when every point is absent', async () => {
    const device = await createDevice()
    try {
      const { positions, exit } = createPoints()
      for (let i = 0; i < SIZE * SIZE; i += 1) exit[i * 2 + 1] = 1
      const box = runBounds(device, positions, exit, SIZE, COUNT)
      expectBox(box, expectedBox([0, 0], [0, 0], MIN_EXTENT))
    } finally {
      destroyDevice(device)
    }
  })

  it('pads by one coarsest cell and slides the origin back by the given part of it, keeping the points inside', async () => {
    const device = await createDevice()
    try {
      const { positions, exit } = createPoints()
      const [fx, fy, fitted] = expectedBox([50, 380], [320, 510], MIN_EXTENT)
      const cellsPerAxis = 8
      const cell = fitted / (cellsPerAxis - 1)
      const extent = fitted + cell
      // Asymmetric offsets, so swapped axes or a misordered uniform fail; and both ends of the range
      for (const offset of [[0.25, 0.75], [0, 0.999999], [0.999999, 0]] as [number, number][]) {
        const box = runBounds(device, positions, exit, SIZE, COUNT, { cellsPerAxis, offset })
        expectBox(box, [fx - offset[0] * cell, fy - offset[1] * cell, extent, 1 / extent])
        // The live points' extremes stay inside whatever the offset
        const [ox, oy, side] = box as unknown as [number, number, number]
        expect(ox).toBeLessThanOrEqual(50)
        expect(ox + side).toBeGreaterThanOrEqual(320)
        expect(oy).toBeLessThanOrEqual(380)
        expect(oy + side).toBeGreaterThanOrEqual(510)
      }
    } finally {
      destroyDevice(device)
    }
  })
})

describe('data bounds across the bucket-grid threshold', () => {
  // 1,000,000 texels: enough for both tiers on one texture — 262,144 points run
  // 64² → 8² → 1, anything above runs 128² → 16² → 1.
  const SIZE = 1000
  const THRESHOLD = 262_144
  const MIN_EXTENT = 64

  type InternalTarget = { texture: Texture; fbo: { destroyed: boolean } }
  type Internals = { bucketsTarget?: InternalTarget; blocksTarget?: InternalTarget }
  const internals = (bounds: DataBounds): Internals => bounds as unknown as Internals

  /**
   * Live points inside [100, 300]×[400, 500] + `offset`, the box's extremes and
   * the absent and non-finite points planted below index 1000 — so every point
   * count from 1000 up publishes the same box — and garbage past `liveCount`.
   */
  const createPoints = (offset: [number, number], liveCount = SIZE * SIZE): { positions: Float32Array; exit: Float32Array } => {
    const positions = new Float32Array(SIZE * SIZE * 4)
    const exit = new Float32Array(SIZE * SIZE * 2)
    let seed = 11
    const random = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }
    const set = (index: number, x: number, y: number): void => {
      positions[index * 4] = x + offset[0]
      positions[index * 4 + 1] = y + offset[1]
    }
    for (let i = 0; i < liveCount; i += 1) set(i, 101 + random() * 198, 401 + random() * 98)
    for (let i = liveCount; i < SIZE * SIZE; i += 1) set(i, -5000, -5000)
    set(900, 50, 450)
    set(901, 320, 450)
    set(902, 200, 380)
    set(903, 200, 510)
    set(7, NaN, NaN)
    exit[7 * 2 + 1] = 1
    set(8, 1e6, -1e6)
    exit[8 * 2 + 1] = 1
    positions[9 * 4] = Infinity
    positions[10 * 4] = NaN
    positions[10 * 4 + 1] = NaN
    positions[11 * 4 + 1] = -Infinity
    return { positions, exit }
  }

  const withTextures = async (
    data: { positions: Float32Array; exit: Float32Array },
    run: (device: Device, textures: { positionsTexture: Texture; exitTexture: Texture }) => void
  ): Promise<void> => {
    const device = await createDevice()
    const positionsTexture = createFloatTexture(device, 'rgba32float', SIZE, data.positions)
    const exitTexture = createFloatTexture(device, 'rg32float', SIZE, data.exit)
    try {
      run(device, { positionsTexture, exitTexture })
    } finally {
      positionsTexture.destroy()
      exitTexture.destroy()
      destroyDevice(device)
    }
  }

  it('sizes the first pass from the point count: 64² up to 262,144 points, 128² above', () => {
    for (const n of [1, 4096, 100_000, THRESHOLD - 1, THRESHOLD]) expect(getBucketGridSize(n)).toBe(64)
    for (const n of [THRESHOLD + 1, 300_000, 1_000_000, 1e8]) expect(getBucketGridSize(n)).toBe(128)
  })

  it('publishes the same box, bit for bit, on either side of the threshold', async () => {
    // min and max are exact, so the order the tiers fold the points in cannot
    // change the box. Two places — near the origin and a million units out —
    // with and without the origin shift.
    for (const offset of [[0, 0], [3e6, -2e6]] as [number, number][]) {
      await withTextures(createPoints(offset), (device, { positionsTexture, exitTexture }) => {
        for (const originShift of [undefined, { cellsPerAxis: 8, offset: [0.25, 0.75] as [number, number] }]) {
          const boxes = [THRESHOLD, THRESHOLD + 1, 600_000, SIZE * SIZE].map((pointsNumber) => {
            const bounds = new DataBounds(device)
            try {
              bounds.run({ positionsTexture, exitTexture, pointsTextureSize: SIZE, pointsNumber, minExtent: MIN_EXTENT, originShift })
              return Array.from(device.readPixelsToArrayWebGL(bounds.texture as Texture) as Float32Array)
            } finally {
              bounds.destroy()
            }
          })
          for (const box of boxes.slice(1)) expect(box).toEqual(boxes[0])
          if (!originShift) {
            const [ox, oy] = offset
            expectBox(new Float32Array(boxes[0] as number[]), expectedBox([50 + ox, 380 + oy], [320 + ox, 510 + oy], MIN_EXTENT))
          }
        }
      })
    }
  })

  it('skips the slots past the point count, and floors a coincident stack, on the 128² tier too', async () => {
    const liveCount = 999_000
    await withTextures(createPoints([0, 0], liveCount), (device, { positionsTexture, exitTexture }) => {
      const bounds = new DataBounds(device)
      try {
        bounds.run({ positionsTexture, exitTexture, pointsTextureSize: SIZE, pointsNumber: liveCount, minExtent: MIN_EXTENT })
        expect(internals(bounds).bucketsTarget?.texture.width).toBe(128)
        expectBox(device.readPixelsToArrayWebGL(bounds.texture as Texture) as Float32Array, expectedBox([50, 380], [320, 510], MIN_EXTENT))
      } finally {
        bounds.destroy()
      }
    })
    const stack = new Float32Array(SIZE * SIZE * 4)
    for (let i = 0; i < SIZE * SIZE; i += 1) { stack[i * 4] = 1234.5; stack[i * 4 + 1] = -987.25 }
    await withTextures({ positions: stack, exit: new Float32Array(SIZE * SIZE * 2) }, (device, { positionsTexture, exitTexture }) => {
      const boxes = [THRESHOLD, SIZE * SIZE].map((pointsNumber) => {
        const bounds = new DataBounds(device)
        try {
          bounds.run({ positionsTexture, exitTexture, pointsTextureSize: SIZE, pointsNumber, minExtent: MIN_EXTENT })
          return Array.from(device.readPixelsToArrayWebGL(bounds.texture as Texture) as Float32Array)
        } finally {
          bounds.destroy()
        }
      })
      expect(boxes[1]).toEqual(boxes[0])
      expectBox(new Float32Array(boxes[1] as number[]), expectedBox([1234.5, -987.25], [1234.5, -987.25], MIN_EXTENT))
    })
  })

  it('keeps the box texture through growth and shrink, reuses same-size targets and frees replaced ones', async () => {
    await withTextures(createPoints([0, 0]), (device, { positionsTexture, exitTexture }) => {
      const bounds = new DataBounds(device)
      const expected = expectedBox([50, 380], [320, 510], MIN_EXTENT)
      try {
        let boxTexture: Texture | undefined
        let previous: Internals = {}
        for (const pointsNumber of [1000, 300_000, 300_001, 1000, THRESHOLD, THRESHOLD + 1, SIZE * SIZE, 5000]) {
          bounds.run({ positionsTexture, exitTexture, pointsTextureSize: SIZE, pointsNumber, minExtent: MIN_EXTENT })
          const bucketGridSize = getBucketGridSize(pointsNumber)
          const current = { ...internals(bounds) }
          expect(current.bucketsTarget?.texture.width).toBe(bucketGridSize)
          expect(current.blocksTarget?.texture.width).toBe(bucketGridSize / 8)
          // Same tier: the same targets. A new tier: new targets, the old ones destroyed
          for (const key of ['bucketsTarget', 'blocksTarget'] as const) {
            const before = previous[key]
            if (!before) continue
            const resized = before.texture.width !== current[key]?.texture.width
            expect(current[key] === before).toBe(!resized)
            expect(before.texture.destroyed && before.fbo.destroyed).toBe(resized)
          }
          // The published texture is one object for the instance's whole life
          boxTexture ??= bounds.texture
          expect(bounds.texture).toBe(boxTexture)
          expectBox(device.readPixelsToArrayWebGL(bounds.texture as Texture) as Float32Array, expected)
          previous = current
        }
        const last = { ...internals(bounds) }
        bounds.destroy()
        expect(last.bucketsTarget?.texture.destroyed && last.blocksTarget?.texture.destroyed && boxTexture?.destroyed).toBe(true)
      } finally {
        bounds.destroy()
      }
    })
  })
})

/**
 * Runs the many-body force alone (no gravity, no centering, no links) on a point
 * set, the way the space-wall harnesses do, and returns the positions. `config`
 * overrides any of it.
 */
const runManyBody = async (
  positions: Float32Array,
  steps: number,
  onStep?: (graph: Graph, step: number) => void,
  config: GraphConfig = {}
): Promise<Float32Array> => {
  const div = document.createElement('div')
  div.style.width = '400px'
  div.style.height = '300px'
  document.body.appendChild(div)
  const graph = new Graph(div, {
    spaceSize: 4096,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
    renderLinks: false,
    simulationGravity: 0,
    simulationCenter: 0,
    simulationDecay: 1e12,
    randomSeed: 5,
    ...config,
  })
  try {
    graph.setPointPositions(positions, true)
    graph.render(1, 0)
    await graph.ready
    graph.pause()
    for (let step = 1; step <= steps; step += 1) {
      graph.step()
      onStep?.(graph, step)
    }
    return graph.getPointPositionsArray()
  } finally {
    graph.destroy()
    div.remove()
  }
}

const extentOf = (positions: Float32Array): number => {
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (let i = 0; i < positions.length; i += 2) {
    const x = positions[i] as number
    const y = positions[i + 1] as number
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x)
    minY = Math.min(minY, y)
    maxY = Math.max(maxY, y)
  }
  return Math.max(maxX - minX, maxY - minY)
}

describe('the many-body grid follows the data', () => {
  // Above the 4096-point threshold, so the grid path runs instead of the exact all-pairs pass
  const COUNT = 5000

  it('shifts the grid every tick by less than one coarsest cell, always over every point', async () => {
    // A fixed grid keeps its cell boundaries on fixed lines, and the force jumps
    // at every boundary: dense layouts drew a cross along the box's centre lines.
    let seed = 777
    const random = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }
    const positions = new Float32Array(COUNT * 2)
    for (let i = 0; i < COUNT; i += 1) {
      positions[i * 2] = 1000 + random() * 600
      positions[i * 2 + 1] = 2000 + random() * 300
    }
    // The positions the next step bins: with gravity and centering off, the
    // many-body pass is the step's first, so it reads what the last step wrote.
    let binned: Float32Array = positions
    const shifts: [number, number][] = []
    await runManyBody(positions, 8, (graph) => {
      const forceManyBody = (graph.simulation as unknown as { forceManyBody?: { dataBounds?: DataBounds } }).forceManyBody
      const texture = forceManyBody?.dataBounds?.texture
      expect(texture).toBeDefined()
      const box = graph.simulation.device?.readPixelsToArrayWebGL(texture as Texture) as Float32Array
      const [ox, oy, extent] = box as unknown as [number, number, number]
      let minX = Infinity
      let maxX = -Infinity
      let minY = Infinity
      let maxY = -Infinity
      for (let i = 0; i < COUNT; i += 1) {
        const x = binned[i * 2] as number
        const y = binned[i * 2 + 1] as number
        minX = Math.min(minX, x)
        maxX = Math.max(maxX, x)
        minY = Math.min(minY, y)
        maxY = Math.max(maxY, y)
      }
      const fitted = Math.max(maxX - minX, maxY - minY)
      const cell = fitted / (COARSEST_GRID_SIZE - 1)
      // Padded by one coarsest cell…
      expect(Math.abs(extent - (fitted + cell))).toBeLessThanOrEqual(1e-5 * extent)
      // …over every point…
      expect(ox).toBeLessThanOrEqual(minX)
      expect(oy).toBeLessThanOrEqual(minY)
      expect(ox + extent).toBeGreaterThanOrEqual(maxX)
      expect(oy + extent).toBeGreaterThanOrEqual(maxY)
      // …slid back from the fitted square by less than that cell
      const u = ((minX + maxX) / 2 - fitted / 2 - ox) / cell
      const v = ((minY + maxY) / 2 - fitted / 2 - oy) / cell
      for (const shift of [u, v]) {
        expect(shift).toBeGreaterThan(-1e-3)
        expect(shift).toBeLessThan(1 + 1e-3)
      }
      shifts.push([u, v])
      binned = graph.getPointPositionsArray()
    })
    // Re-drawn every tick, and spread over the cell rather than stuck near one place
    expect(new Set(shifts.map(([u, v]) => `${u.toFixed(4)},${v.toFixed(4)}`)).size).toBe(shifts.length)
    const us = shifts.map(([u]) => u)
    expect(Math.max(...us) - Math.min(...us)).toBeGreaterThan(0.3)
  })
})

/**
 * Runs the collision force alone (no repulsion, gravity or centering) on a
 * point set and returns the positions.
 */
const runCollision = async (positions: Float32Array, steps: number, config: GraphConfig = {}): Promise<Float32Array> => {
  const div = document.createElement('div')
  div.style.width = '400px'
  div.style.height = '300px'
  document.body.appendChild(div)
  const graph = new Graph(div, {
    spaceSize: 4096,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
    renderLinks: false,
    simulationRepulsion: 0,
    simulationGravity: 0,
    simulationCenter: 0,
    simulationCollision: 1,
    simulationDecay: 1e12,
    randomSeed: 9,
    pointDefaultSize: 12,
    ...config,
  })
  try {
    graph.setPointPositions(positions, true)
    graph.render(1, 0)
    await graph.ready
    graph.pause()
    for (let step = 0; step < steps; step += 1) graph.step()
    return graph.getPointPositionsArray()
  } finally {
    graph.destroy()
    div.remove()
  }
}

/** `count` points scattered over a `side`-unit square around the origin: an overlapping cluster to place anywhere. */
const createCluster = (count: number, side: number): Float64Array => {
  let seed = 808
  const random = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }
  const cluster = new Float64Array(count * 2)
  for (let i = 0; i < count * 2; i += 1) cluster[i] = (random() - 0.5) * side
  return cluster
}

/** Copies of the cluster at each centre, back to back in one position array. */
const placeClusters = (cluster: Float64Array, centres: readonly (readonly [number, number])[]): Float32Array => {
  const count = cluster.length / 2
  const positions = new Float32Array(count * 2 * centres.length)
  centres.forEach(([cx, cy], c) => {
    for (let i = 0; i < count; i += 1) {
      positions[(c * count + i) * 2] = cx + (cluster[i * 2] as number)
      positions[(c * count + i) * 2 + 1] = cy + (cluster[i * 2 + 1] as number)
    }
  })
  return positions
}

/** In x order, once the gap reaches the distance, every later point is too far away. */
const countPairsCloserThan = (positions: Float32Array, distance: number): number => {
  const points = Array.from({ length: positions.length / 2 }, (_, i) => (
    [positions[2 * i]!, positions[2 * i + 1]!] as const
  )).sort((a, b) => a[0] - b[0])
  let pairs = 0
  for (let i = 0; i < points.length; i += 1) {
    const [x, y] = points[i]!
    for (let j = i + 1; j < points.length; j += 1) {
      const [nextX, nextY] = points[j]!
      const dx = nextX - x
      if (dx >= distance) break
      const dy = nextY - y
      if (Math.abs(dy) < distance && Math.hypot(dx, dy) < distance) pairs += 1
    }
  }
  return pairs
}

describe('the collision hash counts cells from the world origin', () => {
  // The hash runs above ALL_PAIRS_MAX_POINTS only; at or below it every pair is
  // tested exactly. Every point set here is larger, so each test runs the peel,
  // the slot array and the contact pass. At this count the hash is 256 texels
  // per axis.
  const COUNT = ALL_PAIRS_MAX_POINTS + 104
  // The square 4,200 points scatter over for an overlapping cluster: the
  // density of 800 points over 120 units, about four contact ranges of overlap
  // at size 12.
  const SIDE = 275

  it('resolves the same overlapping cluster wherever it sits, to float rounding', async () => {
    // Compare one constraint pass: repeated pairwise projections amplify the
    // initial float32 rounding differences at translated world coordinates.
    // Cells counted from a fixed origin must not change the initial collision
    // response wherever the cluster sits.
    const cluster = createCluster(COUNT, SIDE)
    const layoutAt = async (cx: number, cy: number): Promise<Float64Array> => {
      const result = await runCollision(placeClusters(cluster, [[cx, cy]]), 1)
      const relative = new Float64Array(COUNT * 2)
      for (let i = 0; i < COUNT; i += 1) {
        relative[i * 2] = (result[i * 2] as number) - cx
        relative[i * 2 + 1] = (result[i * 2 + 1] as number) - cy
      }
      return relative
    }

    const reference = await layoutAt(2048, 2048)
    const referenceExtent = extentOf(new Float32Array(reference))
    for (const [cx, cy] of [[1000, 3100], [2900.37, 1500.71]] as const) {
      const moved = await layoutAt(cx, cy)
      let sumSquares = 0
      for (let i = 0; i < COUNT * 2; i += 1) sumSquares += ((moved[i] as number) - (reference[i] as number)) ** 2
      const rms = Math.sqrt(sumSquares / COUNT)
      // Measured on SwiftShader: 1.3e-6 and 1.9e-6 of the 287-unit extent
      expect(rms / referenceExtent).toBeLessThan(1e-4)
    }
  })

  it('keeps the cell at the contact range for a large collision radius', async () => {
    // A 60-unit contact range: the cell is 60 units however small the cluster
    // is. A cell fitted to the cluster instead — its extent / 256, a few
    // units — leaves the 3×3 scan reaching almost none of the overlapping
    // points, and the cluster never spreads.
    const side = 778 // the density of 100 points over 120 units
    const start = placeClusters(createCluster(COUNT, side), [[2048, 2048]])
    const before = countPairsCloserThan(start, 0.9 * 60)
    const result = await runCollision(start, 100, { simulationCollisionRadius: 30 })
    const after = countPairsCloserThan(result, 0.9 * 60)
    // Measured on SwiftShader: 21,502 of 126,028 overlapping pairs left after
    // 100 steps, the cluster 2,351 units wide from 778.
    expect(after).toBeLessThan(before / 4)
    expect(extentOf(result)).toBeGreaterThan(2000)
  })

  it('keeps the contact-range cell across a layout hundreds of contact ranges wide', async () => {
    // Three copies of a cluster across an 8000-unit space: a layout ~7600
    // units wide, 633 contact ranges at size 12 — more than the 256 texels of
    // the hash, so the copies alias onto each other's texels and the block
    // rotation is in play. Each copy must still bin on 12-unit cells and
    // spread as the others do.
    const perCopy = Math.ceil(COUNT / 3)
    const side = 224 // the density of SIDE for COUNT
    const centres = [[300, 300], [4000, 4000], [7700, 7700]] as const
    const result = await runCollision(placeClusters(createCluster(perCopy, side), centres), 100, { spaceSize: 8000 })
    const extents = centres.map((_, c) => extentOf(result.subarray(c * perCopy * 2, (c + 1) * perCopy * 2)))
    // Measured on SwiftShader (from 224): 376.0, 374.5 and 374.7
    for (const extent of extents) expect(extent).toBeGreaterThan(350)
    expect(Math.max(...extents) / Math.min(...extents)).toBeLessThan(1.1)
  })

  it('leaves a dense cluster unchanged with one point far away', async () => {
    // One point 7400 units from the cluster. Nothing is measured from the
    // layout: the cell stays the contact range (12) and that point hashes to
    // a texel of its own. A cell sized to fit a fixed count over the layout's
    // extent would change the cluster's collision response. Twenty-five
    // successive rotation seeds cover changing hash aliases without waiting
    // for the layouts to converge.
    const cluster = placeClusters(createCluster(COUNT, SIDE), [[500, 500]])
    const positions = new Float32Array(COUNT * 2 + 2)
    positions.set(cluster)
    positions.set([7900, 7900], COUNT * 2)
    const alone = await runCollision(cluster, 25, { spaceSize: 8000 })
    const result = await runCollision(positions, 25, { spaceSize: 8000 })
    const withOutlier = result.subarray(0, COUNT * 2)
    const changedCoordinate = withOutlier.findIndex((value, index) => value !== alone[index])
    expect(changedCoordinate, 'the outlier changed a cluster coordinate').toBe(-1)
    expect(Array.from(result.subarray(COUNT * 2))).toEqual([7900, 7900])
  })
})

describe('the collision hash bins in both programs alike (collision-grid.ts)', () => {
  it('resolves every overlapping pair planted across a cell boundary, through the engine\'s own programs', async () => {
    // The agreement below, end to end: build-nearfield-slots.vert and
    // force-collision-slots.frag as the engine compiles them, uniform blocks
    // and all. The contact pass skips its own index and checks every
    // candidate's world cell, so a point the two programs bin differently is
    // never pushed by itself — it is missed by its neighbours instead: listed
    // under one cell by the peel, filed under another by the check. So the
    // probe is overlap, not isolation. Cells are counted from the world
    // origin, 2048 at the space the run uses. On every lattice site, eight
    // cells from the next, two points 4 or 5.66 units apart — inside the
    // 8-unit contact — each within 3 ULPs of a half-cell boundary; over 520
    // cells per axis, more than the grid's 256, so the cells reach their
    // texels through the block rotation as well. Every one of them must
    // move; two isolated points must not.
    const CELL = 8
    const ORIGIN = 2048
    let seed = 7
    const random = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }
    const bits = new Float32Array(1)
    const ulps = new Int32Array(bits.buffer)
    /** The position at half-cell index `half` from the origin, moved by up to 3 ULPs either way. */
    const plant = (half: number): number => {
      bits[0] = ORIGIN + half * (CELL / 2)
      ulps[0] = (ulps[0] as number) + Math.floor(random() * 7) - 3
      return bits[0] as number
    }
    const coordinates = [48, 48, 9048, 9048]
    for (let cellX = 10; cellX <= 522; cellX += 8) {
      for (let cellY = 10; cellY <= 522; cellY += 8) {
        const halfX = 2 * cellX + Math.floor(random() * 5) - 2
        const halfY = 2 * cellY + Math.floor(random() * 5) - 2
        // The partner one half cell over in x, and in y half the time
        coordinates.push(plant(halfX), plant(halfY), plant(halfX + 1), plant(halfY + Math.floor(random() * 2)))
      }
    }
    // 65 × 65 pairs and the two isolated points: the slot path
    const count = coordinates.length / 2
    expect(count).toBeGreaterThan(ALL_PAIRS_MAX_POINTS)
    const positions = new Float32Array(coordinates)
    const result = await runCollision(positions, 1, { pointDefaultSize: CELL })
    let still = 0
    for (let i = 2; i < count; i += 1) {
      if (result[i * 2] === positions[i * 2] && result[i * 2 + 1] === positions[i * 2 + 1]) still += 1
    }
    // Measured with the contact pass scaling by 1.000001 more than the peel,
    // in its own cell and in the world-cell check alike: 3,292 of the 8,450
    // points stayed, on SwiftShader.
    expect(still).toBe(0)
    expect(Array.from(result.subarray(0, 4))).toEqual([48, 48, 9048, 9048])
  })

  it('puts every position in the same cell and texel in the vertex and the fragment program', () => {
    // The peel pass (a vertex program) bins each point and the contact pass
    // (a fragment program) recomputes the cell of the point it shades and of
    // every candidate: they must agree, or a contact is missed. Positions are
    // planted within 2 ULPs of cell boundaries — where a division, or a
    // multiply-add fused in one program only, would split them — over cells
    // -1500..2600 from the anchor, sixteen blocks of a 256-texel grid per
    // axis. The texels are checked against the block rotation run in
    // JavaScript, and in the fragment program for the cell diagonally before
    // — the 3×3 scan's neighbour, often in another block.
    const SIZE = 64
    const COUNT = SIZE * SIZE
    const GRID = 256
    const f = Math.fround
    const origin = [f(-20000.3), f(19000.7)] as const
    const cellSize = 12
    const cellsPerUnit = f(1 / cellSize)
    // A tick past the first, whose seed is not zero
    const rotationSeed = collisionRotationSeed(3)

    const gl = document.createElement('canvas').getContext('webgl2') as WebGL2RenderingContext
    expect(gl.getExtension('EXT_color_buffer_float')).not.toBeNull()
    const compile = (vs: string, fs: string): WebGLProgram => {
      const program = gl.createProgram() as WebGLProgram
      for (const [type, source] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
        const shader = gl.createShader(type) as WebGLShader
        gl.shaderSource(shader, source)
        gl.compileShader(shader)
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(String(gl.getShaderInfoLog(shader)))
        gl.attachShader(program, shader)
      }
      gl.linkProgram(program)
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(String(gl.getProgramInfoLog(program)))
      return program
    }
    const floatTexture = (width: number, height: number, data: Float32Array | null): WebGLTexture => {
      const texture = gl.createTexture() as WebGLTexture
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, data)
      return texture
    }

    const header = `#version 300 es
precision highp float;
uniform highp sampler2D positionsTexture;
uniform vec2 origin;
uniform float cellsPerUnit;
uniform float rotationSeed;
// @collision-grid
`
    // Vertex program: [cell, its texel], one point per output texel.
    const vertexBinning = compile(withCollisionGrid(`${header}
flat out vec4 binned;
void main() {
  ivec2 texel = ivec2(gl_VertexID % ${SIZE}, gl_VertexID / ${SIZE});
  highp ivec2 cell = collisionCell(texelFetch(positionsTexture, texel, 0).xy, origin, cellsPerUnit);
  binned = vec4(vec2(cell), vec2(collisionTexel(cell, rotationSeed, ${GRID})));
  gl_Position = vec4(2.0 * (vec2(texel) + 0.5) / ${SIZE}.0 - 1.0, 0.0, 1.0);
  gl_PointSize = 1.0;
}`), '#version 300 es\nprecision highp float;\nflat in vec4 binned;\nout vec4 color;\nvoid main() { color = binned; }')
    // Fragment program: [cell, the texel of the cell before it] — the 3×3
    // scan's wrapped neighbour.
    const fragmentBinning = compile('#version 300 es\nin vec2 corner;\nvoid main() { gl_Position = vec4(corner, 0.0, 1.0); }', withCollisionGrid(`${header}
out vec4 color;
void main() {
  highp ivec2 cell = collisionCell(texelFetch(positionsTexture, ivec2(gl_FragCoord.xy), 0).xy, origin, cellsPerUnit);
  color = vec4(vec2(cell), vec2(collisionTexel(cell + ivec2(-1), rotationSeed, ${GRID})));
}`))

    let seed = 31
    const random = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }
    const bits = new Float32Array(1)
    const ulps = new Int32Array(bits.buffer)
    const positions = new Float32Array(COUNT * 4)
    for (let i = 0; i < COUNT; i += 1) {
      for (let axis = 0; axis < 2; axis += 1) {
        const cell = Math.floor(random() * 4100) - 1500
        bits[0] = (origin[axis] as number) + cell * cellSize
        ulps[0] = (ulps[0] as number) + Math.floor(random() * 5) - 2
        positions[i * 4 + axis] = bits[0] as number
      }
    }
    const positionsTexture = floatTexture(SIZE, SIZE, positions)
    const outputTexture = floatTexture(SIZE, SIZE, null)
    const framebuffer = gl.createFramebuffer()
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, outputTexture, 0)
    gl.viewport(0, 0, SIZE, SIZE)
    const corners = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, corners)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)

    const run = (program: WebGLProgram, draw: () => void): Float32Array => {
      gl.useProgram(program)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, positionsTexture)
      gl.uniform1i(gl.getUniformLocation(program, 'positionsTexture'), 0)
      gl.uniform2f(gl.getUniformLocation(program, 'origin'), origin[0], origin[1])
      gl.uniform1f(gl.getUniformLocation(program, 'cellsPerUnit'), cellsPerUnit)
      gl.uniform1f(gl.getUniformLocation(program, 'rotationSeed'), rotationSeed)
      gl.clearColor(0.5, 0.5, 0.5, 0.5)
      gl.clear(gl.COLOR_BUFFER_BIT)
      draw()
      const pixels = new Float32Array(COUNT * 4)
      gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.FLOAT, pixels)
      return pixels
    }

    // Strict float32: the cell is floor((p - o) · (1 / cellSize)).
    const expectedCell = (p: number, axis: number): number =>
      Math.floor(f(f(p - (origin[axis] as number)) * cellsPerUnit))
    // A block's rotation, r(k) = a·k² + (b + seed)·k modulo the grid, in 32-bit
    // integer arithmetic as GLSL ES defines highp uint; each axis takes its
    // rotation from the block along the other one.
    const rotation = (block: number, [a, b]: readonly [number, number]): number =>
      (Math.imul(Math.imul(a, block), block) + Math.imul(b + rotationSeed, block)) & (GRID - 1)
    const texelOf = (cellX: number, cellY: number): readonly [number, number] => {
      const rotationX = rotation(Math.floor(cellY / GRID), COLLISION_ROTATIONS[0])
      const rotationY = rotation(Math.floor(cellX / GRID), COLLISION_ROTATIONS[1])
      return [(cellX + rotationX) & (GRID - 1), (cellY + rotationY) & (GRID - 1)]
    }

    try {
      const fromVertex = run(vertexBinning, () => gl.drawArrays(gl.POINTS, 0, COUNT))
      const fromFragment = run(fragmentBinning, () => {
        const location = gl.getAttribLocation(fragmentBinning, 'corner')
        gl.enableVertexAttribArray(location)
        gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        gl.disableVertexAttribArray(location)
      })
      let disagreements = 0
      let lowest = Infinity
      let highest = -Infinity
      let rotated = 0
      for (let i = 0; i < COUNT; i += 1) {
        const cell = [0, 1].map((axis) => expectedCell(positions[i * 4 + axis] as number, axis)) as [number, number]
        const texel = texelOf(cell[0], cell[1])
        const neighbour = texelOf(cell[0] - 1, cell[1] - 1)
        for (let axis = 0; axis < 2; axis += 1) {
          lowest = Math.min(lowest, cell[axis] as number)
          highest = Math.max(highest, cell[axis] as number)
          if (fromVertex[i * 4 + axis] !== cell[axis] || fromFragment[i * 4 + axis] !== cell[axis]) disagreements += 1
          if (fromVertex[i * 4 + 2 + axis] !== texel[axis] || fromFragment[i * 4 + 2 + axis] !== neighbour[axis]) disagreements += 1
        }
        const [blockX, blockY] = [Math.floor(cell[0] / GRID), Math.floor(cell[1] / GRID)]
        if (blockX !== 0 || blockY !== 0) rotated += 1
      }
      expect(disagreements).toBe(0)
      // Both ends of the grid were crossed, and most cells lie outside the
      // anchor's block, where their texels are rotated
      expect(lowest).toBeLessThan(-1000)
      expect(highest).toBeGreaterThan(2 * GRID)
      expect(rotated).toBeGreaterThan(COUNT / 2)
    } finally {
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  })
})

describe('the step bound (update-position.frag)', () => {
  it('drops a non-finite step and shortens a long one to maxStep, along its direction', async () => {
    // Velocities written straight into the velocity texture, then one position
    // update. friction 1: the step is the velocity. maxStep is the space, 4096.
    const MAX_STEP = 4096
    const velocities: readonly (readonly [number, number])[] = [
      [NaN, 0], [0, NaN], [NaN, NaN], [Infinity, 0], [-Infinity, 5], [Infinity, -Infinity],
      // Finite but huge: its length, and the reciprocal of 3e38, are past float32's range
      [1e10, 0], [-1e20, 2e20], [2e19, 2e19], [3e38, 3e38], [3e38, -1],
      // Within the bound, the bound itself, and just over it
      [100, -50], [MAX_STEP, 0], [2890, 2890], [2900, 2900],
      // A finite sub-unit movement at a coordinate that a half-float sampler rounds.
      [1.5, -0.25],
    ]
    const count = velocities.length
    const positions = new Float32Array(count * 2)
    for (let i = 0; i < count; i += 1) positions.set([1000 + i * 10, -3000 + i * 7], i * 2)
    positions.set([4096.25, 4097.25], (count - 1) * 2)
    await withCanvasGraph({ spaceSize: 4096, simulationFriction: 1, enableRenderLoop: false }, positions, async (graph) => {
      graph.pause()
      const points = graph.simulation.points
      const size = graph.simulation.store.pointsTextureSize
      expect(points?.velocityTexture).toBeDefined()
      const velocity = new Float32Array(size * size * 4)
      velocities.forEach(([x, y], i) => velocity.set([x, y], i * 4))
      points?.velocityTexture?.copyImageData({ data: velocity, bytesPerRow: size * 16, mipLevel: 0, x: 0, y: 0 })
      const before = graph.getPointPositionsArray()
      points?.updatePosition()
      const after = graph.getPointPositionsArray()
      expect(Array.from(after.slice(-2))).toEqual([4097.75, 4097])

      velocities.forEach(([vx, vy], i) => {
        const x = after[i * 2] as number
        const y = after[i * 2 + 1] as number
        expect(Number.isFinite(x) && Number.isFinite(y)).toBe(true)
        if (!Number.isFinite(vx) || !Number.isFinite(vy)) {
          // Not a step at all: the point stays exactly where it was
          expect([x, y]).toEqual([before[i * 2], before[i * 2 + 1]])
          return
        }
        const length = Math.hypot(vx, vy)
        const scale = length > MAX_STEP ? MAX_STEP / length : 1
        // float32 positions in the thousands: a few thousandths of a unit
        expect(x - (before[i * 2] as number)).toBeCloseTo(vx * scale, 2)
        expect(y - (before[i * 2 + 1] as number)).toBeCloseTo(vy * scale, 2)
      })
    })
  })
})

// Installed as a Playwright init script. Everything it needs lives in the
// closure so both measurements can load the same sealed Graph bundle.
export function installCollisionTimestamps(mode) {
  if (mode !== 'timestamp' && mode !== 'split') throw new Error('Expected timestamp or split profiling')
  const timed = mode === 'timestamp'
  const order = ['other', 'grid', 'slots', 'contacts', 'integration']
  const collisionPhases = { clearHeads: 'grid', linkPoints: 'grid', selectSlots: 'slots', hashed: 'contacts' }
  const queryCapacity = 8 * order.length * 2
  const pipelines = new WeakMap()
  let restoreDevice, restoreEncoder, querySet, active, firstPasses
  let pending = []
  let ticksChecked = 0
  let timestampFeature = false

  function describe(pipeline) {
    if (pipelines.has(pipeline)) return pipelines.get(pipeline)
    const { entryPoint = 'main', shader } = pipeline.props
    const source = shader.props.source
    if (!source) throw new Error('Missing WGSL for ' + entryPoint)
    let phase = 'other'
    if (source.includes('struct CollisionGrid')) {
      phase = collisionPhases[entryPoint]
      if (!phase) throw new Error('Unrecognized collision dispatch ' + entryPoint)
    }
    const integrator = entryPoint === 'main' && source.includes('let velocity = forces[i].xy;') && source.includes('largestVelocity')
    const info = { entryPoint, phase, integrator }
    pipelines.set(pipeline, info)
    return info
  }

  function wrapPass(begin, props, tick) {
    if (tick.originalPasses++ !== 0) throw new Error('Expected one packaged compute pass per tick')
    let pass, group, entryPoint
    return {
      setPipeline(pipeline) {
        const info = describe(pipeline)
        const phase = group?.phase === 'contacts' && info.integrator ? 'integration' : info.phase
        if (phase !== group?.phase) {
          const index = tick.passes.length
          if (phase !== order[index]) throw new Error('Unexpected phase ' + phase + ' after ' + group?.phase)
          pass?.end()
          const start = tick.queryBase + 2 * index
          pass = begin(timed ? { ...props, timestampQuerySet: querySet, beginTimestampIndex: start, endTimestampIndex: start + 1 } : props)
          group = { phase, dispatches: [] }
          tick.passes.push(group)
        }
        entryPoint = info.entryPoint
        pass.setPipeline(pipeline)
      },
      setBindings(bindings) { pass.setBindings(bindings) },
      dispatch(x, y = 1, z = 1) {
        group.dispatches.push({ entryPoint, workgroups: [x, y, z] })
        pass.dispatch(x, y, z)
      },
      end() {
        pass?.end()
        tick.ended = true
      },
    }
  }

  window.collisionProfile = {
    enableTimestamps(luma) {
      if (restoreDevice) throw new Error('Collision device hook already installed')
      const createDevice = luma.createDevice
      luma.createDevice = function (props = {}) {
        const optionalFeatures = new Set([...(props.optionalFeatures ?? []), 'timestamp-query'])
        return createDevice.call(this, { ...props, optionalFeatures: [...optionalFeatures] })
      }
      restoreDevice = () => { luma.createDevice = createDevice }
    },
    attach(device) {
      if (restoreEncoder) throw new Error('Collision encoder hook already installed')
      timestampFeature = device.features.has('timestamp-query')
      if (!timestampFeature) throw new Error('The sealed Graph device requires timestamp-query for this profile')
      if (timed) querySet = device.createQuerySet({ type: 'timestamp', count: queryCapacity })
      const createEncoder = device.createCommandEncoder
      device.createCommandEncoder = function (...args) {
        const encoder = createEncoder.apply(this, args)
        if (active) {
          const tick = active
          const begin = encoder.beginComputePass.bind(encoder)
          encoder.beginComputePass = (props = {}) => wrapPass(begin, props, tick)
        }
        return encoder
      }
      restoreEncoder = () => { device.createCommandEncoder = createEncoder }
    },
    begin(tick) {
      if (!restoreEncoder || active || pending.length === 8) throw new Error('Invalid collision profile tick boundary')
      active = { tick, originalPasses: 0, ended: false, queryBase: pending.length * 2 * order.length, passes: [] }
    },
    end() {
      const row = active
      active = undefined
      if (!row?.ended || row.passes.length !== order.length || !row.passes[0].dispatches.length) {
        throw new Error('Incomplete packaged collision step')
      }
      const collisionEntries = row.passes.slice(1).map(group => group.dispatches.map(d => d.entryPoint).join(','))
      if (collisionEntries.join('|') !== 'clearHeads,linkPoints|selectSlots|hashed|main') {
        throw new Error('Unexpected collision dispatch sequence: ' + collisionEntries)
      }
      firstPasses ??= row.passes
      if (JSON.stringify(row.passes.slice(1)) !== JSON.stringify(firstPasses.slice(1))) {
        throw new Error('Collision workgroups changed within the hub trajectory')
      }
      pending.push(row)
      ticksChecked++
    },
    async read() {
      if (active) throw new Error('Finish the measured step before reading timestamps')
      const rows = pending
      pending = []
      if (!timed || !rows.length) return []
      const queryCount = rows.length * 2 * order.length
      const stamps = await querySet.readResults({ firstQuery: 0, queryCount })
      if (stamps.length !== queryCount) throw new Error('Incomplete GPU timestamp readback')
      function elapsed(start, end) {
        if (start <= 0n || end < start) throw new Error('Invalid GPU timestamp pair: ' + [start, end])
        return Number(end - start) / 1e6
      }
      return rows.map(({ tick, queryBase }) => {
        const row = { tick }
        for (const [i, phase] of order.entries()) {
          const start = queryBase + i * 2
          if (i > 0 && stamps[start] < stamps[start - 1]) throw new Error('Overlapping GPU intervals before ' + phase + ' at tick ' + tick)
          row[phase] = elapsed(stamps[start], stamps[start + 1])
        }
        row.span = elapsed(stamps[queryBase], stamps[queryBase + 2 * order.length - 1])
        return row
      })
    },
    manifest() { return { mode, strategy: 'luma-split-compute-passes', timestampFeature, passes: firstPasses, ticksChecked } },
    destroy() {
      restoreEncoder?.()
      restoreDevice?.()
      querySet?.destroy()
    },
  }
}

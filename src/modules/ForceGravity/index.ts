import { Buffer, UniformStore, type Device, type Framebuffer, type Texture } from '@luma.gl/core'
import { Model } from '@luma.gl/engine'
import { BASE_PIPELINE_PARAMETERS } from '@/graph/modules/core-module'

import forceFrag from '@/graph/modules/ForceGravity/force-gravity.frag?raw'
import updateVert from '@/graph/modules/Shared/quad.vert?raw'

export class ForceGravity {
  private runCommand: Model | undefined
  private vertexCoordBuffer: Buffer | undefined
  private uniformStore: UniformStore<{
    forceGravityUniforms: {
      gravity: number;
      worldOrigin: [number, number];
      alpha: number;
    };
  }> | undefined

  public constructor (private readonly device: Device) {}

  public initPrograms (): void {
    const { device } = this
    this.vertexCoordBuffer ||= device.createBuffer({
      data: new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    })

    this.uniformStore ||= new UniformStore(device, {
      forceGravityUniforms: {
        uniformTypes: {
          // Order MUST match shader declaration order (std140 layout)
          gravity: 'f32',
          worldOrigin: 'vec2<f32>',
          alpha: 'f32',
        },
      },
    })

    this.runCommand ||= new Model(device, {
      fs: forceFrag,
      vs: updateVert,
      topology: 'triangle-strip',
      vertexCount: 4,
      attributes: {
        vertexCoord: this.vertexCoordBuffer,
      },
      bufferLayout: [
        { name: 'vertexCoord', format: 'float32x2' },
      ],
      defines: {
        USE_UNIFORM_BUFFERS: true,
      },
      bindings: {
        // Create uniform buffer binding
        // Update it later by calling uniformStore.setUniforms()
        forceGravityUniforms: this.uniformStore.getManagedUniformBuffer('forceGravityUniforms'),
        // All texture bindings will be set dynamically in run() method
      },
      parameters: BASE_PIPELINE_PARAMETERS,
    })
  }

  public run (
    positionsTexture: Texture | undefined, velocityFbo: Framebuffer | undefined,
    gravity: number, worldOrigin: [number, number], alpha: number
  ): void {
    if (!this.runCommand || !this.uniformStore) return
    if (!positionsTexture || positionsTexture.destroyed || !velocityFbo || velocityFbo.destroyed) return

    this.uniformStore.setUniforms({
      forceGravityUniforms: { gravity, worldOrigin, alpha },
    })

    this.runCommand.setBindings({ positionsTexture })

    const pass = this.device.beginRenderPass({
      framebuffer: velocityFbo,
      clearColor: [0, 0, 0, 0],
    })
    this.runCommand.draw(pass)
    pass.end()
  }

  /**
   * Destruction order matters
   * Models -> Framebuffers -> Textures -> UniformStores -> Buffers
   */
  public destroy (): void {
    // 1. Destroy Models FIRST (they destroy _gpuGeometry if exists, and _uniformStore)
    this.runCommand?.destroy()
    this.runCommand = undefined

    // 2. Destroy Framebuffers (before textures they reference)
    // ForceGravity has no framebuffers

    // 3. Destroy Textures
    // ForceGravity has no textures

    // 4. Destroy UniformStores (Models already destroyed their managed uniform buffers)
    this.uniformStore?.destroy()
    this.uniformStore = undefined

    // 5. Destroy Buffers (passed via attributes - NOT owned by Models, must destroy manually)
    if (this.vertexCoordBuffer && !this.vertexCoordBuffer.destroyed) {
      this.vertexCoordBuffer.destroy()
    }
    this.vertexCoordBuffer = undefined
  }
}

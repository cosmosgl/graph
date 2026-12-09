import { Buffer, UniformStore, type Device, type Framebuffer, type Texture } from '@luma.gl/core'
import { Model } from '@luma.gl/engine'
import { BASE_PIPELINE_PARAMETERS } from '@/graph/modules/core-module'

import forceFrag from '@/graph/modules/ForceMouse/force-mouse.frag?raw'
import updateVert from '@/graph/modules/Shared/quad.vert?raw'
import { ensureVec2 } from '@/graph/modules/Shared/uniform-utils'

export class ForceMouse {
  private runCommand: Model | undefined
  private vertexCoordBuffer: Buffer | undefined
  private uniformStore: UniformStore<{
    forceMouseUniforms: {
      repulsion: number;
      mousePos: [number, number];
    };
  }> | undefined

  public constructor (private readonly device: Device) {}

  public initPrograms (): void {
    const { device } = this
    this.vertexCoordBuffer ||= device.createBuffer({
      data: new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    })

    this.uniformStore ||= new UniformStore(device, {
      forceMouseUniforms: {
        uniformTypes: {
          repulsion: 'f32',
          mousePos: 'vec2<f32>',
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
        forceMouseUniforms: this.uniformStore.getManagedUniformBuffer('forceMouseUniforms'),
        // All texture bindings will be set dynamically in run() method
      },
      parameters: BASE_PIPELINE_PARAMETERS,
    })
  }

  public run (positionsTexture: Texture | undefined, velocityFbo: Framebuffer | undefined, mousePosition: number[], repulsion: number): void {
    if (!this.runCommand || !this.uniformStore) return
    if (!positionsTexture || positionsTexture.destroyed || !velocityFbo || velocityFbo.destroyed) return

    this.uniformStore.setUniforms({
      forceMouseUniforms: {
        repulsion,
        mousePos: ensureVec2(mousePosition, [0, 0]),
      },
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
    // ForceMouse has no framebuffers

    // 3. Destroy Textures
    // ForceMouse has no textures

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

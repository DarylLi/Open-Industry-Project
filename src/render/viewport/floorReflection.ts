import { ColorManagement, DataTexture, HalfFloatType, LinearFilter, Matrix4, RenderTarget, RepeatWrapping, Vector2, Vector3 } from 'three'
import type { Camera, ColorSpace, Material, Mesh, Object3D, Scene, Texture } from 'three'
import { NodeMaterial, QuadMesh } from 'three/webgpu'
import type { Node, Renderer } from 'three/webgpu'
import { abs, float, getViewPosition, normalize, pow, select, smoothstep, texture, uniform, uv, vec2, vec4 } from 'three/tsl'
import { ssr } from 'three/addons/tsl/display/SSRNode.js'
import { FLOOR_FRESNEL_CAP, FLOOR_GLOSS, FLOOR_MACRO, FLOOR_REFLECT_GAIN, FLOOR_UNDER_WALLS, buildingFloors } from '../parts/building'

/** the building floor's height (building.ts lays the slab at y = 0) */
const FLOOR_Y = 0
/** How far off the floor plane a pixel may sit and still count as floor: a base, plus a share of its distance
 *  from the camera, since a position rebuilt from depth loses precision with distance. */
const FLOOR_TOLERANCE = 0.03
const FLOOR_TOLERANCE_PER_METRE = 0.001
/** reflectance of a dielectric seen straight on */
const F0 = 0.04
/**
 * How far inside the hall's footprint a thing must stand to be reflected. The walls, and the columns and
 * bracing on them, are nearer the edge than this and are left out. Only the lowest metres of a thing are
 * mirrored (`maxDistance`), so a wall's reflection ended in a line on the floor. That line moved with the
 * camera's height and read as a shadow.
 */
const WALL_DEPTH = 1.2

/** Whether an object is drawn in this scene: it and everything above it visible, up to the scene itself.
 *  A building built for another scene (a thumbnail) is not. */
function shownIn(scene: Scene, o: Object3D): boolean {
  let at: Object3D = o
  for (;;) {
    if (!at.visible) return false
    if (!at.parent) return at === scene
    at = at.parent
  }
}

export interface FloorReflection {
  /** what the floor reflects, to add over the scene colour; zero off the floor */
  readonly node: Node<'vec3'>
  /** Take what the floor may reflect from the scene's colour as it is now. Call after the scene is drawn and
   *  before the editor overlays, so a flow arrow or a gizmo has no reflection. Leaves the render target set
   *  to its own, for the caller to put back. */
  capture(renderer: Renderer): void
  /** read the camera, once a frame before the composite */
  update(): void
  setSize(width: number, height: number): void
  dispose(): void
}

/**
 * Screen-space reflections on the building floor (WebGPU, perspective camera).
 * three's SSRNode marches a mirror ray per pixel against the scene depth and blurs the result by roughness.
 * It wants a normals target and a metalness target. The floor is one horizontal plane, so both are made
 * from the depth alone: a pixel whose rebuilt position lies on y = 0 inside the hall is floor, its normal is
 * up, and every other pixel is discarded as non-metal. No extra scene draw.
 * The floor is the building's (building.ts buildingFloors), read every frame since it may be built after this,
 * moved or resized. A scene with no building reflects nothing. With several, the first one shown reflects.
 * The reflection's strength follows the floor's cloud texture, as the lamps' reflection does
 * (floorNodeMaterial.ts), so worn patches are duller in both.
 * What is reflected is a copy of the scene's colour (`capture`) with the hall's walls blacked out, so only what
 * stands on the floor is mirrored. The rays are marched against the scene's own depth. The walls are mirrored
 * from a cube map of the building instead (floorProbe.ts), which holds all of a wall and not its lowest metres.
 */
export function createFloorReflection(sceneRT: RenderTarget, camera: Camera, scene: Scene): FloorReflection {
  const source = new RenderTarget(1, 1, {
    type: HalfFloatType,
    depthBuffer: false,
    colorSpace: ColorManagement.workingColorSpace as ColorSpace,
  })
  const color = texture(source.texture)
  const depth = texture(sceneRT.depthTexture!)
  const uProjectionInverse = uniform(camera.projectionMatrixInverse)
  const uCameraWorld = uniform(camera.matrixWorld)
  const uCameraPosition = uniform(new Vector3())
  const uUpView = uniform(new Vector3(0, 1, 0))
  // the hall's floor: world to its local frame, and its half size. A zero size is no floor, so nothing reflects.
  const uFloorFromWorld = uniform(new Matrix4())
  const uFloorHalf = uniform(new Vector2(0, 0))

  const viewPosition = getViewPosition(uv(), depth.sample(uv()).r, uProjectionInverse)
  const worldPosition = uCameraWorld.mul(vec4(viewPosition, 1)).xyz
  const toCamera = uCameraPosition.sub(worldPosition)
  const tolerance = float(FLOOR_TOLERANCE).add(toCamera.length().mul(FLOOR_TOLERANCE_PER_METRE))
  const local = uFloorFromWorld.mul(vec4(worldPosition, 1)).xyz
  const onFloor = select(
    abs(worldPosition.y.sub(FLOOR_Y)).lessThan(tolerance).and(abs(local.x).lessThan(uFloorHalf.x)).and(abs(local.z).lessThan(uFloorHalf.y)),
    float(1),
    float(0),
  )

  // the copy: the scene's colour where the pixel stands inside the walls, black elsewhere (walls, sky)
  const inner = uFloorHalf.sub(FLOOR_UNDER_WALLS + WALL_DEPTH)
  const insideWalls = select(abs(local.x).lessThan(inner.x).and(abs(local.z).lessThan(inner.y)), float(1), float(0))
  const copyMaterial = new NodeMaterial()
  copyMaterial.fragmentNode = vec4(texture(sceneRT.texture).sample(uv()).xyz.mul(insideWalls), 1)
  copyMaterial.depthTest = false
  copyMaterial.depthWrite = false
  const copy = new QuadMesh(copyMaterial)

  // SSRNode reads the surface normal as `.rgb` and the normal at a hit as `.sample(uv).rgb`, and skips a hit
  // whose normal faces along the ray. A ray off the floor always climbs, so "down" at the hit accepts all.
  const normal = uUpView as unknown as Node<'vec3'> & { sample: () => Node<'vec3'> }
  const down = uUpView.negate()
  normal.sample = () => down

  const pass = ssr(color, depth, normal, {
    metalnessNode: onFloor,
    roughnessNode: float(0.35),
    camera,
    // A hit is refined between two steps of the march. Without it the reflected wall ended in stair-steps
    // along the wall's foot. It measured no cost on the 800-part reference line, where a step per pixel
    // (quality 1) removed the steps too and cost 2 ms more.
    binaryRefine: true,
  })
  // SSRNode blurs its result into a mip chain of five levels and renders every level each frame. Its constructor
  // fixed the level it reads at roughness² × 4 = 0.49, between levels 0 and 1, so the chain is cut to those two
  // (docs/three-coupling.md). That saves three blur renders a frame, about 0.3 ms of CPU, and changes no pixel.
  ;(pass as unknown as { _blurRenderTarget: RenderTarget })._blurRenderTarget.texture.mipmaps.length = 2
  // half resolution, and a step every other pixel: the march costs one depth read per step
  pass.resolutionScale = 0.5
  pass.quality.value = 0.5
  // how high above the floor a thing is still reflected, fading to nothing at this height
  pass.maxDistance.value = 4
  pass.thickness.value = 0.15

  // The floor's cloud, sampled as the floor material samples it (building.ts floorGeometry lays the uv a quarter
  // turned from the local axes). Mid grey until the floor's texture is found, which reads as an even gloss.
  const grey = new DataTexture(new Uint8Array(16).fill(128), 2, 2)
  grey.magFilter = LinearFilter
  grey.minFilter = LinearFilter
  grey.wrapS = RepeatWrapping
  grey.wrapT = RepeatWrapping
  grey.needsUpdate = true
  const m = FLOOR_MACRO
  const p = vec2(local.z.add(uFloorHalf.y).sub(FLOOR_UNDER_WALLS).negate(), local.x.add(uFloorHalf.x).sub(FLOOR_UNDER_WALLS))
  const turned = vec2(p.x.mul(Math.cos(m.turn)).sub(p.y.mul(Math.sin(m.turn))), p.x.mul(Math.sin(m.turn)).add(p.y.mul(Math.cos(m.turn))))
  const cloudA = texture(grey, p.div(m.periodA))
  const cloudB = texture(grey, turned.div(m.periodB))
  const cloud = cloudA.x.mul(cloudB.x).mul(4)
  const gloss = float(FLOOR_GLOSS.min).add(smoothstep(FLOOR_GLOSS.cloudLow, FLOOR_GLOSS.cloudHigh, cloud).mul(FLOOR_GLOSS.range))

  // Schlick's fresnel on the angle to the floor: faint looking down, strong at a grazing view
  const cosTheta = normalize(toCamera).y.clamp(0, 1)
  const fresnel = float(F0).add(float(1 - F0).mul(pow(float(1).sub(cosTheta), 5))).min(FLOOR_FRESNEL_CAP)
  // the blurred levels spread past the floor's edge, so mask again here
  const node = pass.getTextureNode().xyz.mul(fresnel).mul(onFloor).mul(gloss).mul(FLOOR_REFLECT_GAIN)

  const viewInverse = new Matrix4()
  let macro: Texture | null = null
  const findFloor = (): void => {
    let floor: Mesh | null = null
    for (const mesh of buildingFloors()) {
      if (mesh.geometry.boundingBox && shownIn(scene, mesh)) {
        floor = mesh
        break
      }
    }
    if (!floor) {
      uFloorHalf.value.set(0, 0)
      return
    }
    const box = floor.geometry.boundingBox!
    uFloorFromWorld.value.copy(floor.matrixWorld).invert()
    uFloorHalf.value.set(box.max.x, box.max.z)
    const found = (floor.material as Material).userData?.floorMacro as Texture | undefined
    if (found && found !== macro) {
      macro = found
      cloudA.value = found
      cloudB.value = found
    }
  }
  return {
    node,
    capture(renderer) {
      findFloor()
      renderer.setRenderTarget(source)
      copy.render(renderer)
    },
    setSize(width, height) {
      source.setSize(width, height)
    },
    update() {
      uCameraPosition.value.setFromMatrixPosition(camera.matrixWorld)
      viewInverse.copy(camera.matrixWorld).invert()
      uUpView.value.set(0, 1, 0).transformDirection(viewInverse)
    },
    dispose() {
      pass.dispose()
      grey.dispose()
      copyMaterial.dispose()
      source.dispose()
    },
  }
}

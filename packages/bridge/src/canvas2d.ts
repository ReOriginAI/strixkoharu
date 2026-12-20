import type { Canvas, CanvasColor, CanvasStroke, WorkspaceColor } from './canvas'
import type { Point, TransformFrame } from './protocol'

type Matrix = [number, number, number, number, number, number]
type Frame = TransformFrame['frame']
type PathElement =
  | { MoveTo: [number, number] }
  | { LineTo: [number, number] }
  | { QuadTo: [number, number, number, number] }
  | { CurveTo: Matrix }
  | 'Close'
interface Shape {
  transform: Matrix
  color: CanvasColor
}
type Command =
  | { GlyphRun: Shape & { font: number[] } }
  | { FillPath: Shape & { elements: PathElement[]; fill: 'EvenOdd' | 'NonZero' } }

interface Layer {
  id: number[]
  placement: Matrix
  presentation: { visible: boolean; opacity: number }
  element_frame?: Frame
  content: { Raster: { source: number[] } } | { Vector: { commands: Command[] } }
}

interface Manifest {
  resources: { id: number[] }[]
  frame: {
    page: number[]
    revision: number
    width: number
    height: number
    origin: [number, number]
    layers: Layer[]
  }
}

interface Packet {
  readonly mediaType?: string
  rasterBytes(): Uint8Array<ArrayBuffer>
  glyphPath(run: Shape): string
  free(): void
}

export interface Canvas2DModule {
  decodeCanvasManifest(bytes: Uint8Array): Manifest
  CanvasResource: new (id: string, bytes: Uint8Array) => Packet
}

type Resource = { bitmap: ImageBitmap } | { font: Packet }
interface Page {
  bytes: Uint8Array
  frame: Manifest['frame']
  id: string
  resources: Set<string>
}

const hex = (bytes: number[]) => bytes.map((b) => b.toString(16).padStart(2, '0')).join('')
const key = (uuid: string) => uuid.replaceAll('-', '').toLowerCase()
const rgba = ([r, g, b, a]: CanvasColor) => `rgba(${r},${g},${b},${a / 255})`

function fillPath(elements: PathElement[]) {
  const path = new Path2D()
  for (const el of elements) {
    if (el === 'Close') path.closePath()
    else if ('MoveTo' in el) path.moveTo(...el.MoveTo)
    else if ('LineTo' in el) path.lineTo(...el.LineTo)
    else if ('QuadTo' in el) path.quadraticCurveTo(...el.QuadTo)
    else path.bezierCurveTo(...el.CurveTo)
  }
  return path
}

function transform(ctx: CanvasRenderingContext2D, from: Frame, to: Frame) {
  ctx.translate(to.x + to.width / 2, to.y + to.height / 2)
  ctx.rotate((to.angle_degrees * Math.PI) / 180)
  ctx.scale(to.width / from.width, to.height / from.height)
  ctx.rotate((-from.angle_degrees * Math.PI) / 180)
  ctx.translate(-from.x - from.width / 2, -from.y - from.height / 2)
}

function brush(ctx: CanvasRenderingContext2D, edit: CanvasStroke & { points: Point[] }) {
  const { point, diameter, points } = edit
  const color =
    edit.kind === 'inpaint' ? 'rgba(168,85,247,0.455)' : rgba(edit.color ?? [0, 0, 0, 255])
  ctx.fillStyle = ctx.strokeStyle = edit.kind === 'erase' ? 'black' : color
  ctx.beginPath()
  if (!points.some((p) => p.x !== point.x || p.y !== point.y)) {
    ctx.arc(point.x, point.y, diameter / 2, 0, 2 * Math.PI)
    ctx.fill()
    return
  }
  ctx.lineCap = ctx.lineJoin = 'round'
  ctx.lineWidth = diameter
  ctx.moveTo(point.x, point.y)
  for (const p of points) ctx.lineTo(p.x, p.y)
  ctx.stroke()
}

export function createCanvas2D(element: HTMLCanvasElement, module: Canvas2DModule): Canvas {
  const context = element.getContext('2d')
  if (!context) throw new Error('Browser Canvas 2D is unavailable.')
  const ctx = context
  const scratch = document.createElement('canvas')
  const resources = new Map<string, Resource>()
  const pages = new Map<string, Page>()
  const paths = new WeakMap<Command, Path2D>()
  const opacity = new Map<string, number>()
  let transforms = new Map<string, Frame>()
  let stroke: (CanvasStroke & { points: Point[] }) | null = null
  let active: Page | null = null
  let staged: Page | null = null
  let token = 0
  let animation = 0
  let zoom = 1
  let translation: [number, number] = [0, 0]
  let background: WorkspaceColor = [183, 180, 174]
  let disposed = false

  function prune() {
    const keep = new Set(
      [...pages.values(), active, staged].flatMap((p) => (p ? [...p.resources] : [])),
    )
    for (const [id, resource] of resources) {
      if (keep.has(id)) continue
      if ('bitmap' in resource) resource.bitmap.close()
      else resource.font.free()
      resources.delete(id)
    }
  }

  function compile(page: Page) {
    for (const layer of page.frame.layers) {
      if (!('Vector' in layer.content)) continue
      for (const command of layer.content.Vector.commands) {
        if (paths.has(command)) continue
        if ('FillPath' in command) paths.set(command, fillPath(command.FillPath.elements))
        else {
          const font = resources.get(hex(command.GlyphRun.font))
          if (!font || !('font' in font)) throw new Error('Missing prepared font.')
          paths.set(command, new Path2D(font.font.glyphPath(command.GlyphRun)))
        }
      }
    }
  }

  function drawLayer(target: CanvasRenderingContext2D, layer: Layer, id: string) {
    target.save()
    const preview = transforms.get(id)
    if (preview && layer.element_frame) transform(target, layer.element_frame, preview)
    target.transform(...layer.placement)
    if ('Raster' in layer.content) {
      const source = resources.get(hex(layer.content.Raster.source))
      if (source && 'bitmap' in source) target.drawImage(source.bitmap, 0, 0)
    } else {
      for (const command of layer.content.Vector.commands) {
        const shape = 'GlyphRun' in command ? command.GlyphRun : command.FillPath
        target.save()
        target.transform(...shape.transform)
        target.fillStyle = rgba(shape.color)
        target.fill(
          paths.get(command)!,
          'FillPath' in command && command.FillPath.fill === 'EvenOdd' ? 'evenodd' : 'nonzero',
        )
        target.restore()
      }
    }
    target.restore()
  }

  function draw() {
    cancelAnimationFrame(animation)
    animation = 0
    ctx.fillStyle = `rgb(${background.join(',')})`
    ctx.fillRect(0, 0, element.width, element.height)
    if (!active) return
    const frame = active.frame
    ctx.save()
    ctx.setTransform(zoom, 0, 0, zoom, ...translation)
    ctx.beginPath()
    ctx.rect(0, 0, frame.width, frame.height)
    ctx.clip()
    for (const layer of frame.layers) {
      const id = hex(layer.id)
      const alpha = opacity.get(id) ?? layer.presentation.opacity
      if (!layer.presentation.visible || alpha <= 0) continue
      const erase = stroke?.kind === 'erase' && stroke.layer && key(stroke.layer) === id
      ctx.globalAlpha = alpha
      if (erase || (alpha < 1 && 'Vector' in layer.content)) {
        // Isolate the target so erase and group opacity preserve the layers underneath.
        if (scratch.width !== element.width) scratch.width = element.width
        if (scratch.height !== element.height) scratch.height = element.height
        const group = scratch.getContext('2d')!
        group.clearRect(0, 0, scratch.width, scratch.height)
        group.save()
        group.setTransform(ctx.getTransform())
        drawLayer(group, layer, id)
        if (erase && stroke) {
          group.globalCompositeOperation = 'destination-out'
          brush(group, stroke)
        }
        group.restore()
        ctx.save()
        ctx.resetTransform()
        ctx.drawImage(scratch, 0, 0)
        ctx.restore()
      } else drawLayer(ctx, layer, id)
    }
    ctx.globalAlpha = 1
    if (stroke && stroke.kind !== 'erase') brush(ctx, stroke)
    ctx.restore()
  }

  function redraw() {
    if (!animation && !disposed) animation = requestAnimationFrame(draw)
  }

  function activate(page: Page) {
    if (active?.id === page.id && active.frame.revision > page.frame.revision) return false
    if (active?.id !== page.id || active.frame.revision !== page.frame.revision) {
      transforms.clear()
      stroke = null
    }
    opacity.clear()
    active = page
    redraw()
    return true
  }

  function storePage(id: number, activateNow: boolean, expectedPage?: string) {
    const page = staged
    if (!page || id !== token || (expectedPage && key(expectedPage) !== page.id)) return false
    if ([...page.resources].some((r) => !resources.has(r))) return false
    if ((pages.get(page.id)?.frame.revision ?? -1) > page.frame.revision) return false
    compile(page)
    pages.delete(page.id)
    pages.set(page.id, page)
    // Keep the visible page and a small window of prefetched pages' decoded bitmaps.
    if (pages.size > 4) pages.delete(pages.keys().next().value!)
    staged = null
    const result = !activateNow || activate(page)
    prune()
    return result
  }

  function setTransforms(elements: TransformFrame[]) {
    transforms = new Map(elements.map(({ element, frame }) => [key(element), frame]))
    redraw()
  }

  function clear() {
    active = staged = null
    token++
    pages.clear()
    prune()
    transforms.clear()
    opacity.clear()
    stroke = null
    redraw()
  }

  element.dataset.renderer = 'canvas2d'
  return {
    resize(width, height, dpr, color) {
      const w = Math.round(width * dpr),
        h = Math.round(height * dpr)
      if (element.width !== w) element.width = w
      if (element.height !== h) element.height = h
      background = color
      redraw()
    },
    setView(z, offset) {
      zoom = z
      translation = offset
      redraw()
    },
    stageManifest(bytes) {
      const manifest = module.decodeCanvasManifest(bytes)
      const ids = manifest.resources.map((r) => hex(r.id))
      if (manifest.frame.origin.some((v) => v !== 0))
        throw new Error('Expected a complete canvas frame.')
      staged = {
        bytes,
        frame: manifest.frame,
        id: hex(manifest.frame.page),
        resources: new Set(ids),
      }
      prune()
      return { token: ++token, missing: ids.filter((id) => !resources.has(id)) }
    },
    async installResource(id, bytes) {
      if (resources.has(id) || !staged?.resources.has(id)) return
      const packet = new module.CanvasResource(id, bytes)
      if (!packet.mediaType) {
        resources.set(id, { font: packet })
        return
      }
      try {
        const bitmap = await createImageBitmap(
          new Blob([packet.rasterBytes()], { type: packet.mediaType }),
        )
        if (disposed || !staged?.resources.has(id) || resources.has(id)) bitmap.close()
        else resources.set(id, { bitmap })
      } finally {
        packet.free()
      }
    },
    hasActiveManifest: (bytes) =>
      !!active &&
      bytes.length === active.bytes.length &&
      bytes.every((b, i) => b === active!.bytes[i]),
    activateFrame: (id) => storePage(id, true),
    cacheFrame: (id, page) => storePage(id, false, page),
    activatePage(id, revision) {
      const page = pages.get(key(id))
      return !!page && page.frame.revision === revision && activate(page)
    },
    clear,
    previewOpacity(id, value) {
      if (value === null) opacity.delete(key(id))
      else opacity.set(key(id), value)
      redraw()
    },
    beginTransform: setTransforms,
    updateTransform: setTransforms,
    // The committed revision replaces the local preview when its manifest arrives.
    finishTransform() {},
    cancelTransform() {
      transforms.clear()
      redraw()
    },
    beginStroke(edit) {
      stroke = { ...edit, points: [] }
      redraw()
    },
    extendStroke(points) {
      stroke?.points.push(...points)
      redraw()
    },
    finishStroke() {},
    cancelStroke() {
      stroke = null
      redraw()
    },
    async sampleColor({ x, y }) {
      if (x < 0 || y < 0 || x >= element.width || y >= element.height)
        throw new Error('Sample point outside canvas.')
      draw()
      const [r, g, b, a] = ctx.getImageData(Math.floor(x), Math.floor(y), 1, 1).data
      return [r, g, b, a]
    },
    dispose() {
      disposed = true
      cancelAnimationFrame(animation)
      clear()
      scratch.width = scratch.height = 0
    },
  }
}

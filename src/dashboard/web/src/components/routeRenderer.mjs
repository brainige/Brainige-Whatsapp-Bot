import { pointOnCurve, resolveRouteCurve } from '../data/demoLogic.mjs'

function buildNodeIndex(nodes) {
  const index = new Map()
  for (const node of nodes) index.set(node.id, node)
  return index
}

export function drawRouteScene(ctx, options) {
  const { width, height, nodes, routes, activeNodeId, pointer, time, mode, palette } = options
  ctx.clearRect(0, 0, width, height)
  if (!width || !height || nodes.length === 0) return

  // The scene owner caches this index across frames and updates the cached nodes'
  // coordinates in place, so an index must never be rebuilt per draw. Only a
  // caller that cannot supply one (direct/unit use) pays the rebuild.
  const byId = options.byId instanceof Map ? options.byId : buildNodeIndex(nodes)
  const strength = mode === 'static' ? 0.58 : 0.94
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'

  for (const route of routes) {
    const from = byId.get(route.from)
    const to = byId.get(route.to)
    if (!from || !to) continue
    const curve = resolveRouteCurve(from, to, pointer, route.bend)
    const active = activeNodeId === route.from || activeNodeId === route.to

    ctx.beginPath()
    ctx.moveTo(from.x, from.y)
    ctx.quadraticCurveTo(curve.cx, curve.cy, to.x, to.y)
    ctx.strokeStyle = active ? palette.accent : palette.ruleStrong
    ctx.globalAlpha = strength * (active ? 0.82 : 0.34)
    ctx.lineWidth = active ? 1.5 : 1
    ctx.stroke()

    const pulseCount = active ? 2 : 1
    for (let i = 0; i < pulseCount; i += 1) {
      const progress = (time * 0.075 + i * 0.48 + route.id.length * 0.037) % 1
      const point = pointOnCurve(from, curve, to, progress)
      ctx.beginPath()
      ctx.arc(point.x, point.y, active ? 2.2 : 1.5, 0, Math.PI * 2)
      ctx.fillStyle = palette.accent
      ctx.globalAlpha = strength * (active ? 0.9 : 0.46)
      ctx.fill()
    }
  }

  for (const node of nodes) {
    const active = node.id === activeNodeId
    ctx.beginPath()
    ctx.arc(node.x, node.y, active ? 10 : 7, 0, Math.PI * 2)
    ctx.fillStyle = active ? palette.accentSoft : palette.surface
    ctx.globalAlpha = strength * 0.92
    ctx.fill()
    ctx.strokeStyle = active ? palette.accent : palette.ruleStrong
    ctx.globalAlpha = strength * (active ? 0.95 : 0.55)
    ctx.lineWidth = 1
    ctx.stroke()
  }

  const pointerAlpha = Number.isFinite(pointer.influence)
    ? pointer.influence
    : pointer.active ? 1 : 0
  if (pointerAlpha > 0.001 && mode === 'live') {
    const px = Number.isFinite(pointer.renderX) ? pointer.renderX : pointer.x
    const py = Number.isFinite(pointer.renderY) ? pointer.renderY : pointer.y
    ctx.beginPath()
    ctx.arc(px, py, 11, 0, Math.PI * 2)
    ctx.strokeStyle = palette.accent
    ctx.globalAlpha = strength * 0.72 * pointerAlpha
    ctx.lineWidth = 1.2
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(px, py, 2, 0, Math.PI * 2)
    ctx.fillStyle = palette.accent
    ctx.globalAlpha = strength * 0.9 * pointerAlpha
    ctx.fill()
  }

  ctx.globalAlpha = 1
}

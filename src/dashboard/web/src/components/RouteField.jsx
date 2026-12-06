import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ROUTE_DEFINITIONS } from '../data/demoData.mjs'
import { advancePointerFrame, getCanvasLayout, getMotionPlan, getRouteNodes } from '../data/demoLogic.mjs'
import { drawRouteScene } from './routeRenderer.mjs'
import Icon from './Icons.jsx'

function readPalette() {
  const styles = getComputedStyle(document.documentElement)
  return {
    accent: styles.getPropertyValue('--color-accent').trim(),
    accentSoft: styles.getPropertyValue('--color-accent-soft').trim(),
    surface: styles.getPropertyValue('--color-paper-2').trim(),
    ruleStrong: styles.getPropertyValue('--color-rule-2').trim(),
  }
}

export default function RouteField({ live, paused }) {
  const hostRef = useRef(null)
  const canvasRef = useRef(null)
  const apiRef = useRef(null)
  const activeNodeRef = useRef('bot')
  const optionsRef = useRef({ live, paused, heroVisible: false })
  const [layout, setLayout] = useState({ width: 0, height: 0, nodes: [] })
  const [activeNode, setActiveNode] = useState('bot')
  const [heroVisible, setHeroVisible] = useState(false)
  const [region, setRegion] = useState(null)

  useEffect(() => {
    optionsRef.current = { live, paused, heroVisible }
    apiRef.current?.sync()
  }, [live, paused, heroVisible])

  useEffect(() => {
    const nextRegion = live
      ? document.querySelector('[data-route-hero] .route-map-region')
      : hostRef.current
    setRegion(nextRegion)
    setHeroVisible(false)
    if (!nextRegion) return undefined

    const observer = new IntersectionObserver(([entry]) => {
      setHeroVisible(entry.isIntersecting)
    }, { threshold: 0.01 })
    observer.observe(nextRegion)
    return () => observer.disconnect()
  }, [live])

  useEffect(() => {
    const host = hostRef.current
    const canvas = canvasRef.current
    if (!host || !canvas) return undefined
    const ctx = canvas.getContext('2d')
    if (!ctx) return undefined

    const reducedQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
    const fineQuery = window.matchMedia('(hover: hover) and (pointer: fine)')
    const pointer = {
      x: 0,
      y: 0,
      renderX: 0,
      renderY: 0,
      active: false,
      influence: 0,
      hasPosition: false,
    }
    const springX = { x: 0, v: 0 }
    const springY = { x: 0, v: 0 }
    let palette = readPalette()
    let localNodes = []
    let layoutKey = ''
    const sceneLayout = { width: 0, height: 0, nodes: [] }
    // Scene nodes and their id index are cached across frames. Only coordinates
    // are rewritten, and only when the region's viewport offset actually moves,
    // so the hot loop allocates nothing and rebuilds no map per draw.
    let sceneNodes = []
    let sceneBase = []
    let sceneIndex = new Map()
    let sceneOffsetLeft = null
    let sceneOffsetTop = null
    let frameId = 0
    let scrollFrameId = 0
    let last = 0
    // Host size is cached by measure() (resize-driven) so a rendered frame reads
    // geometry only for the region, and only once.
    let time = 18
    let pointerAttached = false
    let disposed = false
    let hidden = document.hidden

    const getPlan = () => getMotionPlan({
      ...optionsRef.current,
      hidden,
      reduced: reducedQuery.matches,
    })
    const buildScene = () => {
      // Copies are rebuilt only when the region's layout itself changed; hot
      // frames mutate the cached copies in place instead of allocating new ones.
      sceneNodes = localNodes.map((node) => ({ ...node }))
      sceneBase = localNodes.map((node) => ({ x: node.x, y: node.y }))
      sceneIndex = new Map(sceneNodes.map((node) => [node.id, node]))
      sceneOffsetLeft = null
      sceneOffsetTop = null
    }
    const updateScene = () => {
      if (!region || sceneNodes.length === 0) {
        sceneLayout.nodes = []
        return
      }
      // The single geometry read of a rendered frame. A moved region rewrites the
      // cached copies in place; an unmoved region leaves the coordinates as-is.
      const rect = region.getBoundingClientRect()
      if (rect.left !== sceneOffsetLeft || rect.top !== sceneOffsetTop) {
        sceneOffsetLeft = rect.left
        sceneOffsetTop = rect.top
        for (let i = 0; i < sceneNodes.length; i += 1) {
          sceneNodes[i].x = sceneBase[i].x + rect.left
          sceneNodes[i].y = sceneBase[i].y + rect.top
        }
      }
      sceneLayout.nodes = sceneNodes
    }
    const draw = (mode) => {
      updateScene()
      drawRouteScene(ctx, {
        ...sceneLayout,
        routes: ROUTE_DEFINITIONS,
        activeNodeId: activeNodeRef.current,
        byId: sceneIndex,
        pointer,
        time,
        mode,
        palette,
      })
    }
    const resetPointer = () => {
      pointer.active = false
      pointer.influence = 0
      pointer.hasPosition = false
      springX.v = 0
      springY.v = 0
    }
    const onPointerMove = (event) => {
      pointer.x = event.clientX
      pointer.y = event.clientY
      if (!pointer.hasPosition || (!pointer.active && pointer.influence === 0)) {
        springX.x = pointer.x
        springX.v = 0
        springY.x = pointer.y
        springY.v = 0
        pointer.renderX = pointer.x
        pointer.renderY = pointer.y
      }
      pointer.hasPosition = true
      pointer.active = true
    }
    const onPointerLeave = () => { pointer.active = false }

    const frame = (now) => {
      frameId = 0
      if (disposed) return
      const plan = getPlan()
      if (plan.mode !== 'live') {
        draw('static')
        return
      }
      const delta = last ? Math.min(50, now - last) : 16.7
      last = now
      time += delta / 1000
      if (plan.pointer && (pointer.active || pointer.influence > 0)) {
        const next = advancePointerFrame(pointer, springX, springY, delta)
        springX.x = next.springX.x
        springX.v = next.springX.v
        springY.x = next.springY.x
        springY.v = next.springY.v
        pointer.renderX = next.renderX
        pointer.renderY = next.renderY
        pointer.influence = next.influence
      }
      draw('live')
      frameId = requestAnimationFrame(frame)
    }

    const sync = () => {
      if (disposed) return
      const plan = getPlan()
      const shouldListen = plan.mode === 'live' && plan.pointer && fineQuery.matches
      if (shouldListen && !pointerAttached) {
        window.addEventListener('pointermove', onPointerMove, { passive: true })
        window.addEventListener('blur', onPointerLeave)
        document.documentElement.addEventListener('pointerleave', onPointerLeave)
        pointerAttached = true
      } else if (!shouldListen && pointerAttached) {
        window.removeEventListener('pointermove', onPointerMove)
        window.removeEventListener('blur', onPointerLeave)
        document.documentElement.removeEventListener('pointerleave', onPointerLeave)
        pointerAttached = false
        pointer.active = false
      }
      // Only the visible hero animates. Other routes redraw on invalidation.
      if (plan.mode !== 'live') {
        cancelAnimationFrame(frameId)
        frameId = 0
        last = 0
        resetPointer()
        draw('static')
      } else {
        // Live owns every draw: drop any queued static redraw before the rAF loop.
        if (scrollFrameId) {
          cancelAnimationFrame(scrollFrameId)
          scrollFrameId = 0
        }
        if (!frameId) {
          last = 0
          frameId = requestAnimationFrame(frame)
        }
      }
    }

    const measure = () => {
      const width = host.clientWidth
      const height = host.clientHeight
      const backing = getCanvasLayout(width, height, window.devicePixelRatio)
      if (canvas.width !== backing.width) canvas.width = backing.width
      if (canvas.height !== backing.height) canvas.height = backing.height
      ctx.setTransform(backing.dpr, 0, 0, backing.dpr, 0, 0)
      sceneLayout.width = width
      sceneLayout.height = height

      const regionWidth = region?.clientWidth || 0
      const regionHeight = region?.clientHeight || 0
      localNodes = regionWidth && regionHeight
        ? getRouteNodes(regionWidth, regionHeight, {
            viewportWidth: window.innerWidth,
          })
        : []
      const nextLayoutKey = [
        regionWidth,
        regionHeight,
        window.innerWidth,
        ...localNodes.flatMap((node) => [node.x, node.y]),
      ].join(':')
      if (nextLayoutKey !== layoutKey) {
        layoutKey = nextLayoutKey
        setLayout({ width: regionWidth, height: regionHeight, nodes: localNodes })
        buildScene()
      } else if (sceneNodes.length === 0) {
        buildScene()
      }
      palette = readPalette()
      sync()
    }
    const onVisibility = () => {
      hidden = document.hidden
      last = 0
      sync()
    }
    const onMotionChange = () => sync()
    // A native scroll never draws live. In live mode the running rAF redraws the
    // moving canvas anyway; in static/paused/reduced mode every scroll event in a
    // frame coalesces into a single static redraw so the canvas and the portaled
    // route nodes stay aligned.
    const onNativeScroll = () => {
      if (disposed || !region) return
      if (getPlan().mode === 'live') {
        // The running rAF is the only live draw; a scroll must not add one.
        cancelAnimationFrame(scrollFrameId)
        scrollFrameId = 0
        return
      }
      if (scrollFrameId) return
      scrollFrameId = requestAnimationFrame(() => {
        scrollFrameId = 0
        if (disposed) return
        draw('static')
      })
    }
    // devicePixelRatio can change with the CSS size unchanged (zoom, display move).
    // A listener is armed for the CURRENT ratio; when it fires, the old query is
    // dropped and a fresh one armed for the new ratio, so exactly one is live.
    let dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    let dprListenerAttached = false
    const armDprListener = () => {
      if (dprQuery) dprQuery.removeEventListener('change', onDprChange)
      dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
      dprQuery.addEventListener('change', onDprChange)
      dprListenerAttached = true
    }
    const onDprChange = () => {
      measure()
      armDprListener()
    }
    armDprListener()
    const resizeObserver = new ResizeObserver(measure)
    resizeObserver.observe(host)
    if (region) resizeObserver.observe(region)
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', onNativeScroll, { passive: true })
    document.addEventListener('visibilitychange', onVisibility)
    reducedQuery.addEventListener('change', onMotionChange)
    fineQuery.addEventListener('change', onMotionChange)
    apiRef.current = { sync }
    measure()

    return () => {
      disposed = true
      cancelAnimationFrame(frameId)
      cancelAnimationFrame(scrollFrameId)
      resizeObserver.disconnect()
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', onNativeScroll)
      document.removeEventListener('visibilitychange', onVisibility)
      reducedQuery.removeEventListener('change', onMotionChange)
      fineQuery.removeEventListener('change', onMotionChange)
      if (dprListenerAttached) {
        dprQuery?.removeEventListener('change', onDprChange)
        dprListenerAttached = false
      }
      if (pointerAttached) {
        window.removeEventListener('pointermove', onPointerMove)
        window.removeEventListener('blur', onPointerLeave)
        document.documentElement.removeEventListener('pointerleave', onPointerLeave)
      }
      apiRef.current = null
      canvas.width = 0
      canvas.height = 0
    }
  }, [region])

  const selectNode = (id) => {
    activeNodeRef.current = id
    setActiveNode(id)
    apiRef.current?.sync()
  }
  const onNodeKeyDown = (event, index) => {
    const keys = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End']
    if (!keys.includes(event.key)) return
    event.preventDefault()
    let next = index
    if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = layout.nodes.length - 1
    else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % layout.nodes.length
    else next = (index - 1 + layout.nodes.length) % layout.nodes.length
    const node = layout.nodes[next]
    selectNode(node.id)
    document.getElementById(`route-node-${node.id}`)?.focus()
  }

  const showNodes = live && region && layout.nodes.length > 0
  const active = layout.nodes.find((node) => node.id === activeNode)
  const activeRoutes = ROUTE_DEFINITIONS.filter((route) => route.from === activeNode || route.to === activeNode)

  return (
    <>
      <div ref={hostRef} className={`route-field ${live && heroVisible && !paused ? 'is-live' : 'is-ambient'}`} aria-hidden="true">
        <canvas ref={canvasRef} />
      </div>
      {showNodes && createPortal(
        <div className="route-node-layer">
          <div className="route-readout" aria-live="polite">
            <span>{active?.label}</span>
            <p>{activeRoutes.length} sample paths. Choose a node to inspect its sample paths.</p>
          </div>
          {layout.nodes.map((node, index) => (
            <button
              id={`route-node-${node.id}`}
              key={node.id}
              type="button"
              className={`route-node ${activeNode === node.id ? 'is-active' : ''}`}
              style={{ left: node.x, top: node.y }}
              aria-label={`${node.label}. ${node.description}. Show connected routes.`}
              aria-pressed={activeNode === node.id}
              onClick={() => selectNode(node.id)}
              onFocus={() => selectNode(node.id)}
              onPointerEnter={() => selectNode(node.id)}
              onKeyDown={(event) => onNodeKeyDown(event, index)}
            >
              <Icon name={node.icon} size={17} />
              <span>{node.shortLabel}</span>
            </button>
          ))}
          <ul className="visually-hidden" aria-label={`${active?.label ?? 'Selected node'} sample message routes`}>
            {activeRoutes.map((route) => <li key={route.id}>{route.label}</li>)}
          </ul>
        </div>,
        region,
      )}
    </>
  )
}

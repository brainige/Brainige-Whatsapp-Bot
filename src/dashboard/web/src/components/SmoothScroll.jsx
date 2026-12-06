import { useEffect, useRef } from 'react'
import Lenis from 'lenis'
import 'lenis/dist/lenis.css'

const NATIVE_SCROLL_SELECTOR = [
  '[data-native-scroll]',
  '.conversation-list',
  '.message-history',
  '.log-list',
  '.admin-groups',
  'dialog',
  '[role="dialog"]',
  'input',
  'textarea',
  'select',
  '[contenteditable="true"]',
].join(', ')

export default function SmoothScroll({ routeId, reduced }) {
  const lenisRef = useRef(null)
  const previousRouteRef = useRef(routeId)

  useEffect(() => {
    if (reduced) {
      lenisRef.current = null
      return undefined
    }

    let lenis
    let frameId = 0
    const stopSmoothing = () => {
      cancelAnimationFrame(frameId)
      frameId = 0
    }
    const onDialogWheel = (event) => {
      const dialog = document.querySelector('dialog[open]')
      if (!dialog) return
      const rect = dialog.getBoundingClientRect()
      const inside = event.clientX >= rect.left && event.clientX <= rect.right
        && event.clientY >= rect.top && event.clientY <= rect.bottom
      if (inside) return
      lenis.stop()
      stopSmoothing()
      if (event.cancelable) event.preventDefault()
    }
    // Cancel the backdrop's native default before Lenis. Its stopped state blocks
    // smoothing, while events inside the dialog keep their native scroll path.
    window.addEventListener('wheel', onDialogWheel, { capture: true, passive: false })

    const shouldPrevent = (node) => Boolean(node?.closest?.(NATIVE_SCROLL_SELECTOR))
    lenis = new Lenis({
      autoRaf: false,
      smoothWheel: true,
      syncTouch: false,
      lerp: 0.12,
      wheelMultiplier: 0.9,
      respectReducedMotion: true,
      stopInertiaOnNavigate: true,
      // closest() lets a wheel target anywhere inside a native scroller (a row, a
      // button, padded content) keep its own scrolling, not only the exact tag.
      prevent: shouldPrevent,
    })
    const frame = (time) => {
      frameId = 0
      lenis.raf(time)
      // Lenis clears "smooth" after the final scroll write. Stopping here leaves
      // no idle rAF callback on quiet pages and still preserves the final frame.
      if (lenis.isScrolling === 'smooth') frameId = requestAnimationFrame(frame)
    }
    const startSmoothing = ({ deltaY, event }) => {
      // Lenis emits virtual-scroll before it filters native regions and touch.
      // Start our driver only for a vertical wheel gesture Lenis will smooth.
      if (event?.type !== 'wheel' || !deltaY || shouldPrevent(event.target)) return
      if (!frameId && !document.querySelector('dialog[open]')) frameId = requestAnimationFrame(frame)
    }
    const syncDialogLock = () => {
      if (document.querySelector('dialog[open]')) {
        lenis.stop()
        stopSmoothing()
      } else if (lenis.isStopped) {
        lenis.start()
      }
    }
    const dialogObserver = new MutationObserver(syncDialogLock)
    dialogObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['open'], subtree: true })
    syncDialogLock()
    const stopVirtualScroll = lenis.on('virtual-scroll', startSmoothing)
    lenisRef.current = lenis

    return () => {
      stopVirtualScroll()
      dialogObserver.disconnect()
      window.removeEventListener('wheel', onDialogWheel, { capture: true })
      stopSmoothing()
      lenis.destroy()
      if (lenisRef.current === lenis) lenisRef.current = null
    }
  }, [reduced])

  useEffect(() => {
    if (previousRouteRef.current === routeId) return
    previousRouteRef.current = routeId

    if (lenisRef.current) {
      lenisRef.current.scrollTo(0, { immediate: true, force: true })
    } else {
      window.scrollTo(0, 0)
    }
  }, [routeId, reduced])

  return null
}

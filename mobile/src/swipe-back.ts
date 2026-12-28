import { useLayoutEffect, useRef, useState } from 'react'
import { Animated, Easing, Platform, type GestureResponderEvent } from 'react-native'

// Reserve just this touch for a nested control. Keep bubbling so activity
// tracking, editing, and the platform's scroll responders still see it.
const reserved = new WeakSet<GestureResponderEvent['nativeEvent']>()
export function reserveTouch(event: GestureResponderEvent) {
  reserved.add(event.nativeEvent)
}

type Start = { x: number; y: number; at: number; dragging: boolean }
const threshold = 80

export function useSwipeBack(route: string | number, depth: number, reduced: boolean, back?: () => void) {
  const start = useRef<Start | undefined>(undefined)
  const [drag] = useState(() => new Animated.Value(0))
  const enabled = !!back
  useLayoutEffect(() => {
    start.current = undefined
    drag.setValue(0)
    return () => drag.stopAnimation()
  }, [route, depth, enabled, reduced, drag])

  function cancel() {
    if (start.current?.dragging && !reduced) {
      Animated.timing(drag, {
        toValue: 0, duration: 145, easing: Easing.out(Easing.cubic),
        isInteraction: false, useNativeDriver: Platform.OS !== 'web',
      }).start()
    }
    start.current = undefined
  }

  const handlers = back && {
    onTouchStart({ nativeEvent: e }: GestureResponderEvent) {
      cancel()
      if (e.touches.length !== 1 || reserved.has(e)) return
      if (Platform.OS === 'web' &&
          ((window.visualViewport?.scale ?? 1) > 1.01 || window.getSelection()?.isCollapsed === false)) return
      const { pageX: x, pageY: y } = e.touches[0]
      start.current = { x, y, at: Date.now(), dragging: false }
    },
    // Only take a press away from a row after a clear rightward move.
    // Once scrolling or selecting text, never reinterpret it as navigation.
    onMoveShouldSetResponderCapture({ nativeEvent: e }: GestureResponderEvent) {
      const from = start.current
      if (!from) return false
      if (e.touches.length !== 1 || Date.now() - from.at > 400) {
        cancel()
        return false
      }
      const dx = e.touches[0].pageX - from.x
      const dy = Math.abs(e.touches[0].pageY - from.y)
      if (Math.max(Math.abs(dx), dy) < 12) return false
      if (dx < 2 * dy) {
        cancel()
        return false
      }
      from.dragging = true
      return true
    },
    onResponderMove({ nativeEvent: e }: GestureResponderEvent) {
      const from = start.current
      if (!from || e.touches.length !== 1) return cancel()
      const dx = e.touches[0].pageX - from.x
      if (dx < 0 || dx < 1.5 * Math.abs(e.touches[0].pageY - from.y)) return cancel()
      if (!reduced) drag.setValue(Math.min(56, dx * 0.45))
    },
    onResponderRelease({ nativeEvent: e }: GestureResponderEvent) {
      const from = start.current
      const end = e.changedTouches[0]
      if (!from?.dragging || !end || e.touches.length) return cancel()
      const dx = end.pageX - from.x
      if (dx < threshold || dx < 2 * Math.abs(end.pageY - from.y)) return cancel()
      start.current = undefined
      back()
    },
    onTouchEnd() {
      if (!start.current?.dragging) start.current = undefined
    },
    onTouchCancel: cancel,
    onResponderReject: cancel,
    onResponderTerminate: cancel,
  }
  return { drag, handlers }
}

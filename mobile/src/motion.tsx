import React, { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AccessibilityInfo, Animated, Easing, Platform, View } from 'react-native'
import { useSwipeBack } from './swipe-back'

// Share one system preference across the mounted screen, including web's
// prefers-reduced-motion. Keep the first frame still until it is known.
const Reduced = createContext(true)
export function Motion({ children }: { children: React.ReactNode }) {
  const [reduced, setReduced] = useState(true)
  useEffect(() => {
    let active = true
    const change = (value: boolean) => {
      if (active) setReduced(value)
    }
    AccessibilityInfo.isReduceMotionEnabled().then(change)
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', change)
    return () => {
      active = false
      subscription?.remove()
    }
  }, [])
  return <Reduced.Provider value={reduced}>{children}</Reduced.Provider>
}

const ease = Easing.out(Easing.cubic)
function animate(value: Animated.Value, toValue: number, duration: number, layout = false) {
  return Animated.timing(value, {
    toValue,
    duration,
    easing: ease,
    isInteraction: false,
    useNativeDriver: Platform.OS !== 'web' && !layout,
  })
}

// Animate navigation only. A draft delta or a refreshed snapshot must not
// restart the transition, remount inputs, or retain the previous page.
export function Scene({
  route,
  depth = 0,
  swipeBack,
  children,
}: {
  route: string | number
  depth?: number
  swipeBack?: () => void
  children: React.ReactNode
}) {
  const reduced = useContext(Reduced)
  const { drag, handlers } = useSwipeBack(route, depth, reduced, swipeBack)
  const previous = useRef({ route, depth })
  const [offset] = useState(() => new Animated.Value(0))
  useLayoutEffect(() => {
    const last = previous.current
    previous.current = { route, depth }
    if (reduced || last.route === route) {
      offset.setValue(0)
      return
    }
    const push = depth > last.depth
    const pop = depth < last.depth
    offset.setValue(pop ? -1 : push ? 1 : 0.25)
    const motion = animate(offset, 0, push ? 205 : pop ? 175 : 140)
    motion.start()
    return () => motion.stop()
  }, [route, depth, reduced, offset])
  return (
    <Animated.View
      {...handlers}
      style={{
        flex: 1,
        opacity: offset.interpolate({ inputRange: [-1, 0, 0.25, 1], outputRange: [0.52, 1, 0.64, 0.42] }),
        transform: [
          { translateX: Animated.add(drag, offset.interpolate({ inputRange: [-1, 0, 1], outputRange: [-18, 0, 28] })) },
        ],
      }}
    >
      {children}
    </Animated.View>
  )
}

export function useReveal(open: boolean, enter = false) {
  const reduced = useContext(Reduced)
  const [value] = useState(() => new Animated.Value(enter && !reduced ? 0 : +open))
  const previous = useRef(enter && !reduced ? false : open)
  useLayoutEffect(() => {
    const changed = previous.current !== open
    previous.current = open
    if (reduced || !changed) {
      value.setValue(+open)
      return
    }
    const animation = animate(value, +open, open ? 185 : 145)
    animation.start()
    return () => animation.stop()
  }, [open, value, reduced])
  return value
}

export function useSheetMotion(close: () => void) {
  const reduced = useContext(Reduced)
  const value = useReveal(true, true)
  const dismiss = () => {
    if (reduced) return close()
    animate(value, 0, 125).start(({ finished }) => {
      if (finished) close()
    })
  }
  return { value, dismiss }
}

// Measure at natural height. Only the enclosing clip changes size while
// folding. The rows keep their layout, and interrupted taps reverse smoothly.
export function Fold({ open, children }: { open: boolean; children: React.ReactNode }) {
  const [height, setHeight] = useState(0)
  const reduced = useContext(Reduced)
  const [present, keep] = useState(open)
  const [value] = useState(() => new Animated.Value(+open))
  useLayoutEffect(() => {
    if (open || reduced) keep(open)
    if (reduced) {
      value.setValue(+open)
      return
    }
    const motion = animate(value, +open, 175, true)
    motion.start(({ finished }) => {
      if (finished && !open) keep(false)
    })
    return () => motion.stop()
  }, [value, open, reduced])
  if (!open && !present) return null
  return (
    <Animated.View
      aria-hidden={!open}
      pointerEvents={open ? 'auto' : 'none'}
      style={{
        overflow: 'hidden',
        height: height ? Animated.multiply(value, height) : undefined,
        opacity: value,
      }}
    >
      <View style={{ flexShrink: 0 }} onLayout={(e) => setHeight(e.nativeEvent.layout.height)}>
        {children}
      </View>
    </Animated.View>
  )
}

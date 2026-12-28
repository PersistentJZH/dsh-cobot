import React from 'react'
import { Animated, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSheetMotion } from './motion'
import { reserveTouch } from './swipe-back'
import { Icon, type Glyph } from './art'
import { Tap, styles as s, useTheme } from './ui'

type Action = { label: string; press: () => void; nativeID?: string }
export function Tool({ label, press, nativeID, icon, solid }: Action & { icon: Glyph; solid?: boolean }) {
  const t = useTheme()
  return (
    <Tap {...{ label, nativeID }} onPress={press} style={[s.center, { height: 44, width: 44 }]}>
      <View
        style={[s.center, solid && { width: 33, height: 33, borderRadius: 17, backgroundColor: t.accent }]}
      >
        <Icon name={icon} color={solid ? t.onAccent : t.ink} size={22} />
      </View>
    </Tap>
  )
}

export function Row({
  label,
  press,
  nativeID,
  icon,
  sub,
  selected,
}: Action & { icon?: Glyph | React.ReactElement; sub?: string; selected?: boolean }) {
  const t = useTheme()
  return (
    <Tap
      {...{ label, nativeID, selected }}
      onPress={press}
      style={[s.row, { minHeight: 54, gap: 11, paddingVertical: 7 }]}
    >
      {typeof icon === 'string' ? <Icon name={icon} color={t.ink} /> : icon}
      <Text numberOfLines={2} style={{ fontSize: 15, fontWeight: '500', color: t.ink, flex: 1 }}>
        {label}
      </Text>
      {!!sub && (
        <Text numberOfLines={1} style={[s.sub, { color: t.sub, maxWidth: '47%' }]}>
          {sub}
        </Text>
      )}
      {selected !== false && (
        <Icon
          name={selected ? 'check' : 'next'}
          size={selected ? 20 : 15}
          color={selected ? t.ink : t.quiet}
        />
      )}
    </Tap>
  )
}

export function Section({ children }: { children: React.ReactNode }) {
  return (
    <Text style={[s.sub, { color: useTheme().sub, fontWeight: '500', marginTop: 17, marginBottom: 5 }]}>
      {children}
    </Text>
  )
}

export function Header({
  title,
  back,
  tools,
  zh,
  backId = 'back',
}: {
  title: React.ReactNode
  back?: () => void
  tools?: React.ReactNode
  zh: boolean
  backId?: string
}) {
  const t = useTheme()
  return (
    <View
      style={[
        s.row,
        {
          paddingLeft: back ? 6 : 19,
          paddingRight: 9,
          minHeight: back ? 55 : 62,
          borderBottomWidth: back ? StyleSheet.hairlineWidth : 0,
          borderColor: t.line,
        },
      ]}
    >
      {back && <Tool label={zh ? '返回' : 'Back'} nativeID={backId} icon="back" press={back} />}
      <View style={{ flex: 1 }}>
        {typeof title === 'string' ? (
          <Text
            numberOfLines={1}
            accessibilityRole="header"
            style={{ fontSize: back ? 17 : 23, fontWeight: back ? '600' : '700', color: t.ink }}
          >
            {title}
          </Text>
        ) : (
          title
        )}
      </View>
      {tools}
    </View>
  )
}

export function Tabs({
  labels,
  value,
  change,
  tools,
}: {
  labels: string[]
  value: number
  change: (i: number) => void
  tools?: React.ReactNode
}) {
  const t = useTheme()
  return (
    <View
      accessibilityRole="tablist"
      style={[
        s.row,
        {
          marginHorizontal: 18,
          gap: tools ? 7 : 4,
          justifyContent: 'space-between',
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderColor: t.line,
        },
      ]}
    >
      {labels.map((label, i) => (
        <Tap
          key={label}
          label={label}
          selected={i === value}
          onPress={() => change(i)}
          style={[s.center, { minHeight: 51, minWidth: 38, flexShrink: 1 }]}
        >
          <Text
            numberOfLines={1}
            adjustsFontSizeToFit
            style={{
              fontSize: 14.5,
              fontWeight: i === value ? '600' : '500',
              color: i === value ? t.ink : t.sub,
            }}
          >
            {label}
          </Text>
          {i === value && (
            <View
              style={{
                position: 'absolute',
                bottom: 0,
                width: 22,
                borderRadius: 3,
                height: 2.5,
                backgroundColor: t.ink,
              }}
            />
          )}
        </Tap>
      ))}
      {tools}
    </View>
  )
}

export function LiveSheet({
  title,
  close,
  zh,
  top,
  bottom,
  children,
}: {
  title: string
  close: () => void
  zh: boolean
  top: number
  bottom: number
  children: React.ReactNode
}) {
  const t = useTheme()
  const { value, dismiss } = useSheetMotion(close)
  return (
    <View
      style={[StyleSheet.absoluteFill, { justifyContent: 'flex-end', paddingTop: top }]}
      accessibilityViewIsModal
      onTouchStart={reserveTouch}
      onAccessibilityEscape={dismiss}
    >
      <Animated.View
        style={[StyleSheet.absoluteFill, { opacity: value, backgroundColor: 'rgba(0,0,0,.36)' }]}
      >
        <Pressable accessible={false} style={StyleSheet.absoluteFill} onPress={dismiss} />
      </Animated.View>
      <Animated.View
        style={{
          maxHeight: '93%',
          opacity: value,
          transform: [{ translateY: value.interpolate({ inputRange: [0, 1], outputRange: [52, 0] }) }],
          paddingTop: 8,
          overflow: 'hidden',
          backgroundColor: t.paper,
          borderTopLeftRadius: 24,
          borderTopRightRadius: 24,
        }}
      >
        <View style={[s.row, { paddingLeft: 20, paddingRight: 9, minHeight: 52 }]}>
          <Text accessibilityRole="header" style={[s.title, { color: t.ink, flex: 1 }]}>
            {title}
          </Text>
          <Tool nativeID="closeSheet" icon="x" label={zh ? '关闭' : 'Close'} press={dismiss} />
        </View>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          style={{ flexGrow: 0, flexShrink: 1 }}
          contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: Math.max(18, bottom) }}
        >
          {children}
        </ScrollView>
      </Animated.View>
    </View>
  )
}

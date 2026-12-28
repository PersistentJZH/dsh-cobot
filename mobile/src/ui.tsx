import React, { createContext, useContext } from 'react'
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native'
import { Icon, type Glyph } from './art'

const day = {
  dark: false,
  paper: '#FFFFFF',
  panel: '#FFFFFF',
  ink: '#121212',
  sub: '#676767',
  quiet: '#757575',
  line: '#ebebeb',
  dim: '#f5f5f5',
  accent: '#121212',
  onAccent: '#FFFFFF',
  soft: '#eee',
  orange: '#A44B0D',
  amber: '#FFF2DF',
  positive: '#087E65',
  unread: '#E3433A',
  mint: '#DFF6F0',
  tint: '#f5f5f5',
  tab: '#FFFFFF',
  inputBar: '#252526',
  outputBar: '#ADADB0',
}
const night = {
  dark: true,
  paper: '#111111',
  panel: '#1D1D1D',
  ink: '#f7f7f7',
  sub: '#acacac',
  quiet: '#9a9a9a',
  line: '#2c2c2c',
  dim: '#202020',
  accent: '#F4F4F4',
  onAccent: '#141414',
  soft: '#303030',
  orange: '#FFBC78',
  amber: '#44311F',
  positive: '#6AD9BE',
  unread: '#FF6961',
  mint: '#193D37',
  tint: '#292929',
  tab: '#111111',
  inputBar: '#ECECEE',
  outputBar: '#78787C',
}
export type Palette = typeof day
export const palette = (dark: boolean) => (dark ? night : day)
export const Appearance = createContext<{
  override?: boolean
  set: (override?: boolean) => void
}>({ set: () => {} })

export const Theme = createContext(day)
export const useTheme = () => useContext(Theme)

type Action = () => void
export function Tap({
  nativeID,
  children,
  onPress,
  label,
  style,
  selected,
  expanded,
  disabled,
}: {
  nativeID?: string
  children: React.ReactNode
  onPress: Action
  label: string
  style?: StyleProp<ViewStyle>
  selected?: boolean
  expanded?: boolean
  disabled?: boolean
}) {
  return (
    <Pressable
      nativeID={nativeID}
      accessibilityRole={selected === undefined ? 'button' : 'tab'}
      aria-selected={selected}
      accessibilityLabel={label}
      disabled={disabled}
      accessibilityState={{ selected, disabled, expanded }}
      onPress={onPress}
      style={({ pressed }) => [style, { opacity: pressed ? 0.68 : disabled ? 0.55 : 1 }]}
    >
      {children}
    </Pressable>
  )
}

export const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  center: { alignItems: 'center', justifyContent: 'center' },
  number: { fontVariant: ['tabular-nums'], fontWeight: '600' },
  title: { fontSize: 20, lineHeight: 28, fontWeight: '700', letterSpacing: -0.45 },
  label: { fontSize: 16, lineHeight: 22, fontWeight: '600' },
  sub: { fontSize: 13, lineHeight: 19 },
  action: {
    minHeight: 49,
    borderRadius: 15,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  box: { borderRadius: 18, boxShadow: '0 2px 6px rgba(0,0,0,0.025)' },
})

export function Box({ children, style }: { children: React.ReactNode; style?: StyleProp<ViewStyle> }) {
  const t = useTheme()
  return (
    <View
      style={[
        styles.box,
        { backgroundColor: t.panel, borderWidth: StyleSheet.hairlineWidth, borderColor: t.line },
        style,
      ]}
    >
      {children}
    </View>
  )
}

export function Rule() {
  return <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: useTheme().line }} />
}

export function Segment<T extends string>({
  labels,
  value,
  change,
}: {
  labels: readonly T[]
  value: T
  change: (next: T) => void
}) {
  const t = useTheme()
  return (
    <View style={[styles.row, { backgroundColor: t.dark ? t.dim : '#EDEDEE', borderRadius: 13, padding: 3 }]}>
      {labels.map((label) => (
        <Tap
          key={label}
          label={label}
          onPress={() => change(label)}
          selected={value === label}
          style={[
            styles.center,
            { flex: 1, minHeight: 36, borderRadius: 10 },
            value === label && { backgroundColor: t.panel, boxShadow: '0 1px 4px rgba(0,0,0,.09)' },
          ]}
        >
          <Text
            style={{
              color: value === label ? t.ink : t.sub,
              fontSize: 14,
              fontWeight: value === label ? '600' : '400',
            }}
          >
            {label}
          </Text>
        </Tap>
      ))}
    </View>
  )
}

export function Primary({ label, onPress, icon }: { label: string; onPress: Action; icon?: Glyph }) {
  const t = useTheme()
  return (
    <Tap label={label} onPress={onPress} style={[styles.action, { backgroundColor: t.accent }]}>
      {icon && <Icon name={icon} color={t.onAccent} size={19} />}
      <Text style={{ fontSize: 16, fontWeight: '600', color: t.onAccent }}>{label}</Text>
    </Tap>
  )
}

export function KeyValue({ label, value, tone }: { label: string; value: string; tone?: string }) {
  const t = useTheme()
  return (
    <View style={[styles.between, { minHeight: 48, gap: 8 }]}>
      <Text style={{ color: t.sub, fontSize: 14, flexShrink: 1 }}>{label}</Text>
      <Text style={[styles.number, { color: tone ?? t.ink, fontSize: 15 }]}>{value}</Text>
    </View>
  )
}

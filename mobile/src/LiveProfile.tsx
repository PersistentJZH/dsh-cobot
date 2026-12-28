import React, { useContext, useId, useState } from 'react'
import { ScrollView, Switch, Text, useWindowDimensions, View } from 'react-native'
import Svg, { Defs, G, LinearGradient, Path, Stop } from 'react-native-svg'
import { Icon } from './art'
import { Header, LiveSheet, Row, Section } from './LiveSheet'
import type { LiveProps } from './LiveScreen'
import { LiveUsage, number, total } from './LiveUsage'
import { phase, phaseNames } from './task-state'
import { Appearance, KeyValue, Rule, Tap, styles as s, useTheme } from './ui'

// Static line art, scaled to the right edge of the device card.
const Waves = React.memo(function Waves() {
  const id = 'wave' + useId().replace(/[^a-z0-9]/gi, '')
  return (
    <View pointerEvents="none" style={{ position: 'absolute', right: 0, width: '68%', height: '100%' }}>
      <Svg width="100%" height="100%" viewBox="0 0 240 122" preserveAspectRatio="none" fill="none">
        <Defs>
          <LinearGradient id={id} x1="0%" y1="0%" x2="100%" y2="0%">
            <Stop offset="0" stopColor="white" stopOpacity="0" />
            <Stop offset=".46" stopColor="white" stopOpacity=".09" />
            <Stop offset=".72" stopColor="white" stopOpacity=".78" />
            <Stop offset="1" stopColor="white" />
          </LinearGradient>
        </Defs>
        <G stroke={'url(#' + id + ')'} strokeWidth={0.72}>
          {Array.from({ length: 54 }, (_, i) => {
            const f = i / 53
            return (
              <Path
                key={i}
                strokeOpacity={0.76 - 0.57 * f}
                d={`M-8 ${107 + f * 48} C56 ${111 - f * 24} 84 ${126 + 48 * f} ${132 + f * 42} ${63 + f * 45} S${205 + f * 32} ${16 + f * 15} 262 ${36 + 92 * f}`}
              />
            )
          })}
          {Array.from({ length: 36 }, (_, i) => {
            const f = i / 35
            return (
              <Path
                key={i}
                strokeOpacity={0.58 - f * 0.43}
                d={`M10 ${119 + f * 48} C84 ${115 - f * 24} 91 ${46 + f * 40} 161 ${80 + f * 24} S220 ${98 - f * 77} 255 ${43 - f * 53}`}
              />
            )
          })}
        </G>
      </Svg>
    </View>
  )
})

type ProfileProps = LiveProps & {
  dense: boolean
  setDense: (value: boolean) => void
  showDevice: () => void
  onFilter: (value: number) => void
  usage: boolean
  showUsage: (value: boolean) => void
}

export function LiveProfile(props: ProfileProps) {
  const {
    view,
    zh,
    top,
    bottom,
    host,
    connectDemo,
    usage,
    showUsage,
    showDevice,
    dense,
    setDense,
    onFilter,
  } = props
  const t = useTheme()
  const compact = useWindowDimensions().width < 365
  const { override, set } = useContext(Appearance)
  const [themes, showThemes] = useState(false)
  const appearance = zh ? '外观' : 'Appearance'
  const labels = zh ? ['跟随系统', '浅色', '深色'] : ['System', 'Light', 'Dark']
  const selected = override === undefined ? 0 : override ? 2 : 1
  const compactLabel = zh ? '紧凑会话列表' : 'Compact chat list'
  const days = view.stats?.days ?? []
  const today = days.at(-1)
  const week = days.reduce((sum, day) => sum + total(day), 0)
  const peak = Math.max(1, ...days.map(total))
  const usageLabel = zh ? '今日 Token 用量' : "Today's tokens"
  const status = connectDemo ? '示例数据' : zh ? '已连接' : 'Connected'
  const disconnect = zh ? '断开连接' : 'Disconnect'
  const name = host || (zh ? '我的电脑' : 'My computer')
  const pad = compact ? 13 : 18
  const scoped = view.permissions?.cobot === false
  if (usage)
    return (
      <View style={{ flex: 1 }}>
        <Header title={zh ? 'Token 用量' : 'Token usage'} zh={zh} back={() => showUsage(false)} />
        <ScrollView
          contentContainerStyle={{ paddingHorizontal: pad, paddingTop: 10, paddingBottom: bottom + 20 }}
        >
          <LiveUsage view={view} zh={zh} compact={compact} />
        </ScrollView>
      </View>
    )
  return (
    <View style={{ flex: 1 }}>
      <Header
        title={zh ? '我的' : 'Me'}
        zh={zh}
        tools={
          !connectDemo && (
            <Tap
              nativeID="disconnect"
              label={disconnect}
              onPress={props.actions.logout}
              style={[s.center, { minHeight: 44, paddingHorizontal: 10 }]}
            >
              <Text style={{ fontSize: 14, color: t.sub }}>{disconnect}</Text>
            </Tap>
          )
        }
      />
      <ScrollView contentContainerStyle={{ paddingHorizontal: pad, paddingTop: 6, paddingBottom: 24 }}>
        <View
          style={{
            backgroundColor: '#121212',
            borderRadius: 17,
            overflow: 'hidden',
            borderWidth: 1,
            borderColor: '#2c2c2c',
          }}
        >
          <Waves />
          <Tap
            nativeID="device"
            onPress={showDevice}
            label={[name, status, zh ? '查看连接详情' : 'Connection details'].join(' · ')}
            style={[s.row, { minHeight: 45, gap: 7, paddingLeft: pad, paddingRight: 34 }]}
          >
            <Icon name="laptop" size={17} color="#fff" />
            <Text numberOfLines={1} style={{ flexShrink: 1, color: '#fff', fontSize: 13, fontWeight: '600' }}>
              {name}
            </Text>
            <View
              style={{
                backgroundColor: connectDemo ? '#aaa' : '#73d59d',
                width: 6,
                height: 6,
                borderRadius: 3,
                marginLeft: 3,
              }}
            />
            <Text style={{ color: '#ddd', fontSize: 11.5 }}>{status}</Text>
            <Icon name="next" color="#eee" size={12} />
          </Tap>
          <View style={[s.row, { width: compact || !zh ? '80%' : '72%', paddingBottom: 8 }]}>
            {phaseNames(zh)
              .slice(0, 3)
              .map((label, i) => {
                const count = view.tasks.filter((task) => phase(task) === i).length
                return (
                  <Tap
                    key={label}
                    nativeID={'metric-' + i}
                    label={label + ' ' + count}
                    onPress={() => onFilter(i)}
                    style={{
                      flex: 1,
                      paddingLeft: compact ? 11 : 17,
                      paddingTop: 4,
                      paddingBottom: 10,
                      gap: 3,
                    }}
                  >
                    {i > 0 && (
                      <View
                        style={{
                          position: 'absolute',
                          left: 0,
                          top: 12,
                          bottom: 12,
                          width: 1,
                          backgroundColor: '#ffffff36',
                        }}
                      />
                    )}
                    <Text
                      style={[s.number, { fontSize: 29, lineHeight: 33, color: '#fff', letterSpacing: -0.9 }]}
                    >
                      {count}
                    </Text>
                    <Text
                      numberOfLines={1}
                      adjustsFontSizeToFit
                      style={{ fontSize: 12, lineHeight: 18, color: '#eee' }}
                    >
                      {label}
                    </Text>
                  </Tap>
                )
              })}
          </View>
        </View>
        {!scoped && (
          <Tap
            nativeID="usage"
            label={usageLabel}
            onPress={() => showUsage(true)}
            style={{ paddingTop: 26, paddingBottom: 23, gap: 13 }}
          >
            <View style={[s.row, { gap: 9 }]}>
              <Icon name="stats" color={t.ink} size={19} />
              <Text style={{ flex: 1, color: t.ink, fontSize: 15, fontWeight: '500' }}>{usageLabel}</Text>
              <Icon name="next" color={t.quiet} size={15} />
            </View>
            <View style={s.between}>
              <View style={{ gap: 4, flex: 1 }}>
                <Text
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  style={[
                    s.number,
                    { fontSize: today?.reports ? 32 : 19, letterSpacing: -0.8, color: t.ink },
                  ]}
                >
                  {today?.reports
                    ? number(total(today))
                    : !view.stats
                      ? zh
                        ? '未共享'
                        : 'Not shared'
                      : zh
                        ? '暂无记录'
                        : 'No reports'}
                </Text>
                {!!days.length && (
                  <Text style={[s.sub, { color: t.sub }]}>
                    {(zh ? '近 7 天共 ' : 'Last 7 days · ') + number(week)}
                  </Text>
                )}
              </View>
              <View style={[s.between, { height: 52, width: '33%', alignItems: 'flex-end' }]}>
                {days.map((day) => (
                  <View
                    key={day.date}
                    style={{
                      height: Math.max(2, (52 * total(day)) / peak),
                      width: '10%',
                      borderRadius: 3,
                      backgroundColor: day === today ? t.ink : t.line,
                    }}
                  />
                ))}
              </View>
            </View>
          </Tap>
        )}
        <Rule />
        <Section>{zh ? '显示偏好' : 'Display preferences'}</Section>
        <Row label={appearance} icon="moon" sub={labels[selected]} press={() => showThemes(true)} />
        <Rule />
        <View style={[s.row, { minHeight: 56, gap: 11 }]}>
          <Icon name="layers" color={t.ink} />
          <Text style={{ fontSize: 15, fontWeight: '500', flex: 1, color: t.ink }}>{compactLabel}</Text>
          <Switch
            accessibilityLabel={compactLabel}
            value={dense}
            onValueChange={setDense}
            trackColor={{ true: t.accent, false: t.dim }}
            thumbColor={dense ? t.onAccent : '#fff'}
          />
        </View>
        <Rule />
      </ScrollView>
      {themes && (
        <LiveSheet title={appearance} zh={zh} top={top} bottom={bottom} close={() => showThemes(false)}>
          {labels.map((label, i) => (
            <Row
              key={label}
              label={label}
              selected={i === selected}
              icon={i === 0 ? 'laptop' : i === 1 ? 'sun' : 'moon'}
              press={() => {
                set([undefined, false, true][i])
                showThemes(false)
              }}
            />
          ))}
        </LiveSheet>
      )}
    </View>
  )
}

export function Device({ view, actions, host, zh, connectDemo, close }: LiveProps & { close: () => void }) {
  const t = useTheme()
  const control = view.role === 'control'
  const p = view.permissions
  const disconnect = connectDemo ? '连接自建中继' : zh ? '断开连接' : 'Disconnect'
  const shared = zh ? '已共享' : 'Shared'
  const hidden = zh ? '未共享' : 'Not shared'
  const read = zh ? '仅查看' : 'View only'
  const send = zh ? '可发送' : 'Can send'
  const chat = control && p?.sendCoBot ? send : read
  const rows = [
    [zh ? '访问权限' : 'Access', control ? (zh ? '控制' : 'Control') : read],
    ['CoBot', p?.cobot === false ? hidden : chat],
    [zh ? 'Bot 和群聊' : 'Bots and groups', p?.crew ? chat : hidden],
    [zh ? '工作区' : 'Workspaces', view.workspaces ? String(view.workspaces.length) : hidden],
    [
      zh ? '普通 DSH 会话' : 'Regular DSH sessions',
      !view.sessionsEnabled ? hidden : control && p?.sendSession ? send : read,
    ],
    ...(view.sessionsEnabled ? [[zh ? 'CoBot 派发的会话' : 'CoBot-assigned sessions',
      p?.extendedSessions ? read : hidden]] : []),
    [zh ? 'Token 用量' : 'Token usage', view.stats ? shared : hidden],
    ...(control && p?.fullAccess ? [[zh ? '完全访问会话' : 'Full-access sessions', send]] : []),
  ]
  return (
    <View>
      <View style={[s.center, { gap: 6, paddingVertical: 12 }]}>
        <Icon name="laptop" size={38} color={t.ink} />
        <Text style={[s.label, { color: t.ink }]} selectable>
          {host}
        </Text>
        <Text style={[s.sub, { color: t.positive }]}>
          {connectDemo
            ? '示例数据 · 未连接电脑'
            : actions.refresh
              ? 'HTTPS'
              : zh
                ? '自建中继 · WSS'
                : 'Self-hosted relay · WSS'}
        </Text>
      </View>
      <Tap
        nativeID="logout"
        label={disconnect}
        onPress={connectDemo ?? actions.logout}
        style={[s.action, { backgroundColor: t.soft, marginBottom: 15 }]}
      >
        <Text style={{ color: t.ink, fontWeight: '600' }}>{disconnect}</Text>
      </Tap>
      {rows.map(([label, value]) => (
        <View key={label}>
          <Rule />
          <KeyValue label={label} value={value} />
        </View>
      ))}
      <Rule />
      {actions.refresh && (
        <Row
          label={zh ? '刷新' : 'Refresh'}
          icon="running"
          nativeID="refresh"
          press={() => {
            actions.refresh?.()
            close()
          }}
        />
      )}
    </View>
  )
}

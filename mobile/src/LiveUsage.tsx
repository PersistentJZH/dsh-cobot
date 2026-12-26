import React, { useState } from 'react'
import { Text, View } from 'react-native'
import { Avatar, Icon } from './art'
import { Box, Rule, Segment, Tap, styles as s, useTheme } from './ui'
import type { LiveView } from './LiveScreen'

type Day = { date: string; input: number; output: number; reports: number }
export type LiveStats = { workspaces: number; days?: Day[] }

export const number = (value: number) => value.toLocaleString('en-US')
export const total = (day: Day) => day.input + day.output

function short(value: number) {
  if (value < 1000) return String(value)
  const scale = value >= 1e9 ? 1e9 : value >= 1e6 ? 1e6 : 1e3
  return (
    (value / scale).toFixed(value < 100 * scale ? 1 : 0) + (scale === 1e9 ? 'B' : scale === 1e6 ? 'M' : 'k')
  )
}

function Breakdown({ label, amount, color }: { label: string; amount?: number; color: string }) {
  const t = useTheme()
  return (
    <View style={[s.row, { gap: 9, minHeight: 50 }]}>
      <View style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: color }} />
      <Text style={{ flex: 1, fontSize: 14, color: t.sub }}>{label}</Text>
      <Text style={[s.number, { color: t.ink, fontSize: 15 }]}>
        {amount === undefined ? '–' : number(amount)}
      </Text>
    </View>
  )
}

// The server reports calendar days in the computer's time zone for one CoBot
// session. Project and thread filters cannot apportion its model usage.
export function LiveUsage({ view, zh, compact }: { view: LiveView; zh: boolean; compact: boolean }) {
  const t = useTheme()
  const [focus, setFocus] = useState<string>()
  const days = view.stats?.days
  if (!days?.length) {
    return (
      <Box style={[s.center, { gap: 12, padding: 23 }]}>
        <Icon name={view.stats ? 'token' : 'shield'} color={t.accent} size={29} />
        <Text style={[s.label, { color: t.ink }]}>
          {!view.stats ? (zh ? '未共享' : 'Not shared') : zh ? '用量暂不可用' : 'Usage unavailable'}
        </Text>
        <Text style={[s.sub, { color: t.sub, textAlign: 'center' }]}>
          {!view.stats
            ? zh
              ? '重新配对时，请在电脑上开启 Token 用量共享。'
              : 'Enable token sharing on your computer when pairing.'
            : zh
              ? '请稍后重试，或在电脑上查看用量。'
              : 'Try again later or check usage on your computer.'}
        </Text>
      </Box>
    )
  }

  const today = days.at(-1)!
  const week = focus === 'week'
  const selected = days.find((day) => focus === day.date) ?? today
  const current = week ? days : [selected]
  const sum = (key: 'input' | 'output' | 'reports') => current.reduce((n, day) => n + day[key], 0)
  const input = sum('input'),
    output = sum('output'),
    reports = sum('reports')
  const peak = Math.max(1, ...days.map(total))
  const yesterday = days.at(-2)
  const change =
    !week && selected === today && today.reports && yesterday?.reports && total(yesterday)
      ? Math.round(100 * (total(today) / total(yesterday) - 1))
      : undefined
  const labels = zh ? ['今天', '近 7 天'] : ['Today', 'Last 7 days']
  const todayLabel = zh ? '今日 Token 用量' : "Today's tokens"
  const heading = week
    ? labels[1] + (zh ? ' · 总用量' : ' · Total')
    : selected === today
      ? todayLabel
      : selected.date + (zh ? ' · 总用量' : ' · Total')
  const none = zh ? '暂无记录' : 'No reports'
  return (
    <View style={{ gap: 13 }}>
      <View style={[s.row, { gap: 8 }]}>
        <Avatar avatar={view.avatar} size={28} dark={t.dark} />
        <Text style={[s.sub, { color: t.sub, flex: 1 }]}>
          {zh ? '当前 CoBot 对话 · 全部话题' : 'Current CoBot chat · All topics'}
        </Text>
      </View>
      <Segment
        labels={labels}
        value={week ? labels[1] : selected === today ? labels[0] : ''}
        change={(key) => setFocus(key === labels[1] ? 'week' : undefined)}
      />
      <Box
        style={{ borderRadius: 20, paddingHorizontal: compact ? 12 : 16, paddingTop: 18, paddingBottom: 8 }}
      >
        <Text style={[s.sub, { color: t.sub }]}>{heading}</Text>
        <Text
          nativeID="usageTotal"
          accessibilityLiveRegion="polite"
          numberOfLines={1}
          adjustsFontSizeToFit
          style={[
            s.number,
            {
              color: t.ink,
              fontSize: reports ? (compact ? 29 : 34) : 23,
              lineHeight: 46,
              letterSpacing: -0.8,
            },
          ]}
        >
          {reports ? number(input + output) : none}
        </Text>
        <Text style={[s.sub, { color: t.sub }]}>
          {change === undefined
            ? zh
              ? '输入与输出合计'
              : 'Input and output combined'
            : zh
              ? '较昨日 ' + (change > 0 ? '+' : '') + change + '%'
              : (change > 0 ? '+' : '') + change + '% vs yesterday'}
        </Text>
        <View style={[s.row, { marginTop: 14, marginBottom: 5 }]}>
          {days.map((day) => {
            const count = total(day)
            const active = !week && selected === day
            const value = day.reports ? number(count) + ' Token' : none
            return (
              <Tap
                key={day.date}
                label={day.date + ' · ' + value}
                selected={active}
                onPress={() => setFocus(day === today ? undefined : day.date)}
                style={{
                  flex: 1,
                  minWidth: 0,
                  minHeight: 155,
                  paddingVertical: 8,
                  gap: 6,
                  borderRadius: 9,
                  alignItems: 'center',
                  justifyContent: 'flex-end',
                  backgroundColor: active ? t.soft : 'transparent',
                }}
              >
                <Text
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  style={[
                    s.number,
                    { color: active ? t.accent : t.sub, fontSize: compact ? 10 : 11, letterSpacing: -0.3 },
                  ]}
                >
                  {day.reports ? short(count) : '–'}
                </Text>
                {!!count && (
                  <View
                    style={{
                      width: '52%',
                      height: Math.max(2, (count / peak) * 96),
                      borderRadius: 5,
                      overflow: 'hidden',
                    }}
                  >
                    <View style={{ height: `${(100 * day.output) / count}%`, backgroundColor: t.outputBar }} />
                    <View style={{ flex: 1, backgroundColor: t.inputBar }} />
                  </View>
                )}
                <Text
                  style={{
                    color: active ? t.accent : t.sub,
                    fontSize: 12,
                    fontWeight: active ? '600' : '400',
                  }}
                >
                  {day.date.slice(-2) + (zh ? '日' : '')}
                </Text>
              </Tap>
            )
          })}
        </View>
        <Rule />
        <Breakdown label={zh ? '输入' : 'Input'} amount={reports ? input : undefined} color={t.inputBar} />
        <Rule />
        <Breakdown label={zh ? '输出' : 'Output'} amount={reports ? output : undefined} color={t.outputBar} />
      </Box>
      <Text style={[s.sub, { color: t.sub, marginHorizontal: 3 }]}>
        {zh
          ? '按电脑本地日期统计当前 CoBot 对话，输入包含缓存命中。切换工作区不影响总量，项目委派单独计量。'
          : 'Based on your computer’s local dates. Includes cached input across this CoBot chat. Delegated work is tracked separately.'}
      </Text>
    </View>
  )
}

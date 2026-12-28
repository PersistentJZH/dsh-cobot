import React from 'react'
import { Image, View } from 'react-native'
import type { LiveView } from './LiveScreen'
import fox from '../../client/crew-avatars/fox.webp'
import cat from '../../client/crew-avatars/cat.webp'
import owl from '../../client/crew-avatars/owl.webp'
import puppy from '../../client/crew-avatars/puppy.webp'
import rabbit from '../../client/crew-avatars/rabbit.webp'
import Svg, { Path, Circle, Rect } from 'react-native-svg'

const shapes = {
  plug: 'M8 3v5m8-5v5M5 8h14m-13 0v4a6 6 0 0 0 12 0V8m-6 10v4',
  reply: 'M10 5 3 12l7 7v-4c5 0 8 1 11 5 0-7-3-11-11-11Z',
  me: 'M16.4 7.4a4.4 4.4 0 1 1-8.8 0 4.4 4.4 0 1 1 8.8 0ZM3.9 21a8.1 6.5 0 0 1 16.2 0Z',
  group: 'M13 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM2 20c0-7 14-7 14 0M16 4.2a4 4 0 0 1 0 7.6M18 15.6q4 .8 4 4.4',
  bot: 'M6.5 6h11A3.5 3.5 0 0 1 21 9.5v7a3.5 3.5 0 0 1-3.5 3.5h-11a3.5 3.5 0 0 1-3.5-3.5v-7A3.5 3.5 0 0 1 6.5 6ZM12 3v3M9 12v2m6-2v2M1 12v2m22-2v2',
  jump: 'M6 18 18 6M6 6h12v12',
  close: 'M6 6l12 12M6 18 18 6',
  right: 'm9 5 7 7-7 7',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16.1 16.1 21 21',
  layers: 'm2.5 7 9.5-5 9.5 5-9.5 5ZM2.5 12l9.5 5 9.5-5M2.5 17l9.5 5 9.5-5',
  tasks: 'M9.5 11.5 12 14l4.5-5M7 3h10q4 0 4 4v10q0 4-4 4H7q-4 0-4-4V7q0-4 4-4Z',
  pin: 'm15.5 3-1 2-6 4L6 8.8l-2 2L13.2 20l2-2-.2-2.5 4-6 2-1zM8.5 15.5 3 21',
  panel:
    'M5.5 3.7h13A2.5 2.5 0 0 1 21 6.2v11.6a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.8V6.2a2.5 2.5 0 0 1 2.5-2.5ZM14.8 4v16',
  filter:
    'M3 7h9m5 0h4M3 17h4m5 0h9M17 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0ZM12 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z',
  code: 'm7 7-5 5 5 5M17 7l5 5-5 5M14 4l-4 16',
  branch:
    'M5.5 3v13m0 0a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5ZM18 8a2.5 2.5 0 1 1 0-5 2.5 2.5 0 1 1 0 5Zm0 0q0 5-6 5t-6.5 3',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 6v6l4 2',
  more: 'M5 12v.1M12 12v.1M19 12v.1',
  menu: 'M3 6h18M3 12h13M3 18h9',
  plus: 'M5 12h14M12 5v14',
  pen: 'M13 4H6a3 3 0 0 0-3 3v11a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-6M18 3a2.2 2.2 0 0 1 3 3L11 16l-4 1 1-4Z',
  attention: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 8v4.5m0 3.3v.1',
  checkList:
    'M9 4.5H6A2.5 2.5 0 0 0 3.5 7v12A2 2 0 0 0 5.5 21h13a2 2 0 0 0 2-2V7A2.5 2.5 0 0 0 18 4.5h-3M9.5 2.5h5a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1ZM8 13l2.8 2.8 5.2-5.3',
  folders:
    'M2.2 7.5v-2A1.5 1.5 0 0 1 3.7 4h5.6l2.3 2.5h8.2a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H4.2a2 2 0 0 1-2-2z M2.6 10h18.6',
  stats: 'M4.5 11.5v8m7.5-15v15m7.5-11v11',
  down: 'm6.5 9 5.5 5.5L17.5 9',
  next: 'm9 5 7 7-7 7',
  back: 'm15 4-8 8 8 8',
  up: 'M12 20V4m-7 7 7-7 7 7',
  arrow: 'M5 12h14m-6-6 6 6-6 6',
  check: 'm5 12 5 5 9-10',
  x: 'M6 6l12 12M18 6 6 18',
  waiting: 'M9 8v8m6-8v8M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0',
  running: 'M12 2a10 10 0 1 1-8.66 5M12 7v5l3 2',
  done: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0m-14 0 3 3 5-6',
  laptop: 'M4 16V6a1.8 1.8 0 0 1 1.8-1.8h12.4A1.8 1.8 0 0 1 20 6v10M1.5 17h21l-1 2.5h-19z',
  shield: 'm12 2 8.5 3v6c0 5.5-5 9-8.5 11-3.5-2-8.5-5.5-8.5-11V5z M8 11.5l3 3 5-5',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Zm13 0a3 3 0 1 0-6 0 3 3 0 0 0 6 0',
  token: 'M12 2 21 7v10l-9 5-9-5V7zm-9 5 9 5 9-5m-9 5v10',
  sparkle: 'M11 3c1 6 2 8 8 9-6 1-7 3-8 9-1-6-2-8-8-9 6-1 7-3 8-9ZM19 2v5m-2.5-2.5h5',
  chat: 'M21.4 11.2c0 5-4.1 8.8-9.4 8.8-1.5 0-3-.3-4.3-.9l-5 1.7L4 16.2a8.1 8.1 0 0 1-1.4-5C2.6 6.4 6.7 3 12 3s9.4 3.4 9.4 8.2ZM8 10h8m-8 4h5',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0M12 1v2m0 18v2M1 12h2m18 0h2M4.2 4.2l1.5 1.5m12.6 12.6 1.5 1.5M4.2 19.8l1.5-1.5M18.3 5.7l1.5-1.5',
  moon: 'M20 15.5A9.2 9.2 0 0 1 8.5 4 9.2 9.2 0 1 0 20 15.5Z',
}
export type Glyph = keyof typeof shapes

// Portraits travel in the authenticated snapshot. Never let a desktop field
// cause a separate request or resolve to a local filesystem path on the phone.
export const Avatar = React.memo(function Avatar({
  avatar,
  size = 36,
  dark = false,
}: {
  avatar?: { name: string; uri?: string }
  size?: number
  dark?: boolean
}) {
  const uri = avatar?.uri
  const [failed, fail] = React.useState<string>()
  const valid = React.useMemo(
    () =>
      typeof uri === 'string' &&
      uri.length <= 131096 &&
      /^data:image\/(?:png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(uri),
    [uri],
  )
  return (
    <View
      style={{
        width: size,
        height: size,
        overflow: 'hidden',
        borderRadius: size * 0.32,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: dark ? '#282828' : '#f5f5f5',
      }}
    >
      {valid && uri && uri !== failed ? (
        <Image
          source={{ uri }}
          style={{ width: size, height: size }}
          resizeMode="contain"
          fadeDuration={0}
          onError={() => fail(uri)}
        />
      ) : (
        <InkDot size={size * 0.94} />
      )}
    </View>
  )
})

export function Icon({
  name,
  color,
  size = 20,
  width = 1.8,
  fill,
}: {
  name: Glyph
  color: string
  size?: number
  width?: number
  fill?: string
}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d={shapes[name]}
        stroke={color}
        fill={fill ?? 'none'}
        strokeWidth={name === 'stats' || name === 'more' ? 3.5 : width}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {fill && name === 'tasks' && (
        <Path
          d="m8 12 3 3 5-6"
          stroke={fill === '#121212' ? 'white' : '#111'}
          strokeWidth={2}
          fill="none"
          strokeLinecap="round"
        />
      )}
      {fill && name === 'folders' && (
        <Path d="M3 10h18" stroke={fill === '#121212' ? 'white' : '#111'} strokeWidth={1.8} />
      )}
    </Svg>
  )
}

export function InkDot({
  size,
  color = '#121212',
  background = '#fff',
}: {
  size: number
  color?: string
  background?: string
}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 36 36" fill={color}>
      <Circle cx={18} cy={4.2} r={2.6} />
      <Path d="M18 4v7M1.6 18v5m32.8-5v5" stroke={color} strokeWidth={2.8} strokeLinecap="round" />
      <Rect x={4.5} y={8.7} width={27} height={22.5} rx={7.6} />
      <Path d="M13.5 17.5v5m9-5v5" stroke={background} strokeWidth={3.5} strokeLinecap="round" />
    </Svg>
  )
}

// Metro bundles these local assets. The two gateway builds inline them as data URLs.
// Portrait ids in the three desktop sets repeat the same animal order.
const faces = [fox, cat, owl, puppy, rabbit]
export function BotFace({ size, avatar = 1 }: { size: number; avatar?: number }) {
  const face = faces[(avatar - 1) % faces.length] ?? fox
  return (
    <Image
      source={typeof face === 'string' ? { uri: face } : face}
      fadeDuration={0}
      style={{ width: size, height: size, borderRadius: size * 0.32 }}
    />
  )
}

export function Portrait({ view, roomId, size }: { view: LiveView; roomId?: string; size: number }) {
  const room = view.rooms?.find((r) => r.id === roomId)
  if (!roomId || roomId === 'cobot') return <Avatar avatar={view.avatar} size={size} />
  if (!room?.members) return <BotFace avatar={room?.avatar} size={size} />
  const tile = Math.floor((size - 6) / 2)
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size * 0.32,
        backgroundColor: '#ddd',
        gap: 1,
        alignContent: 'center',
        flexWrap: 'wrap',
        flexDirection: 'row',
        justifyContent: 'center',
      }}
    >
      {room.members
        .slice(0, 4)
        .map((id) =>
          id === 'cobot' ? (
            <Avatar key={id} avatar={view.avatar} size={tile} />
          ) : (
            <BotFace key={id} avatar={view.rooms?.find((b) => b.id === id)?.avatar} size={tile} />
          ),
        )}
    </View>
  )
}

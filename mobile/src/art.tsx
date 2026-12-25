import React, { useId } from 'react'
import { Image, View } from 'react-native'
import Svg, {
  Path,
  Circle,
  G,
  Defs,
  Stop,
  LinearGradient,
  RadialGradient,
  Ellipse,
} from 'react-native-svg'

const shapes = {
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
        borderRadius: size / 2,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: dark ? '#303031' : '#EEEEEF',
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
  width = 1.9,
}: {
  name: Glyph
  color: string
  size?: number
  width?: number
}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d={shapes[name]}
        stroke={color}
        strokeWidth={name === 'stats' ? 3.5 : width}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  )
}

export function CoBotMark({ size, color }: { size: number; color: string }) {
  return (
    <Svg width={size} height={size * 0.75} viewBox="0 0 40 30">
      <Path
        d="M17.2 11 15 8a7 7 0 0 0-5.6-2.4H8.3C4 5.6 2.8 8.8 2.8 13v1.8c0 4.9 3 7.1 7.4 7.1 3.7 0 5.1-1.7 7.6-5.3l5-7.1c2-3 3.8-4 7-4h.7c4.3 0 6.7 2.9 6.7 7.4V15c0 4.9-2.5 7.1-7.1 7.1-3.3 0-5.3-.9-7.7-4.5"
        stroke={color}
        fill="none"
        strokeWidth="4.4"
      />
      <Path d="M4 18v8.5l7-5M36 18v8.5l-7-5" fill={color} />
    </Svg>
  )
}

// Ink Dot's tilt, red antenna and oval eyes echo the bundled assistant portrait.
export function InkDot({ size }: { size: number }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, '')
  return (
    <Svg width={size} height={size} viewBox="0 0 156 156">
      <Defs>
        <RadialGradient id={id + 'ink'} cx="32%" cy="12%" r="87%">
          <Stop offset="0" stopColor="#575475" />
          <Stop offset=".4" stopColor="#282640" />
          <Stop offset=".79" stopColor="#121324" />
          <Stop offset="1" stopColor="#353253" />
        </RadialGradient>
        <RadialGradient id={id + 'coral'} cx="32%" cy="20%" r="86%">
          <Stop offset="0" stopColor="#FFB696" />
          <Stop offset=".55" stopColor="#FF614D" />
          <Stop offset="1" stopColor="#FF392C" />
        </RadialGradient>
        <LinearGradient id={id + 'shell'} x1="0" y1="0" x2=".4" y2="1">
          <Stop offset=".1" stopColor="#FFFFFF" />
          <Stop offset=".63" stopColor="#E4E1FF" />
          <Stop offset="1" stopColor="#A9A1EB" />
        </LinearGradient>
      </Defs>
      <G transform="rotate(8 78 84)">
        <Path d="M81 51 87 30" stroke="#6B5AA0" strokeWidth="4" strokeLinecap="round" />
        <Circle cx="88" cy="24" r="13" fill={'url(#' + id + 'coral)'} stroke="#FFF4FE" strokeWidth="3" />
        <Path
          d="M15 101C16 56 46 41 78 41s62 17 63 60c1 29-22 39-63 39s-64-9-63-39Z"
          fill={'url(#' + id + 'shell)'}
        />
        <Path
          d="M21 99C21 64 47 46 78 46s57 20 57.5 53C136 123 115 133 78 133S20 124 21 99Z"
          fill={'url(#' + id + 'ink)'}
        />
        <Path
          d="M38 70Q48 56 68 54"
          fill="none"
          stroke="#DCD4FF"
          strokeWidth="2.8"
          strokeLinecap="round"
          opacity=".36"
        />
        <Ellipse cx="53" cy="93" rx="10.5" ry="20" fill="#FAFCFF" />
        <Ellipse cx="99" cy="91" rx="10.5" ry="20" fill="#FAFCFF" />
        <Ellipse cx="35" cy="111" rx="6" ry="3" fill="#FFBDDD" opacity=".7" />
        <Ellipse cx="119" cy="108" rx="6" ry="3" fill="#FFBDDD" opacity=".7" />
      </G>
    </Svg>
  )
}

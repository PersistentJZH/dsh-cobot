import React, { useState } from 'react'
import { useColorScheme, useWindowDimensions, View } from 'react-native'
import { StatusBar } from 'expo-status-bar'
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context'
import { Design } from './src/Design'
import { Appearance, palette } from './src/ui'

function Phone() {
  const { top, bottom, left, right } = useSafeAreaInsets()
  const system = useColorScheme()
  const [override, set] = useState<boolean>()
  const dark = override ?? system === 'dark'
  const width = Math.min(useWindowDimensions().width - left - right, 480)
  return (
    <View
      style={{
        flex: 1,
        backgroundColor: palette(dark).dim,
        paddingLeft: left,
        paddingRight: right,
        alignItems: 'center',
      }}
    >
      <StatusBar style={dark ? 'light' : 'dark'} />
      <View style={{ width, flex: 1, overflow: 'hidden' }}>
        <Appearance.Provider value={{ override, set }}>
          <Design width={width} top={Math.max(12, top)} bottom={bottom} dark={dark} />
        </Appearance.Provider>
      </View>
    </View>
  )
}

export default function App() {
  return (
    <SafeAreaProvider>
      <Phone />
    </SafeAreaProvider>
  )
}

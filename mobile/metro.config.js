// Share the small wire codec with Desktop. Do not expose the rest of the plugin to Metro.
import { getDefaultConfig } from 'expo/metro-config'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const config = getDefaultConfig(dirname(fileURLToPath(import.meta.url)))
config.watchFolders.push(fileURLToPath(new URL('../src/mobile/protocol', import.meta.url)))
export default config

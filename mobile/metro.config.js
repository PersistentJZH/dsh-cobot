// Share the wire codec and static portraits with Desktop. Do not expose the rest of the plugin to Metro.
import { getDefaultConfig } from 'expo/metro-config'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const config = getDefaultConfig(dirname(fileURLToPath(import.meta.url)))
config.watchFolders.push(fileURLToPath(new URL('../src/mobile/protocol', import.meta.url)))
config.watchFolders.push(fileURLToPath(new URL('../client/crew-avatars', import.meta.url)))
// Assets outside mobile/ also need to resolve React Native's asset registry.
config.resolver.nodeModulesPaths.push(fileURLToPath(new URL('./node_modules', import.meta.url)))
export default config

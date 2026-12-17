import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import type { FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { registerNativeConfiguration } from '@auto-mas/plugin-sdk/server/native-config'
import { editWhimboxStep, whimbox, whimboxNativeConfiguration } from './lib/game-plugins/whimbox.ts'

export default function createFeature({ dataDir }: FeatureRuntime) {
  return adapterFeature(whimbox, { icon: new URL('./assets/whimbox.png', import.meta.url), apply(ctx) {
    registerNativeConfiguration(ctx, dataDir, whimbox.id, whimboxNativeConfiguration, editWhimboxStep)
  } })
}

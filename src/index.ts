import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import { text, ui, type FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { registerNativeConfiguration } from '@auto-mas/plugin-sdk/server/native-config'
import { editWhimboxStep, whimbox, whimboxNativeConfiguration, whimboxStepOptions } from './lib/game-plugins/whimbox.ts'
import { whimboxCatalog, whimboxSettingsSchema } from './lib/game-plugins/whimbox-settings.ts'
import type { ScriptManager } from '@auto-mas/plugin-sdk/server/script-manager'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'

export default function createFeature({ dataDir }: FeatureRuntime) {
  return adapterFeature(whimbox, { icon: new URL('./assets/whimbox.png', import.meta.url), apply(ctx) {
    registerNativeConfiguration(ctx, dataDir, whimbox.id, whimboxNativeConfiguration, editWhimboxStep)
    ctx.inject(['mas.ui', 'mas.scripts'], scope => {
      const scripts = scope.get('mas.scripts') as ScriptManager
      const configFor = (input: Input) => {
        const script = scripts.get(text(input, 'scriptId', '托管 ID'))
        if (!script || script.adapter !== whimbox.id) throw new Error('未找到对应奇想盒托管')
        return script.adapterConfig as Input ?? {}
      }
      ui(scope).scope(scope, undefined, {
        'whimbox.native.steps': input => whimboxStepOptions(configFor(input)),
        'whimbox.account.settings': async input => whimboxSettingsSchema(await whimboxCatalog(text(configFor(input), 'installRoot', '奇想盒安装目录'))),
      })
    })
  } })
}

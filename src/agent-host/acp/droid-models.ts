import type { ConfigOption } from '@shared/thread'
import { object } from '../usage/readers/droid-data'

interface Model {
  multiplier: number | null
  images: boolean | null
  efforts: string[] | null
  defaultEffort: string | null
}

/** Only annotate choices ACP already offered. In particular, do not expose a disabled or
 * account-specific model from the catalog as a selectable session option. */
export class DroidModels {
  private readonly models = new Map<string, Model>()
  promptWhileRunning = false
  async initialize(meta: unknown, list: (signal: AbortSignal) => Promise<unknown>) {
    const factory = object(object(meta)?.factory)
    this.promptWhileRunning = factory?.promptWhileRunning === true
    this.models.clear()
    if (factory?.modelsList !== true) return
    const signal = AbortSignal.timeout(2500)
    try {
      const reply = object(await list(signal))
      if (!Array.isArray(reply?.models)) return
      for (const value of reply.models) {
        const model = object(value)
        if (!model || model.disabled === true || typeof model.id !== 'string') continue
        const rate = model.tokenMultiplier
        const efforts = model.supportedReasoningEfforts
        this.models.set(model.id, {
          multiplier: typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 ? rate : null,
          images: typeof model.noImageSupport === 'boolean' ? !model.noImageSupport : null,
          efforts: Array.isArray(efforts)
            ? efforts.filter((item): item is string => typeof item === 'string')
            : null,
          defaultEffort:
            typeof model.defaultReasoningEffort === 'string' ? model.defaultReasoningEffort : null,
        })
      }
    } catch {
      // Signed-out and older CLIs may reject the optional catalog request.
    }
  }

  decorate(options: ConfigOption[]): ConfigOption[] {
    const model = options.find((o) => o.category === 'model')
    if (!model?.choices || typeof model.value !== 'string') return options
    for (const choice of model.choices) {
      const info = this.models.get(choice.value)
      if (!info) continue
      if (info.images === false) choice.noImageSupport = true
      if (info.multiplier !== null && !/\d\s*[x×]/i.test(choice.description ?? '')) {
        choice.description = [choice.description, info.multiplier + 'x Factory token rate']
          .filter(Boolean)
          .join(' · ')
      }
    }
    const active = this.models.get(model.value)
    const effort = options.find((o) => o.category === 'thought_level')
    const supported = active?.efforts
    if (supported && effort?.choices) {
      const choices = effort.choices.filter((c) => supported.includes(c.value))
      // An absent catalog field leaves ACP in charge. An explicit list is a constraint.
      if (!choices.length) options.splice(options.indexOf(effort), 1)
      else {
        effort.choices = choices
        if (!choices.some((c) => c.value === effort.value))
          effort.value =
            choices.find((c) => c.value === active.defaultEffort)?.value ?? choices[0]!.value
      }
    }
    return options
  }
}

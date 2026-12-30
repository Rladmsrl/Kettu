import { harnessOf, isAgentId, type AgentId } from '@shared/agents'
import { addLogSecret, removeLogSecret } from '@shared/log/process-log'
import type { ProviderLibrary } from '../providers/library'

/** Local billing credentials never enter launchEnv, the provider library, or a client status. */
export class DroidPlanKeys {
  private keys = new Map<AgentId, string>()
  constructor(readonly store: (id: AgentId, key: string | null) => Promise<void>) {}
  get(id: AgentId) {
    return this.keys.get(id)
  }
  replace(raw: unknown) {
    const next = new Map<AgentId, string>()
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [id, value] of Object.entries(raw)) {
        if (
          isAgentId(id) &&
          harnessOf(id) === 'droid' &&
          typeof value === 'string' &&
          value &&
          !/[\s\0]/.test(value)
        )
          next.set(id, value)
      }
    }
    for (const [id, key] of this.keys) if (next.get(id) !== key) removeLogSecret(key)
    for (const [id, key] of next) if (this.keys.get(id) !== key) addLogSecret(key)
    this.keys = next
  }
}

export function loadProviderKeys(
  library: Pick<ProviderLibrary, 'setSecretKeys'>,
  providerKeys: unknown,
  providerKeysPlainText: unknown,
  providerKeyAddresses: unknown,
) {
  if (providerKeys !== undefined) {
    const clean =
      typeof providerKeys === 'object' && providerKeys !== null && !Array.isArray(providerKeys)
        ? Object.fromEntries(
            Object.entries(providerKeys).filter(
              (entry): entry is [string, string] => typeof entry[1] === 'string',
            ),
          )
        : {}
    const addresses =
      typeof providerKeyAddresses === 'object' && providerKeyAddresses !== null
        ? Object.fromEntries(
            Object.entries(providerKeyAddresses).filter(
              (entry): entry is [string, string[]] =>
                Array.isArray(entry[1]) && entry[1].every((each) => typeof each === 'string'),
            ),
          )
        : {}
    library.setSecretKeys(clean, providerKeysPlainText === true, addresses)
  } else {
    library.setSecretKeys({}, false)
  }
}

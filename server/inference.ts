import type { Extract } from '../shared/contract.ts'
import { extract, localExtract } from './extract.ts'
import { modelConfig } from './model.ts'
import type { Store } from './store.ts'

export class ServiceError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export async function reserveModel(store: Store) {
  const config = modelConfig()
  if (!config) return null
  const day = Math.floor(Date.now() / 86_400_000)
  const used = await store.transaction(tx => tx.count(`model:${day}`, 1))
  if (!Number.isFinite(config.dailyLimit) || used > config.dailyLimit) {
    throw new ServiceError(429, 'Today’s reading limit is reached. Please try again tomorrow.')
  }
  return config
}

export function inference(store: Store): Extract {
  return async (text, context) => {
    if (!await reserveModel(store)) return localExtract(text, context)
    try {
      return await extract(text, context)
    } catch {
      throw new ServiceError(503, 'I couldn’t read this update. Your plan is unchanged. Try again.')
    }
  }
}

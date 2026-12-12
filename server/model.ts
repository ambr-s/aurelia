const amberBase = 'https://inference-router.amber.systems/v1'
const nebiusBase = 'https://api.tokenfactory.nebius.com/v1'

// Keep the two credential sets separate, including the discovery request.
export function modelConfig() {
  const env = process.env
  const routerKey = env.INFERENCE_API_KEY?.trim()
  const directKey = env.NEBIUS_API_KEY?.trim()
  if (!routerKey && !directKey) return null
  const router = !!routerKey
  return {
    provider: router ? 'router' as const : 'nebius' as const,
    apiKey: routerKey || directKey!,
    base: (router ? env.INFERENCE_BASE_URL?.trim() || amberBase : env.NEBIUS_BASE_URL?.trim() || nebiusBase).replace(/\/+$/, ''),
    model: router ? env.INFERENCE_MODEL_ID?.trim() || 'aurelia-router' : env.NEBIUS_MODEL_ID?.trim() || env.NEBIUS_MODEL?.trim(),
    dailyLimit: Number((router ? env.INFERENCE_DAILY_LIMIT : env.NEBIUS_DAILY_LIMIT) || 250),
  }
}

export type ModelConfig = NonNullable<ReturnType<typeof modelConfig>>
export const inferenceMode = () => modelConfig()?.provider ?? 'local'

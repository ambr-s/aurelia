import { randomUUID } from 'node:crypto'
import { PostHog } from 'posthog-node'

// PostHog AI Observability for the server's model calls (manual $ai_generation
// capture — the app calls an OpenAI-compatible endpoint over plain fetch).
// Process-scoped measurements only. Never accept prompts, replies, endpoint
// URLs or free-form errors here: those can contain private message content.
export const aiSessionId = randomUUID()

let client: PostHog | null | undefined
function posthog() {
  if (client !== undefined) return client
  const token = process.env.POSTHOG_PROJECT_TOKEN?.trim()
  const host = process.env.POSTHOG_HOST?.trim()
  if (!token || !host) {
    if (process.env.NODE_ENV !== 'production') {
      for (const name of [!token && 'POSTHOG_PROJECT_TOKEN', !host && 'POSTHOG_HOST']) if (name)
        console.warn(`${name} variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once ${name} is configured`)
    }
    return (client = null)
  }
  return (client = new PostHog(token, { host }))
}

export type Generation = {
  traceId: string
  name: string
  provider: string
  model: string
  inputTokens?: number
  outputTokens?: number
  latencySeconds: number
  httpStatus?: number
  error?: 'request_failed' | 'invalid_response'
  temperature?: number
  maxTokens?: number
}

// Fire-and-forget: the SDK queues and sends in the background, so a PostHog
// outage can never fail or delay the model call.
export function captureGeneration(g: Generation) {
  try {
    posthog()?.captureAi({
      distinctId: aiSessionId,
      event: '$ai_generation',
      properties: {
        $process_person_profile: false,
        $ai_trace_id: g.traceId,
        $ai_session_id: aiSessionId,
        $ai_span_name: g.name,
        $ai_model: g.model,
        $ai_provider: g.provider,
        $ai_input_tokens: g.inputTokens,
        $ai_output_tokens: g.outputTokens,
        $ai_latency: g.latencySeconds,
        $ai_http_status: g.httpStatus,
        $ai_is_error: !!g.error,
        $ai_error: g.error,
        $ai_temperature: g.temperature,
        $ai_max_tokens: g.maxTokens,
        $ai_stream: false,
      },
    })
  } catch {
    // Observability must never affect the call it observes.
  }
}

// Called from the app's existing shutdown path.
export async function shutdownPostHog() {
  try {
    await client?.shutdown(3000)
  } catch {
    // ignore
  }
}

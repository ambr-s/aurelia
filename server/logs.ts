import { LoggerProvider, BatchLogRecordProcessor } from '@opentelemetry/sdk-logs'
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http'
import { resourceFromAttributes } from '@opentelemetry/resources'
import type { AnyValueMap } from '@opentelemetry/api-logs'

// PostHog Logs over OTLP. Only lines emitted through `log` below are exported;
// the app's existing console output is untouched and is not routed here.
// The logger comes from the provider built here, not the global `logs` API.
function build() {
  const token = process.env.POSTHOG_PROJECT_TOKEN?.trim()
  const host = process.env.POSTHOG_HOST?.trim()
  if (!token || !host) {
    if (process.env.NODE_ENV !== 'production') {
      for (const name of [!token && 'POSTHOG_PROJECT_TOKEN', !host && 'POSTHOG_HOST']) if (name)
        console.warn(`${name} variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once ${name} is configured`)
    }
    return null
  }
  try {
    const provider = new LoggerProvider({
      resource: resourceFromAttributes({ 'service.name': 'aurelia-server' }),
      processors: [new BatchLogRecordProcessor({
        exporter: new OTLPLogExporter({
          url: `${host.replace(/\/+$/, '')}/i/v1/logs`,
          headers: { Authorization: `Bearer ${token}` },
        }),
      })],
    })
    return { provider, logger: provider.getLogger('aurelia-server') }
  } catch {
    return null
  }
}

const state = build()

type Level = 'info' | 'warn' | 'error'
const numbers: Record<Level, number> = { info: 9, warn: 13, error: 17 }

// Fire-and-forget: records are queued and exported in the background.
export function log(level: Level, body: string, attributes: AnyValueMap = {}) {
  try {
    state?.logger.emit({ severityText: level, severityNumber: numbers[level], body, attributes })
  } catch {
    // Logging must never affect the app.
  }
}

// Called from the app's existing shutdown path; flushes queued records.
export async function shutdownLogs() {
  try {
    await Promise.race([state?.provider.shutdown(), new Promise(resolve => setTimeout(resolve, 3000).unref())])
  } catch {
    // ignore
  }
}

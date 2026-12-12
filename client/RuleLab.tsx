import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from 'react'
import { Ban, ChevronDown, CircleAlert, Globe, Lock, WifiOff } from 'lucide-react'
import { linkExamples, type LinkInput, type LinkResult } from '../shared/lab.ts'
import posthog from './posthog.ts'
import './rule-lab.css'

// Public link checker — paste a link (and optionally a question) and see what
// the page actually says before it goes out in a text. The example links and
// result shapes come straight from ../shared/lab.ts so the sandbox runner and
// this panel speak the same contract. Fetched results are plain text only:
// nothing here is ever turned into a link or opened.

export type LinkMode = 'simulated' | 'luxor'
export type { LinkResult }

type Status = LinkResult['status']

const STATUS_META: Record<Status, { label: string; Icon: typeof Globe; cls: string }> = {
  open: { label: 'open', Icon: Globe, cls: 'lab-status-open' },
  broken: { label: 'broken', Icon: CircleAlert, cls: 'lab-status-broken' },
  signin: { label: 'sign-in needed', Icon: Lock, cls: 'lab-status-signin' },
  blocked: { label: 'blocked', Icon: Ban, cls: 'lab-status-blocked' },
  unreachable: { label: 'unreachable', Icon: WifiOff, cls: 'lab-status-unreachable' },
}

// Outcome card tint per status — same warm palette as the rest of the page.
const OUTCOME_CLS: Record<Status, string> = {
  open: 'lab-outcome-pass',
  broken: 'lab-outcome-fail',
  signin: 'lab-outcome-warn',
  blocked: 'lab-outcome-neutral',
  unreachable: 'lab-outcome-warn',
}

const examples = Object.values(linkExamples)

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : 'something went wrong. please try again.'
}

export default function LinkCheck() {
  const [draft, setDraft] = useState<Required<LinkInput> | null>(null)
  const [mode, setMode] = useState<LinkMode | null>(null)
  const [hosts, setHosts] = useState<string[]>([])
  const [result, setResult] = useState<LinkResult | null>(null)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const labRef = useRef<HTMLDetailsElement>(null)
  const runningRef = useRef(false)
  const live = mode === 'luxor'
  const simulated = mode === 'simulated'
  const hosted = live && location.protocol === 'https:' && !location.port && hosts.includes(location.hostname)
  const choices = simulated ? examples : hosted ? examples.map(example => ({
    ...example, url: `${location.origin}/api/sandbox${example.path}`,
  })) : []
  const { url, question } = draft ?? choices[0] ?? { url: '', question: '' }

  const fetchSandbox = useCallback(async () => {
    try {
      const res = await fetch('/api/sandbox', { headers: { accept: 'application/json' } })
      if (!res.ok) throw new Error()
      const body = (await res.json()) as { mode?: LinkMode; hosts?: unknown }
      if (body?.mode !== 'simulated' && body?.mode !== 'luxor') throw new Error()
      setMode(body.mode)
      setHosts(Array.isArray(body.hosts) ? body.hosts.filter((h): h is string => typeof h === 'string') : [])
      setError(null)
    } catch {
      setError('i couldn’t load the link checker. close and reopen this panel to retry.')
    }
  }, [])

  useEffect(() => {
    const el = labRef.current
    if (!el) return
    el.open = true
    el.scrollIntoView({ block: 'start' })
  }, [])

  // Keep the first visit light: the sandbox endpoints are only asked once the
  // panel is actually opened (or a deep link forces it open).
  const onToggle = useCallback(
    (e: SyntheticEvent<HTMLDetailsElement>) => {
      if (e.currentTarget.open && !mode) void fetchSandbox()
    },
    [fetchSandbox, mode],
  )

  const change = useCallback((url: string, question: string) => {
    setDraft({ url, question })
    setResult(null)
    setError(null)
  }, [])

  const ready = simulated || (live && hosts.length > 0)
  const runCheck = useCallback(async () => {
    if (!ready || !url.trim() || runningRef.current) return
    runningRef.current = true
    setError(null)
    setResult(null)
    setRunning(true)
    try {
      const trimmed = url.trim()
      const q = question.trim()
      const res = await fetch('/api/sandbox/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(q ? { url: trimmed, question: q } : { url: trimmed }),
      })
      const body = (await res.json().catch(() => null)) as (LinkResult & { error?: string }) | { error?: string } | null
      if (!res.ok) {
        throw new Error(
          body && 'error' in body && body.error
            ? body.error
            : `the checker didn’t answer (${res.status}). try again.`,
        )
      }
      const next = body as LinkResult
      if (!next || typeof next.status !== 'string') throw new Error('the checker returned an unreadable result.')
      setResult(next)
      setMode(next.mode)
      posthog.capture('link_check_completed', {
        status: next.status,
        mode: next.mode,
        http_status: next.httpStatus ?? null,
        has_question: q.length > 0,
      })
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      runningRef.current = false
      setRunning(false)
    }
  }, [ready, url, question])

  const meta = result ? STATUS_META[result.status] ?? null : null
  const MetaIcon = meta?.Icon ?? null
  const metaParts = result
    ? [
        result.domain,
        result.httpStatus != null ? `HTTP ${result.httpStatus}` : null,
        result.mode === 'luxor' ? `${result.durationMs}ms` : 'simulated check',
        result.runId ? `run ${result.runId}` : null,
      ].filter(Boolean)
    : []

  return (
        <details
          ref={labRef}
          id="sandbox"
          className="lab"
          onToggle={onToggle}
        >
          <summary className="lab-summary">
            <span className="lab-summary-text">
              <span className="lab-title">check a link before you text it</span>
              <span className="lab-sub">will your friends be able to open it?</span>
            </span>
            <span className="lab-summary-side">
              {live ? (
                <span className="lab-chip lab-chip-live">luxor sandbox</span>
              ) : (
                simulated && <span className="lab-chip lab-chip-sim">simulated run</span>
              )}
              <ChevronDown className="lab-chevron" size={16} aria-hidden />
            </span>
          </summary>

          <form className="lab-body" onSubmit={e => { e.preventDefault(); void runCheck() }}>
            <p className="lab-intro">
              text aurelia a public link and ask, “what time does booking close?”
              {live ? ' i’ll check what a guest can see without signing in.' : simulated && ' try the example pages here.'}
            </p>

            <div className="lab-fields">
              <label className="lab-field" htmlFor="lab-url">
                <span className="lab-label">public link</span>
                <input
                  id="lab-url"
                  className="lab-input"
                  name="url"
                  type="url"
                  maxLength={512}
                  required
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://…"
                  value={url}
                  disabled={running || !ready}
                  onChange={e => change(e.target.value, question)}
                />
              </label>

              <label className="lab-field" htmlFor="lab-question">
                <span className="lab-label">question for the page (optional)</span>
                <input
                  id="lab-question"
                  className="lab-input"
                  name="question"
                  type="text"
                  autoComplete="off"
                  placeholder="e.g. what time does booking close?"
                  value={question}
                  disabled={running || !ready}
                  maxLength={240}
                  onChange={e => change(url, e.target.value)}
                />
              </label>
            </div>

            {choices.length > 0 && <fieldset className="lab-examples">
              <legend className="lab-examples-legend">try an example</legend>
              <div className="lab-examples-row">
                {choices.map((example) => (
                  <button
                    key={example.url}
                    type="button"
                    className={`lab-example ${url === example.url ? 'lab-example-on' : ''}`}
                    aria-pressed={url === example.url}
                    disabled={running}
                    onClick={() => change(example.url, example.question)}
                  >
                    {example.label}
                  </button>
                ))}
              </div>
            </fieldset>}

            <div className="lab-actions">
              <button
                type="submit"
                className="btn btn-primary"
                disabled={!ready || running || !url.trim()}
                aria-busy={running}
              >
                {running ? 'checking…' : 'check link'}
              </button>
              {simulated && (
                <span className="lab-sim-note">
                  simulated check. only these three examples work offline. live checks use luxor sandbox.
                </span>
              )}
              {live && (
                <span className="lab-sim-note">
                  {hosts.length ? `live checks are limited to ${hosts.join(', ')}.` : 'no public sites are enabled for live checks yet.'}
                </span>
              )}
            </div>

            <div className="lab-result" role="status" aria-live="polite">
              {error && (
                <p className="lab-error" role="alert">
                  {error}
                </p>
              )}
              {result && !error && (
                <div className={`lab-outcome ${OUTCOME_CLS[result.status] ?? 'lab-outcome-neutral'}`}>
                  <p className="lab-outcome-line">
                    {meta && MetaIcon && (
                      <span className={`lab-status ${meta.cls}`}>
                        <MetaIcon size={14} aria-hidden />
                        {meta.label}
                      </span>
                    )}
                    <span className="lab-outcome-title">{result.title}</span>
                  </p>
                  <p className="lab-meta">{metaParts.join(' · ')}</p>
                  {result.answer !== result.quote && <p className="lab-answer">{result.answer}</p>}
                  {result.quote && <blockquote className="lab-quote">“{result.quote}”</blockquote>}
                </div>
              )}
            </div>
          </form>
        </details>
  )
}

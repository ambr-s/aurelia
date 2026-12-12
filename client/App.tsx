import { useCallback, useEffect, useState } from 'react'
import '@fontsource-variable/dm-sans/index.css'
import '@fontsource-variable/fraunces/full.css'
import type { Decision, Update } from '../shared/contract.ts'
import { localExtract } from '../shared/local-extract.ts'
import { decide, reply, update, VENUE } from './replay.ts'
import { freshReplay, loadReplay, saveReplay } from './replay-session.ts'
import DemoView from './View.tsx'
import { autoScenario, isSandboxHash } from './format.ts'
import posthog from './posthog.ts'
import './aurelia.css'

const REPLY_DELAY_MS = 1700

export default function App() {
  const [view, setView] = useState(loadReplay)
  const [epoch, setEpoch] = useState(0)
  const [sandbox, setSandbox] = useState(() => isSandboxHash(window.location.hash))
  const [autoLeft, setAutoLeft] = useState<number | null>(() =>
    !sandbox && view.status === 'ready' && view.evidence.length === 3 ? 4 : null,
  )
  const line = document.querySelector<HTMLMetaElement>('meta[name="aurelia-line"]')?.content ?? null

  useEffect(() => saveReplay(view), [view])

  useEffect(() => {
    const openFromHash = () => {
      const h = window.location.hash
      setSandbox(isSandboxHash(h))
      if (isSandboxHash(h)) setAutoLeft(null)
      if (!/^#(gmail|google)(-error)?$/.test(h)) return
      setAutoLeft(null)
      window.location.replace(`/google.html#${h.endsWith('-error') ? 'error' : 'connected'}`)
    }
    openFromHash()
    window.addEventListener('hashchange', openFromHash)
    return () => window.removeEventListener('hashchange', openFromHash)
  }, [])

  const runUpdate = useCallback((input: Update) => {
    setAutoLeft(null)
    const facts = localExtract(input.text, { time: view.time, venue: VENUE, source: 'email' })
    const next = update(view, input, facts, Date.now())
    setView(next)
    posthog.capture('schedule_change_submitted', {
      acknowledged_count: input.acknowledged.length,
      resulting_status: next.status,
      proposal_created: next.proposal != null,
      revision: next.revision,
    })
  }, [view])

  useEffect(() => {
    if (autoLeft == null || isSandboxHash(window.location.hash)) return
    if (autoLeft === 0) {
      runUpdate(autoScenario())
      return
    }
    const timer = setTimeout(() => setAutoLeft(autoLeft - 1), 1000)
    return () => clearTimeout(timer)
  }, [autoLeft, runUpdate])

  function onDecision(input: Decision) {
    const next = decide(view, input, Date.now())
    setView(next)
    posthog.capture('proposal_decision_made', { action: input.action, resulting_status: next.status })
  }

  // Resume an outstanding reply after a refresh. A reset or correction
  // cancels the timer, and even an already queued callback can't replace it.
  useEffect(() => {
    const { lastApprovalId: id, lastApprovalAt: at } = view
    if (view.status !== 'sent' || !id || at == null) return
    const remaining = REPLY_DELAY_MS - Math.max(0, Date.now() - at)
    const timer = setTimeout(() => {
      const next = reply(view, id, Date.now())
      setView(current => current === view ? next : current)
      posthog.capture('simulated_reply_received', { resulting_status: next.status })
    }, Math.max(0, remaining))
    return () => clearTimeout(timer)
  }, [view])

  function onReset() {
    setAutoLeft(null)
    setView(freshReplay())
    setEpoch(n => n + 1)
    posthog.capture('demo_reset')
  }

  return (
    <DemoView
      sandbox={sandbox}
      line={line}
      replayKey={epoch}
      view={view}
      autoSecondsLeft={autoLeft}
      onRunUpdate={runUpdate}
      onDecision={onDecision}
      onReset={onReset}
      onAutoRunNow={() => runUpdate(autoScenario())}
      onAutoCancel={() => setAutoLeft(null)}
    />
  )
}

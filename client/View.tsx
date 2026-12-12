import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject, type SyntheticEvent } from 'react'
import {
  ArrowDown,
  ArrowRight,
  Check,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  CircleSlash,
  Clock3,
  Copy,
  Mail,
  MessageCircle,
  Pencil,
  Phone,
  RotateCcw,
  Send,
  Smartphone,
  Sparkles,
  X,
} from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import type { Decision, Evidence, Name, Person, Replay, Turn, Update } from '../shared/contract.ts'
import Services from './Services.tsx'
import Computer from './Computer.tsx'
import Examples from './Examples.tsx'
import { Avatar, Mark, Restaurant } from './Art.tsx'
import {
  authorName,
  autoScenario,
  formatWhen,
  initialPanelText,
  NAMES,
  recipientNames,
  scenarioAckTime,
  scenarioFor,
  scenarioUnrelated,
  smsHref,
  smsNumber,
  timeAgo,
} from './format.ts'

const LinkCheck = lazy(() => import('./RuleLab.tsx'))

interface ViewProps {
  view: Replay
  line: string | null
  sandbox: boolean
  replayKey: number
  autoSecondsLeft: number | null
  onRunUpdate: (update: Update) => void
  onDecision: (decision: Decision) => void
  onReset: () => void
  onAutoRunNow: () => void
  onAutoCancel: () => void
}

const STATUS_ICON: Record<Replay['status'], typeof CircleCheck> = {
  ready: Clock3,
  proposed: Sparkles,
  declined: CircleSlash,
  sent: Send,
  confirmed: CircleCheck,
  quiet: CircleCheck,
  uncertain: CircleAlert,
}

/** Phones hand sms: straight to Messages; everything else gets the QR dialog. */
const SMS_QUERY = '(pointer: coarse) and (hover: none)'

function subscribeSmsQuery(onChange: () => void): () => void {
  const mq = window.matchMedia(SMS_QUERY)
  mq.addEventListener('change', onChange)
  return () => mq.removeEventListener('change', onChange)
}

/** True when this device can open an sms: link natively (phones). */
export function useCanSms(): boolean {
  return useSyncExternalStore(
    subscribeSmsQuery,
    () => window.matchMedia(SMS_QUERY).matches,
    () => false,
  )
}

/** Copy with the async clipboard API, falling back to execCommand. */
async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    return
  } catch {
    /* insecure context or denied permission — try the legacy path */
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  try {
    document.execCommand('copy')
  } catch {
    /* nothing more we can do — the number stays selectable */
  }
  ta.remove()
}

const TRY_STEPS = [
  'just text aurelia. no setup word needed.',
  'try “remind me to check the oven in 10 minutes”.',
  'it asks before it sends anything to anyone else.',
  'text stop to opt out.',
] as const

/**
 * The "Try by text" dialog. With a configured line it shows a locally
 * rendered QR for the exact sms: link (a natural first text prefilled — no
 * magic word), the readable number with copy feedback, the real sms: link
 * and the solo trial steps. Without a line it keeps the honest unavailable
 * copy plus the same steps.
 */
function TextDialog({
  line,
  href,
  dialog,
}: {
  line: string | null
  href: string | null
  dialog: RefObject<HTMLDialogElement | null>
}) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    [],
  )

  const number = line ? smsNumber(line) : null

  const onCopy = async () => {
    if (!number) return
    await copyText(number)
    setCopied(true)
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => setCopied(false), 2000)
  }

  return (
    <dialog
      className="dialog"
      ref={dialog}
      aria-labelledby="text-title"
      onClick={(event) => {
        if (event.target === dialog.current) dialog.current?.close()
      }}
    >
      <div>
        <button
          className="dialog-close"
          aria-label="Close"
          onClick={() => dialog.current?.close()}
        >
          <X size={16} />
        </button>
        <h2 className="dialog-title" id="text-title">
          try by text
        </h2>
        {href && number ? (
          <>
            <p className="dialog-body">
              scan with your phone’s camera, or text the number directly — the
              message is already written for you.
            </p>
            <div className="dialog-qr">
              <QRCodeSVG
                value={href}
                size={148}
                level="M"
                title="QR code that opens a text to aurelia"
              />
            </div>
            <div className="dialog-line">
              <Phone size={14} aria-hidden />
              <code>{number}</code>
              <button
                type="button"
                className="btn btn-ghost btn-sm dialog-copy"
                onClick={() => void onCopy()}
              >
                {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                {copied ? 'copied' : 'copy number'}
              </button>
            </div>
            <span className="visually-hidden" role="status">
              {copied ? 'number copied.' : ''}
            </span>
            <p className="dialog-alt">
              <Smartphone size={13} aria-hidden />
              <span>
                on a phone you can{' '}
                <a className="dialog-link" href={href}>
                  open messages with the text
                </a>{' '}
                instead.
              </span>
            </p>
          </>
        ) : (
          <>
            <p className="dialog-body">
              the live line isn’t connected yet. you can still explore the
              examples or try the dinner demo here.
            </p>
            <p className="dialog-body dialog-dim">
              when texting is available, here’s how to get started:
            </p>
          </>
        )}
        <ol className="dialog-steps">
          {TRY_STEPS.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        <button
          className="btn btn-primary dialog-cta"
          onClick={() => dialog.current?.close()}
        >
          back to aurelia
        </button>
      </div>
    </dialog>
  )
}

type TextAction = { sms: string | null; openDialog: () => void }

function TryText({ sms, openDialog, primary }: TextAction & { primary?: boolean }) {
  const label = <><MessageCircle size={primary ? 19 : 16} aria-hidden />try by text</>
  const className = primary ? 'btn btn-primary intro-text' : 'btn btn-ghost btn-text'
  return sms ? (
    <a className={className} href={sms}>{label}</a>
  ) : (
    <button type="button" className={className} onClick={openDialog} aria-haspopup="dialog">
      {label}
    </button>
  )
}

function TopBar({ text }: { text: TextAction }) {
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <a className="brand" href="#" aria-label="aurelia — back to top">
          <Mark className="brand-mark" />
          <span className="brand-word">aurelia</span>
        </a>
        <nav className="topbar-actions" aria-label="Main">
          <TryText {...text} />
        </nav>
      </div>
    </header>
  )
}

function Intro({ text }: { text: TextAction }) {
  return (
    <div className="intro home-width">
      <div className="intro-copy">
        <h1>
          the AI that<br />texts you <span>first.
            <svg viewBox="0 0 160 16" aria-hidden>
              <path d="M2 11Q63-4 155 5L149 8Q76 4 6 15Z" />
              <path d="M48 12Q107 5 160 10Q109 9 48 14Z" />
            </svg>
          </span>
        </h1>
        <p>
          aurelia is the assistant you don’t need to prompt, message, or remember. it learns over time and proactively gets things done for you.
        </p>
        <div className="intro-actions">
          <TryText {...text} primary />
          <a className="intro-demo" href="#demo">
            try the demo <ArrowDown size={17} aria-hidden />
          </a>
        </div>
      </div>
      <Examples />
    </div>
  )
}

function hhmmToMin(t: string): number {
  const [h, m] = t.split(':').map(Number)
  return h * 60 + m
}

function Vignette({ view }: { view: Replay }) {
  const prev = view.previous
  const paused = view.paused
  const moved = !paused && prev != null && hhmmToMin(view.time) !== hhmmToMin(prev)
  return (
    <div className="v-grid">
      <div className="v-main">
        <span className="scenario-chip">scenario replay</span>
        <h2 className="v-title" id="demo-title">dinner at olive</h2>
        <div className="v-time">
          {paused ? (
            <span className="v-clock v-paused">
              <CircleSlash size={15} aria-hidden />
              booking paused
            </span>
          ) : (
            <>
              <span className="v-clock">
                <Clock3 size={15} aria-hidden />
                tonight {!moved && view.time}
              </span>
              {prev && moved && (
                <span className="v-move">
                  <s>{prev}</s>
                  <ArrowRight size={14} aria-hidden />
                  <strong>{view.time}</strong>
                </span>
              )}
            </>
          )}
        </div>
      </div>
      <Restaurant className="v-art" />
    </div>
  )
}

function ProposalCard({ view, onDecision }: Pick<ViewProps, 'view' | 'onDecision'>) {
  const proposal = view.proposal!
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(proposal.draft)
  const [whyOpen, setWhyOpen] = useState(false)
  const taRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (editing) taRef.current?.focus()
  }, [editing])

  const recipients = recipientNames(view).toLowerCase()

  const saveEdit = () => {
    const text = draft.trim()
    if (!text || text === proposal.draft) {
      setEditing(false)
      return
    }
    onDecision({ action: 'edit', id: proposal.id, draft: text })
  }

  return (
    <article className="card proposal" aria-label="Assistant proposal">
      <div className="prop-head">
        <span className="prop-avatar" aria-hidden>
          <Mark className="prop-mark" />
        </span>
        <div className="prop-headtext">
          <span className="prop-from">aurelia</span>
        </div>
      </div>

      <p className="prop-q">{proposal.message.toLowerCase()}</p>
      {view.note && !view.note.endsWith(proposal.message) && <p className="prop-note">{view.note.toLowerCase()}</p>}

      <div className="draft-box">
        <div className="draft-head">
          <span className="draft-to">
            {proposal.recipients.map(name => <Avatar key={name} name={name} className="draft-avatar" />)}
            draft to {recipients || 'them'}
          </span>
          {!editing && (
            <button
              type="button"
              className="draft-edit"
              onClick={() => { setDraft(proposal.draft); setEditing(true) }}
              aria-label="Edit the message draft"
            >
              <Pencil size={12} aria-hidden />
              edit
            </button>
          )}
        </div>
        {editing ? (
          <>
            <textarea
              ref={taRef}
              className="draft-input"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={3}
              maxLength={500}
              aria-label="Message draft"
            />
            <div className="draft-actions">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setEditing(false)}
              >
                cancel
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={saveEdit}
                disabled={!draft.trim()}
              >
                save draft
              </button>
            </div>
          </>
        ) : (
          <p className="draft-text">{proposal.draft}</p>
        )}
      </div>

      <div className="prop-actions">
        <button
          type="button"
          className="btn btn-primary btn-yes"
          onClick={() => onDecision({ action: 'yes', id: proposal.id })}
          disabled={editing}
        >
          <Check size={16} aria-hidden />
          text {recipients || 'them'}
        </button>
        <button
          type="button"
          className="btn btn-quiet"
          onClick={() => onDecision({ action: 'no', id: proposal.id })}
          disabled={editing}
        >
          <X size={15} aria-hidden />
          dismiss
        </button>
        <span className="badge badge-sim" title="simulated delivery — no real messages are sent">
          simulated delivery
        </span>
      </div>

      <div className="prop-meta">
        <button
          type="button"
          className="why-btn"
          onClick={() => setWhyOpen((o) => !o)}
          aria-expanded={whyOpen}
        >
          <ChevronDown size={13} aria-hidden className={whyOpen ? 'chev open' : 'chev'} />
          why? {proposal.evidenceIds.length} source{proposal.evidenceIds.length === 1 ? '' : 's'}
        </button>
      </div>

      {whyOpen && <WhyPanel view={view} />}
    </article>
  )
}

function WhyPanel({ view }: { view: Replay }) {
  const ids = new Set(view.proposal?.evidenceIds ?? [])
  const items = view.evidence.filter((e) => ids.has(e.id))
  return (
    <div className="why-panel">
      <p className="why-lead">the booking and replies, newest first.</p>
      <ul className="why-list">
        {[...items].reverse().map((e) => (
          <WhyRow key={e.id} e={e} />
        ))}
      </ul>
    </div>
  )
}

function WhyRow({ e }: { e: Evidence }) {
  const who = authorName(e.author)
  return (
    <li className="why-row">
      <span className="ev-avatar" aria-hidden>
        {who ? <Avatar name={who} /> : <Mail size={13} />}
      </span>
      <div className="why-body">
        <div className="why-meta">
          <strong>{e.author === 'update' ? 'booking update' : e.author.toLowerCase()}</strong>
          <time dateTime={new Date(e.at).toISOString()}>{formatWhen(e.at)}</time>
        </div>
        <blockquote className="why-quote">“{e.text}”</blockquote>
      </div>
    </li>
  )
}

function StatusCard({ view }: { view: Replay }) {
  const Icon = STATUS_ICON[view.status] ?? Clock3
  const paused = view.paused
  return (
    <article className={`card status status-${view.status}`}>
      <div className="status-icon">
        <Icon size={18} aria-hidden />
      </div>
      <div className="status-body">
        <p className="status-note">{view.note.toLowerCase()}</p>
        <div className="status-chips">
          {paused && (
            <span className="badge badge-paused">booking paused</span>
          )}
          {view.status === 'sent' && view.lastApprovalId && (
            <span className="pending-chip" role="status">
              waiting for reply…
            </span>
          )}
          {!paused &&
            view.people
              .filter((p) => p.sent || p.delivered || p.confirmed)
              .map((p) => (
                <PersonChip
                  key={p.name}
                  person={p}
                  time={view.time}
                />
              ))}
        </div>
        {!paused && view.lastDraft && view.status !== 'sent' && (
          <p className="sent-draft">sent to {view.lastRecipients?.join(' and ').toLowerCase()}: “{view.lastDraft}”</p>
        )}
      </div>
    </article>
  )
}

function PersonChip({ person, time }: { person: Person; time: string }) {
  const confirmedNow = person.confirmed === time
  const state = confirmedNow
    ? `confirmed ${time}`
    : person.delivered === time
      ? 'delivered · simulated'
      : person.sent === time
        ? 'sent · simulated'
        : person.confirmed
          ? `last confirmed ${person.confirmed}`
          : ''
  if (!state) return null
  return (
    <span className={`person-chip ${confirmedNow ? 'is-confirmed' : 'is-sent'}`}>
      {person.name.toLowerCase()} · {state}
    </span>
  )
}

function EvidenceStream({ view, onAutoCancel, onRunUpdate }: Pick<ViewProps, 'view' | 'onAutoCancel' | 'onRunUpdate'>) {
  const [open, setOpen] = useState(false)

  return (
    <section className="evidence" id="evidence" aria-label="Source evidence">
      <div className="ev-head">
        <h2 className="ev-title">plan history</h2>
        <button
          type="button"
          className="btn btn-ghost btn-sm ev-toggle"
          onClick={() => { onAutoCancel(); setOpen(!open) }}
          aria-expanded={open}
        >
          <Pencil size={12} aria-hidden />
          change update
        </button>
      </div>

      {open && (
        <ChangePanel
          view={view}
          onRun={(text, ack) => {
            setOpen(false)
            onRunUpdate({ text, acknowledged: ack })
          }}
          onCancel={() => setOpen(false)}
        />
      )}

      <ul className="ev-list">
        {[...view.evidence].reverse().map((e) => {
          const who = authorName(e.author)
          return (
            <li key={e.id} className="ev-row">
              <span className="ev-avatar" aria-hidden>
                {who ? <Avatar name={who} /> : <Mail size={13} />}
              </span>
              <div className="ev-main">
                <div className="ev-meta">
                  <strong>{e.author === 'update' ? 'booking update' : e.author.toLowerCase()}</strong>
                  <time dateTime={new Date(e.at).toISOString()}>{timeAgo(e.at)}</time>
                </div>
                <p className="ev-text">{e.text}</p>
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function ChangePanel({
  view,
  onRun,
  onCancel,
}: {
  view: Replay
  onRun: (text: string, acknowledged: Name[]) => void
  onCancel: () => void
}) {
  const [text, setText] = useState(() => initialPanelText(view))
  const [ack, setAck] = useState<Name[]>(['Jo'])
  const [timeVal, setTimeVal] = useState(() => scenarioAckTime(text) ?? '')
  const taRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    taRef.current?.focus()
  }, [])

  /** Fill the textarea + acknowledgements from a labelled scenario. */
  const pickScenario = (s: { text: string; acknowledged: Name[] } | null) => {
    if (!s) return
    setAck(s.acknowledged)
    setText(s.text)
    // Keep the time picker in sync with whatever the scenario encodes.
    const t = scenarioAckTime(s.text)
    setTimeVal(t ?? '')
  }

  const pickTime = (t: string) => {
    setTimeVal(t)
    const s = scenarioFor(t, ack)
    if (s) {
      setText(s.text)
      setAck(s.acknowledged)
    }
  }

  return (
    <div className="change-panel" role="group" aria-label="Change the update">
      <div className="cp-row">
        <span className="cp-label" id="cp-text-label">
          update text
        </span>
        <div className="cp-presets" role="group" aria-label="Quick scenarios">
          <button
            type="button"
            className="preset"
            onClick={() => pickScenario(autoScenario())}
          >
            booking email (18:30)
          </button>
          <button
            type="button"
            className="preset"
            onClick={() => pickScenario(scenarioUnrelated())}
          >
            train update (unrelated)
          </button>
          <button type="button" className="preset" onClick={() => pickTime('20:15')}>
            move to 20:15
          </button>
        </div>
      </div>
      <div className="cp-row cp-time">
        <label className="cp-label" htmlFor="cp-time-input">
          revised time
        </label>
        <input
          id="cp-time-input"
          type="time"
          className="cp-time-input"
          value={timeVal}
          onChange={(e) => pickTime(e.target.value)}
        />
        <span className="cp-hint">pick a time or edit the message below.</span>
      </div>
      <textarea
        id="cp-text"
        ref={taRef}
        className="cp-text"
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          setTimeVal(scenarioAckTime(e.target.value) ?? '')
        }}
        rows={3}
        maxLength={1200}
        aria-labelledby="cp-text-label"
        placeholder="paste a booking update or write your own…"
      />
      <div className="cp-row cp-acks">
        <span className="cp-label" id="cp-ack-label">
          already knows the new time
        </span>
        <div className="ack-group" role="group" aria-labelledby="cp-ack-label">
          {NAMES.map((n) => (
            <label key={n} className={`ack-check ${ack.includes(n) ? 'is-on' : ''}`}>
              <input
                type="checkbox"
                checked={ack.includes(n)}
                onChange={() =>
                  setAck((a) => (a.includes(n) ? a.filter((x) => x !== n) : [...a, n]))
                }
              />
              <Avatar name={n} className="ack-avatar" />
              {n.toLowerCase()}
            </label>
          ))}
        </div>
        <span className="cp-hint">each person you select sends a separate reply in the replay.</span>
      </div>
      <div className="cp-actions">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => onRun(text.trim(), ack)}
          disabled={!text.trim()}
        >
          run update
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
          cancel
        </button>
      </div>
    </div>
  )
}

function AutoBanner({
  secondsLeft,
  onRunNow,
  onCancel,
}: {
  secondsLeft: number
  onRunNow: () => void
  onCancel: () => void
}) {
  return (
    <div className="auto-banner" role="status">
      <span className="auto-text">
        <Sparkles size={13} aria-hidden />
        <span>
          new booking email. replay starts <span aria-hidden>in {secondsLeft}s.</span>
          <span className="visually-hidden">shortly.</span>
        </span>
      </span>
      <span className="auto-actions">
        <button type="button" className="auto-link" onClick={onRunNow}>
          run now
        </button>
        <button type="button" className="auto-link auto-cancel" onClick={onCancel}>
          cancel
        </button>
      </span>
    </div>
  )
}

/** Live conversation log — fetched lazily, polled only while expanded. */
function TurnsFooter() {
  const [open, setOpen] = useState(false)
  const [turns, setTurns] = useState<Turn[] | null>(null)
  const [failed, setFailed] = useState(false)

  const fetchLog = useCallback(async () => {
    try {
      const r = await fetch('/api/turns')
      if (!r.ok) throw new Error(String(r.status))
      const b = (await r.json()) as { turns?: Turn[] }
      setTurns(b.turns ?? [])
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    void fetchLog()
    const t = setInterval(() => void fetchLog(), 5000)
    return () => clearInterval(t)
  }, [open, fetchLog])

  const onToggle = (e: SyntheticEvent<HTMLDetailsElement>) => {
    setOpen(e.currentTarget.open)
  }

  return (
    <details className="foot-log" onToggle={onToggle}>
      <summary className="foot-log-summary">
        live text activity{turns ? ` (${turns.length})` : ''}
      </summary>
      {open && (
        <div className="foot-log-body">
          {failed && <p className="foot-log-empty">log unavailable right now.</p>}
          {!failed && turns == null && <p className="foot-log-empty">loading…</p>}
          {!failed && turns != null && turns.length === 0 && (
            <p className="foot-log-empty">no live texts yet. replay messages stay in your own plan history.</p>
          )}
          {!failed && turns != null && turns.length > 0 && (
            <ul className="foot-log-list">
              {[...turns].reverse().map((t, i) => (
                <li key={i} className="foot-log-row">
                  <span className="turn-dir" aria-hidden>
                    {t.direction === 'in' ? '←' : '→'}
                  </span>
                  <span className="foot-log-text">{t.summary}</span>
                  <span className="turn-at">{formatWhen(t.at)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </details>
  )
}

export default function DemoView(props: ViewProps) {
  const { view, line, autoSecondsLeft } = props
  const hasProposal = view.status === 'proposed' && view.proposal != null
  const [command, setCommand] = useState<string>()
  const sms = smsHref(line)
  const canSms = useCanSms()
  const showText = (body?: string) => {
    setCommand(body)
    dialog.current?.showModal()
  }
  const dialog = useRef<HTMLDialogElement>(null)
  const text = {
    sms: canSms ? sms : null,
    openDialog: () => showText(),
  }

  // A shared #demo URL can arrive before React mounts the section.
  useEffect(() => {
    if (window.location.hash === '#demo') document.getElementById('demo')?.scrollIntoView()
  }, [])

  return (
    <div className="page">
      <TopBar text={text} />
      <TextDialog line={line} href={smsHref(line, command)} dialog={dialog} />
      <main>
        <Intro text={text} />
        <section id="demo" className="ph-no-capture ph-mask" aria-labelledby="demo-title" tabIndex={-1}>
          <div className="home-width dinner-demo">
            <div className="demo-intro">
              <Vignette view={view} />
              <p>dinner moved up an hour. see who needs a heads-up, then edit or approve the text.</p>
              <button
                type="button"
                className="reset-demo"
                onClick={props.onReset}
                aria-label="Reset the demo to the original plan"
              >
                <RotateCcw size={15} aria-hidden /> reset the demo
              </button>
            </div>
            <div className="demo-replay">
              {autoSecondsLeft != null && !hasProposal && (
                <AutoBanner
                  secondsLeft={autoSecondsLeft}
                  onRunNow={props.onAutoRunNow}
                  onCancel={props.onAutoCancel}
                />
              )}
              {view.status === 'ready' && autoSecondsLeft == null && (
                <button type="button" className="btn btn-primary run-example" onClick={props.onAutoRunNow}>
                  <Mail size={16} aria-hidden /> replay booking change
                </button>
              )}
              <div aria-live="polite">
                {hasProposal ? (
                  <ProposalCard
                    key={view.proposal!.id}
                    view={view}
                    onDecision={props.onDecision}
                  />
                ) : (
                  <StatusCard view={view} />
                )}
              </div>
              <EvidenceStream
                key={props.replayKey}
                view={view}
                onAutoCancel={props.onAutoCancel}
                onRunUpdate={props.onRunUpdate}
              />
            </div>
          </div>
        </section>
        <Computer />
        <Services line={canSms ? line : null} showText={showText} />
        <div className="column">
          {props.sandbox && <Suspense fallback={null}><LinkCheck /></Suspense>}
          <TurnsFooter />
          <footer className="foot">
            <span className="foot-sim">
              <MessageCircle size={12} aria-hidden />
              simulated delivery. this replay never sends real texts.
            </span>
            {line ? (
              <span className="foot-line">text line: {line}</span>
            ) : (
              <span className="foot-line foot-line-dim">no live text line configured yet</span>
            )}
          </footer>
        </div>
      </main>
    </div>
  )
}

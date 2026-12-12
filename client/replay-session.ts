import * as z from 'zod/mini'
import { MAX_APPLIED_CHANGES, MAX_EVIDENCE, newReplay, recipientsNeeded, type ReplayState } from './replay.ts'

// The current tab owns its copy. Ignore corrupt or incompatible snapshots,
// and never take live configuration (such as the SMS number) from storage.
const key = 'aurelia.replay.v1'
const name = z.enum(['Sam', 'Jo'])
const time = z.string().check(z.regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/))
const clock = z.nullable(time)
const timestamp = z.int().check(z.minimum(0), z.maximum(8_640_000_000_000_000))
const draft = z.string().check(z.minLength(1), z.maxLength(500))
const recipients = z.array(name).check(z.minLength(1), z.maxLength(2))
const snapshot = z.object({
  revision: z.int(), time, previous: clock, timezone: z.string(), paused: z.optional(z.boolean()),
  status: z.enum(['ready', 'proposed', 'declined', 'sent', 'confirmed', 'quiet', 'uncertain']),
  note: z.string(), timeSourceId: z.string(),
  people: z.array(z.object({
    name, optedIn: z.boolean(), confirmed: clock, sent: clock, delivered: clock,
  })).check(z.length(2)),
  evidence: z.array(z.object({
    id: z.string(), author: z.string(), via: z.enum(['email', 'text']), text: z.string(), at: timestamp,
  })).check(z.maxLength(MAX_EVIDENCE)),
  appliedChanges: z.array(z.string()).check(z.maxLength(MAX_APPLIED_CHANGES)),
  proposal: z.nullable(z.object({
    id: z.string(), revision: z.int(), recipients, draft, message: z.string(), evidenceIds: z.array(z.string()),
  })),
  lastDraft: z.optional(draft), lastRecipients: z.optional(recipients),
  lastApprovalId: z.nullable(z.string()), lastApprovalAt: z.nullable(timestamp),
})

export function freshReplay(): ReplayState {
  return newReplay(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', Date.now())
}

export function loadReplay(): ReplayState {
  try {
    const raw = sessionStorage.getItem(key)
    if (raw && raw.length <= 64_000) {
      const view = snapshot.parse(JSON.parse(raw))
      const p = view.proposal
      if ((view.status === 'proposed') !== !!p || (p && (view.paused || p.revision !== view.revision ||
          p.recipients.join() !== recipientsNeeded(view).join()))) return freshReplay()
      if (view.status === 'sent' && (!view.lastApprovalId || view.lastApprovalAt == null ||
          !view.lastDraft || !view.lastRecipients)) return freshReplay()
      return view
    }
  } catch { /* Storage can be blocked, full or contain an older format. */ }
  return freshReplay()
}

export function saveReplay(view: ReplayState) {
  try {
    if (view.status === 'ready' && view.evidence.length === 3) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, JSON.stringify(view))
  } catch {
    // A failed write must not leave an older draft ready to restore.
    try { sessionStorage.removeItem(key) } catch { /* In-memory replay still works. */ }
  }
}

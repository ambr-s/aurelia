// Owner-only commitment follow-up ("I'll send Jo the slides by five").
//
// Pure reducer, no IO and no plan dependency. The durable worker owns
// scheduling; this module decides what a piece of owner text means and what
// should happen next:
//
//   followupCommand(text) — conservative classifier for one owner message
//   followup(current, command, now, timezone) — pure state transition
//
// Lifecycle: a fresh promise gets a fresh random id and one proactive nudge
// scheduled ~10 minutes before the 17:00 (plan-zone) deadline — never after
// the deadline, never in quiet hours. 'fire' emits the nudge prompt exactly
// once (id retained, prompted flag set), and only once the nudge is due.
// 'done' or expiry clears the state. 'draft' hands the owner a copyable text
// only: nothing is ever delivered externally and we never claim the slides
// were sent. The deadline is always TODAY at 17:00 plan-zone; a promise made
// at or after 17:00 gets a short clarification instead of a schedule.

import { DateTime } from 'luxon'
import { randomBytes } from 'node:crypto'

export type Followup = {
  id: string
  dueAt: number // ms epoch, in absolute time
  nudgeAt?: number // when the one proactive nudge should fire
  prompted?: boolean // set once the nudge prompt has been emitted
}

export type FollowupCommand = 'promise' | 'done' | 'draft'
export type FollowupResult = { state?: Followup; message?: string; scheduleAt?: number }

const PROMPT = 'You said you’d send Jo the slides by five. Shall I draft the message? Reply DRAFT SLIDES.'
const DRAFT = 'Here’s a draft you can copy:\n\nHi Jo — here are the slides I promised. Happy to walk you through them if useful.'
const TOO_LATE = 'It’s already at or past five, so I can’t nudge you before the deadline today. Tell me again tomorrow morning?'

// Whole-message, anchored positive phrases only. No third parties, no other
// recipients, no negation, nothing extra before or after (trailing . or ! ok).
const PROMISE_RE = /^i(?:’|')?ll send jo the slides by (?:five|5(?::00)?\s?(?:pm)?|17:00)[.!]*$/i
const DONE_RES = [
  /^i sent jo the slides[.!]*$/i,
  /^sent the slides[.!]*$/i,
  /^slides sent[.!]*$/i,
]

const freshId = (): string => `fu_${randomBytes(6).toString('hex')}`

/** Conservative classifier. Unknown text, questions and quoted material are null. */
export function followupCommand(text: string): FollowupCommand | null {
  const t = text.trim()
  if (!t) return null
  // Never treat quoted/forwarded material as an owner commitment.
  if (t.startsWith('>')) return null
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) return null
  // Questions are never commands.
  if (t.includes('?')) return null
  // Exact owner opt-in keyword. Never YES or any paraphrase.
  if (t === 'DRAFT SLIDES') return 'draft'
  if (DONE_RES.some((re) => re.test(t))) return 'done'
  if (PROMISE_RE.test(t)) return 'promise'
  return null
}

/** One nudge ~10m before the deadline, always strictly before it. */
function nudgeTime(dueAt: number, now: number): number {
  const tenBefore = dueAt - 10 * 60_000
  if (tenBefore > now) return tenBefore
  return now // nearer deadline: fire immediately, still before 5
}

export function followup(
  current: Followup | undefined,
  command: FollowupCommand | 'fire',
  now: number,
  timezone: string,
): FollowupResult {
  // Expiry clears state regardless of command.
  if (current && current.dueAt <= now) current = undefined

  switch (command) {
    case 'promise': {
      // Deadline is TODAY at 17:00 in the plan zone. At or after 17:00 we do
      // not roll to tomorrow: clarify instead, with no state and no schedule.
      const dueAt = DateTime.fromMillis(now, { zone: timezone })
        .set({ hour: 17, minute: 0, second: 0, millisecond: 0 })
        .toMillis()
      if (dueAt <= now) return { message: TOO_LATE }
      const state: Followup = { id: freshId(), dueAt, nudgeAt: nudgeTime(dueAt, now) }
      return { state, scheduleAt: state.nudgeAt, message: 'Noted — you’ll send Jo the slides by five. I’ll check in just before.' }
    }
    case 'done': {
      if (!current) return {}
      return { state: undefined, message: 'Great — marking the slides as sent. Nudge cancelled.' }
    }
    case 'draft': {
      if (!current) return {}
      return { state: current, message: DRAFT }
    }
    case 'fire': {
      if (!current) return {}
      if (current.nudgeAt !== undefined && now < current.nudgeAt) return { state: current } // not due yet: silent no-op
      if (current.prompted) return { state: current } // exactly one proactive nudge
      const state: Followup = { ...current, prompted: true } // id retained
      return { state, message: PROMPT }
    }
  }
}

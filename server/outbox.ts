import { createHash } from 'node:crypto'
import type { Effect } from './live.ts'
import type { Tx } from './store.ts'

const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex')

export type OwnerGate = {
  previewId?: string
  reminderId?: string
  gmailId?: string
  googleConnectionId?: string
  googleInvite?: string
  handoff?: string
}
export type OutPayload = OwnerGate & {
  planId: string | null // null for plan-less help replies
  to: string // recipient phone (identity binding + STOP gate)
  chatId: string
  text: string
  key: string // deterministic provider idempotency key
  revision?: number
  approvalId?: string
  noticeId?: string
  followupId?: string
  counted: boolean // count('live.completed') once accepted by the provider
  summary: string // sanitized mirror summary on success, '' for none
}

export type SendEffect = Extract<Effect, { type: 'send' }>

// The idempotency key is a pure function of (plan, triggering action,
// recipient, text): identical across retries, restarts and redeliveries of
// the same triggering action, but unique per action. Approved sends are
// discriminated by their approvalId (already unique per approval); every
// other send (welcome/ack/help/check-in/…) is discriminated by the id of
// the job whose input triggered it — otherwise identical texts caused by
// later, distinct commands (a repeated START, a re-enrolled guest) would
// collapse onto the first key and be suppressed.
const outKey = (planId: string | null, s: SendEffect, actionId: string): string =>
  `act:${sha256hex(
    `${planId ?? ''}|${s.approvalId ?? ''}|${s.revision ?? ''}|${actionId}|${s.to}|${s.text}`,
  ).slice(0, 48)}`

export const enqueueOut = async (
  tx: Tx,
  planId: string | null,
  chatId: string,
  s: SendEffect,
  counted: boolean,
  summary: string,
  now: number,
  actionId: string,
  noticeId?: string,
  ownerGate?: OwnerGate,
): Promise<void> => {
  const key = outKey(planId, s, actionId)
  const payload: OutPayload = {
    ...ownerGate,
    planId,
    to: s.to,
    chatId,
    text: s.text,
    key,
    counted,
    summary,
  }
  if (s.revision !== undefined) payload.revision = s.revision
  if (s.approvalId !== undefined) payload.approvalId = s.approvalId
  if (s.followupId) payload.followupId = s.followupId
  if (noticeId) payload.noticeId = noticeId
  // deterministic id: a replayed transaction re-enqueues the same job, which
  // the store dedups by id — the send can never be duplicated this way
  await tx.enqueue({ id: `out_${sha256hex(key).slice(0, 32)}`, kind: 'out', payload, runAt: now })
}

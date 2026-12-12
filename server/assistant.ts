import { DateTime } from 'luxon'
import { greetless, understand, type Context, type Intent } from './conversation.ts'
import { followupCommand } from './followup.ts'
import { disconnectGmail, googleAccount, googleConfigured } from './gmail.ts'
import { clearPreview, CONNECT_TEXT, GOOGLE_UNAVAILABLE, googleDecision, googleRequest } from './google-consent.ts'
import { ServiceError } from './inference.ts'
import { checkLink } from './lab.ts'
import { newId, type Plan } from './live.ts'
import type { Store, Tx } from './store.ts'

type Reminder = {
  id: string; kind: 'remind' | 'promise'; title: string; dueAt: number; fireAt: number; createdAt: number
}
export type Personal = {
  reminders?: Reminder[]
  previous?: string
  previousAt?: number
  name?: string
  history?: { user: string; assistant: string; at: number }[]
  introPending?: boolean
  offerGoogle?: boolean
}
export type Think = (text: string, context: Context) => Promise<Intent>
export const offlineThink: Think = (text, context) => understand(text, context, null)
export type OwnerTurn =
  | { kind: 'reply'; text: string; previewId?: string; remember?: boolean; clarify?: boolean; setup?: true }
  | { kind: 'messages' }
  | { kind: 'forget' | 'skipGoogle' }
  | { kind: 'disconnect' | 'list' | 'trial' }
  | { kind: 'done'; title: string }
  | { kind: 'remind' | 'promise'; title: string; at: number }

// Recognize credentials even in a quoted or greeted message. Only the exact
// unmodified commands below can authorize a Google action.
export const googleReply = /\bG[0-9a-f]{6}\b/i
const googleCode = /^(yes|no) (G[0-9a-f]{6})$/i
const setupRequest = (raw: string) =>
  /^(?:(?:can|could|would) you )?(?:please )?(?:re)?(?:connect|link) (?:my )?(?:google(?: calendar| tasks)?|gmail)(?: account)?[.!?]?$/i.test(greetless(raw))
export const privateGoogleText = (raw: string) => /google\.html(?:#|%23)|(?:^|[^\w-])[\w-]{43}(?![\w-])|\b[0-9a-f]{12}\b/i.test(raw) ||
  (/\bconnect\s+my\s+google\s+\S/i.test(raw) && !setupRequest(raw))
const googleSetup = (): OwnerTurn => googleConfigured() ? { kind: 'reply', text: CONNECT_TEXT, setup: true }
  : { kind: 'reply', text: GOOGLE_UNAVAILABLE }

export function introduceOwner(text: string): string {
  const answer = text.replace(/^(?:(?:hi|hello|hey)\b[!,.\s—-]*)?(?:(?:i[’']m|it[’']s|i am) aurelia\b[!,.\s—-]*)?/i, '')
  return `hey, i’m aurelia. ${answer || 'what’s on your mind?'}`
}

const HISTORY_TTL = 24 * 60 * 60_000
export const declinesGoogle = (text: string) =>
  /\b(?:no|not|never|don['’]?t|skip|later|avoid|without)\b.*\b(?:google|gmail)\b|\b(?:google|gmail)\b.*\b(?:later|no thanks|not now)\b/i.test(text)

// Only the owner can supply a name. Don't infer it from a guest, a signature,
// or something the model guessed. Keep a bounded window of ordinary texts.
export function rememberConversation(state: Personal, raw: string, answer: string, at: number) {
  if (at < (state.previousAt ?? 0)) return
  const unsafe = (s: string) => privateGoogleText(s) || googleReply.test(s) ||
    /https?:\/\/|\b(?:yes|no) [a-z0-9]{4}\b|\b(?:passcode|password|verification code|one.time code|api key|secret)\b/i.test(s)
  if (unsafe(raw) || unsafe(answer)) {
    delete state.previous
    return
  }
  const recent = (state.history ?? []).filter(t => at - t.at < HISTORY_TTL)
  const name = /^(?:my name(?: is|['’]s)|(?:(?:please|you can) )?call me|i go by)\s+([\p{L}][\p{L}'’-]{0,31})(?:[,.!]|$)/iu.exec(greetless(raw))
  const last = recent.at(-1)
  if (name) state.name = name[1]
  else if (last && at >= last.at && at - last.at < 30 * 60_000 &&
    /\b(?:what (?:should|can) i call you|what(?:['’]s| is) your name)\?$/i.test(last.assistant)) {
    const answerName = /^(\p{Lu}[\p{L}'’-]{0,31})[.!]?$/u.exec(raw)
    if (answerName && !/^(?:yes|no|nope|nah|skip|later|thanks|okay|ok|hey|hello|hi|pass|nothing)$/i.test(answerName[1])) {
      state.name = answerName[1]
    }
  }
  recent.push({ user: raw.slice(0, 300), assistant: answer.slice(0, 400), at })
  state.history = recent.slice(-8)
}

const clock = (plan: Plan, at: number) => DateTime.fromMillis(at, { zone: plan.timezone })
const format = (plan: Plan, at: number) => clock(plan, at).toFormat('ccc d LLL, HH:mm ZZZZ')
export function nextAudible(plan: Plan, at: number) {
  const t = clock(plan, at)
  if (!t.isValid) return NaN
  if (t.hour >= 8 && t.hour < 22) return at
  return t.plus({ days: t.hour >= 22 ? 1 : 0 }).startOf('day').set({ hour: 8 }).toMillis()
}

export function reminderValid(r: Reminder, now: number) {
  return now < r.dueAt + (r.kind === 'promise' ? 0 : 15 * 60_000)
}

export function reminderText(plan: Plan, r: Reminder) {
  return r.kind === 'promise'
    ? `You promised “${r.title}” by ${format(plan, r.dueAt)}. Have you done it?`
    : `Reminder: ${r.title}`
}

function openReminders({ reminders, plan }: Personal & { plan: Plan }, now: number) {
  // A due reminder can still be waiting in the outbox. Keep it addressable
  // for exactly as long as dispatch could send it.
  const pending = (reminders ?? []).filter(r => reminderValid(r, now))
  const slides = plan.followup
  if (slides && slides.dueAt > now) {
    pending.push({ id: `slides:${slides.id}`, title: 'send Jo the slides', kind: 'promise',
      dueAt: slides.dueAt, fireAt: slides.nudgeAt ?? slides.dueAt, createdAt: plan.lastCommitmentAt ?? 0 })
  }
  return pending.sort((a, b) => a.dueAt - b.dueAt)
}

async function linkReply(store: Store, text: string, event: string): Promise<string> {
  const urls = /https?:\/\/[^\s<>"“”]+/gi
  const links = new Set(text.match(urls)?.map(s => s.replace(/[.,!)]+$/, '')))
  const question = text.replace(urls, '').trim()
  if (links.size !== 1) return 'Which link should I check? Send one public HTTPS link at a time.'
  const request = question.replace(/^(?:(?:hey|hi)\s+)?aurelia\b[\s,:-]*/i, '')
  const asks = /^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:check|open|look at|read)\b/i.test(request) ||
    /^(?:what|where|when|how|is|are|can|does|will|do|which)\b[^\n]*\?$/i.test(request)
  if (!asks || /(?:^\s*>|["“”]|\b(?:forwarded|fwd|from|wrote|unsubscribe|ignore|confirm|approve|submit|purchase|send|book it|don['’]t|do not|never)\b)/im.test(question)) {
    return 'I didn’t open that. Send one public link with a question like “Does it open?”'
  }
  // A crash after launching a VM should not lead to another paid launch.
  if (!await store.transaction(tx => tx.insert(`browser:${event}`, true, Date.now() + 86_400_000))) {
    return 'I already tried that check. Please send the link again if you need a fresh result.'
  }
  try {
    const result = await checkLink(store, { url: [...links][0], question })
    const prefix = result.mode === 'simulated' ? 'Simulated check' : 'Luxor browser'
    return `${prefix} · ${result.domain}${result.httpStatus ? ` (${result.httpStatus})` : ''}: ${result.quote ? `“${result.quote}”` : result.answer}`
  } catch (err) {
    return err instanceof ServiceError ? err.message : 'I couldn’t check that link. Please try again later.'
  }
}

// A null turn goes through the dinner reducer. Authorization never depends on
// a model recognizing a command, including a first text with a private link.
export async function ownerTurn(store: Store, think: Think, state: Personal & { plan: Plan },
  raw: string, now: number, at: number, event: string): Promise<OwnerTurn | null> {
  const { plan } = state
  const decision = googleCode.exec(raw)
  if (at < (state.previousAt ?? 0) && decision) return { kind: 'reply', text: 'That reply arrived out of order. Please confirm the latest preview.' }
  if (decision) return { kind: 'reply', text: await googleDecision(store, plan.id, plan.owner, decision[2], /^yes$/i.test(decision[1]), now, at) }
  if (googleReply.test(raw)) return { kind: 'reply', text: 'Please reply on one line with YES or NO, a space and the exact Google code.' }
  if (/^(?:(?:can|could|would) you )?(?:please )?(?:connect|link|pair|read|check|scan) (?:my )?(?:google messages|texts|text messages)(?: for (?:appointments|reminders|plans))?[.!?]?$/i.test(greetless(raw))) return { kind: 'messages' }
  if (/handoff\.html/i.test(raw)) return { kind: 'reply', text: 'Keep that link private. Text “connect Google Messages” for a new one.' }
  if (privateGoogleText(raw)) return { kind: 'reply', text: 'Keep your sign-in link private. Text “connect Google” for a new one.' }
  if (setupRequest(raw)) return googleSetup()
  if (/^disconnect (?:my )?(?:google|gmail)(?: account)?[.!]?$/i.test(raw)) return { kind: 'disconnect' }
  if (declinesGoogle(raw)) return { kind: 'skipGoogle' }
  if (/^(?:please )?forget (?:my name|our (?:chat|conversation)|what (?:i|we) (?:said|talked about))[.!]?$/i.test(greetless(raw))) return { kind: 'forget' }
  if (/https?:\/\//i.test(raw)) {
    if (at < (state.previousAt ?? 0)) return { kind: 'reply', text: 'That link arrived out of order.' }
    return { kind: 'reply', text: await linkReply(store, raw, event) }
  }

  // Anchor relative times to the inbound text, not the end of retry backoff.
  const context: Context = { now: Math.min(at, now), zone: plan.timezone, source: 'text', reminders: openReminders(state, now).map(r => r.title) }
  if (followupCommand(raw) === 'done') {
    const matches = context.reminders.filter(title => /\bslides\b/i.test(title) && (!/\bJo\b/i.test(raw) || /\bJo\b/i.test(title)))
    if (matches.length === 1) return { kind: 'done', title: matches[0] }
    return { kind: 'reply', text: matches.length ? 'Which slides reminder is done?' : 'I don’t have an open reminder for those slides.' }
  }
  if (state.previousAt && at >= state.previousAt && at - state.previousAt < 30 * 60_000) context.previous = state.previous
  context.first = !!state.introPending
  context.history = state.history?.filter(t => at >= t.at && at - t.at < HISTORY_TTL)
    .map(({ user, assistant }) => ({ user, assistant }))
  context.name = state.name
  context.services = (await store.transaction(tx => googleAccount(tx, plan.id)))?.services ?? []
  if (plan.time) context.dinner = plan.pausedAt ? 'Cancelled' : `${plan.venue} at ${plan.time}`
  // A greeting can only start a conversation. Keep the model's natural
  // response, but never turn a bare hello into a command or setup ceremony.
  if (!greetless(raw)) {
    const greeting = await think(raw, context).catch(() => null)
    const text = greeting?.kind === 'chat' && !/\b(?:start|join)\b/i.test(greeting.reply)
      ? greeting.reply : context.first ? 'what should i call you?' : 'hey, what’s up?'
    return { kind: 'reply', text, remember: true }
  }
  const intent = await think(raw, context)
  switch (intent.kind) {
    case 'dinner': return null
    case 'trial': case 'list': return { kind: intent.kind }
    case 'remind': case 'promise': case 'done': return intent
    case 'event_create': case 'event_move': case 'task_add': case 'task_complete':
      if (at < (state.previousAt ?? 0)) return { kind: 'reply', text: 'That request arrived out of order. Please repeat it.' }
      return { kind: 'reply', ...await googleRequest(store, plan.id, plan.owner, intent, now, at) }
    case 'google': return googleSetup()
    case 'chat': case 'clarify':
      // Don't strand a stale dinner approval on short contextual corrections.
      if (plan.time && !/^(?:talk|see you|catch you) later[.!]?$/i.test(raw)) {
        const change = /\b(?:cancel\w*|moved|earlier|later|instead|rescheduled|dinner|booking)\b|\d{1,2}:\d/i
        const correction = /\bactually\b/i.test(raw) && !/^actually,? i (?:prefer|like|love) [\p{L} -]+[.!]?$/iu.test(raw)
        if (change.test(raw) || correction) return null
      }
      return { kind: 'reply', text: intent.reply, remember: true, clarify: intent.kind === 'clarify' }
    default: return { kind: 'reply', text: 'What would you like me to keep track of?' }
  }
}

export type PrivateReply = { text: string; previewId?: string; schedule?: Reminder; cancel?: string; setup?: true }
export async function applyOwner(tx: Tx, state: Personal & { plan: Plan }, turn: OwnerTurn,
  raw: string, at: number, now: number): Promise<PrivateReply> {
  const { plan } = state
  if (turn.kind === 'disconnect') {
    delete state.offerGoogle
    delete state.previous
    await clearPreview(tx, plan.id)
    return { text: await disconnectGmail(tx, plan.id) ? 'Google disconnected. I’ve stopped syncing.' : 'No Google account is connected.' }
  }
  if ((state.previousAt ?? 0) > at) return { text: 'That message arrived out of order. Please repeat it if it still applies.' }
  state.previousAt = at
  if (turn.kind === 'messages') {
    delete state.previous
    return { text: 'I need help pairing Google Messages in my cloud browser. Join privately within 15 minutes, sign in there, then hand back to me. Anyone with this link could control my browser. Never forward it.' }
  }
  if (turn.kind === 'forget') {
    delete state.previous
    delete state.name
    delete state.history
    return { text: 'i’ve cleared our chat memory. your reminders are still set.' }
  }
  if (turn.kind === 'skipGoogle') {
    delete state.offerGoogle
    delete state.previous
    return { text: 'no worries, we can just chat here.' }
  }
  state.previous = turn.kind !== 'reply' || turn.remember ? raw.slice(0, 300) : undefined
  if (turn.kind === 'reply') return turn
  const pending = openReminders(state, now)
  state.reminders = (state.reminders ?? []).filter(r => reminderValid(r, now))
  const remove = (item: Reminder) => {
    if (plan.followup && item.id === `slides:${plan.followup.id}`) {
      delete plan.followup
      plan.lastCommitmentAt = at
    } else state.reminders = state.reminders!.filter(r => r.id !== item.id)
  }
  if (turn.kind === 'list') {
    const items = pending.map(r => `${format(plan, r.dueAt)}: ${r.title}`)
    if (plan.time && plan.pausedAt == null && (plan.mealAt ?? 0) > now) items.push(`Dinner at ${plan.venue}, ${plan.time}`)
    return { text: items.join('\n') || 'You have no upcoming reminders or dinner plans.' }
  }
  if (turn.kind === 'done') {
    const matches = pending.filter(r => r.title === turn.title && r.createdAt <= at)
    if (matches.length !== 1) return { text: 'Which reminder have you finished?' }
    const [item] = matches
    remove(item)
    return { text: `Done. I won’t remind you about “${item.title}”.`, cancel: item.id }
  }
  if (turn.kind !== 'remind' && turn.kind !== 'promise') return { text: 'What would you like to try?' }
  const dueAt = Math.round(turn.at)
  if (!Number.isSafeInteger(dueAt) || dueAt <= now || dueAt >= now + 7 * 86_400_000) {
    return { text: 'Choose a future time within the next seven days.' }
  }
  const title = turn.title.trim().replace(/\s+/g, ' ')
  if (!title || title.length > 160) return { text: 'Could you give me a shorter title?' }
  const existing = pending.find(r => r.title.toLowerCase() === title.toLowerCase())
  if (!existing && pending.length >= 20) return { text: 'I’m tracking 20 things. Finish one before adding another.' }
  if (existing?.dueAt === dueAt) return { text: `Already tracking “${title}” for ${format(plan, dueAt)}.` }
  const promise = turn.kind === 'promise'
  const fireAt = promise ? Math.max(now, dueAt - 600_000) : dueAt
  if (nextAudible(plan, fireAt) !== fireAt) return { text: 'That reminder falls in quiet hours. Choose a time between 08:00 and 22:00.' }
  const schedule = { id: newId('personal'), kind: turn.kind, title, dueAt, fireAt, createdAt: at }
  if (existing) remove(existing)
  state.reminders.push(schedule)
  return { schedule, cancel: existing?.id, text: `I’ll remind you ${format(plan, fireAt)} about “${title}”.` }
}

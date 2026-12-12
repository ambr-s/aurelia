export type Name = 'Sam' | 'Jo'
export type Evidence = { id: string; author: string; via: 'email' | 'text'; text: string; at: number }
export type Proof = { model: string; latencyMs: number; tokensPerSec?: number }
export type Extraction = {
  kind: 'change' | 'unrelated' | 'uncertain' | 'ack' | 'cancelled'
  time: string | null // 24h HH:mm, interpreted in the plan zone
  quote: string // verbatim substring of the provided source
  reason?: string
  proof?: Proof // only for a real model completion
}
export type Extract = (text: string, context: { venue: string; time: string; source: 'email' | 'text' }) => Promise<Extraction>
export const initialTime = '19:30'
export const exampleTime = '18:30'
export const booking = (time: string) => `We’ve moved your table at Olive to ${time}. Everything else stays the same.`
export type Person = {
  name: Name; optedIn: boolean; confirmed: string | null; sent: string | null; delivered: string | null
}
export type Proposal = {
  id: string; revision: number; recipients: Name[]; draft: string; message: string
  evidenceIds: string[]
}
export type Replay = {
  paused?: boolean
  revision: number; time: string; previous: string | null; timezone: string
  people: Person[]; evidence: Evidence[]; proposal: Proposal | null
  status: 'ready' | 'proposed' | 'declined' | 'sent' | 'confirmed' | 'quiet' | 'uncertain'
  note: string; lastDraft?: string; lastRecipients?: Name[]; lastApprovalId?: string | null
}
export type Update = { text: string; acknowledged: Name[] }
export type Decision = { action: 'yes' | 'no' | 'edit'; id: string; draft?: string }
export type Turn = { direction: 'in' | 'out'; summary: string; at: number }

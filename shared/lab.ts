export type LinkInput = { url: string; question?: string }

export type LinkResult = {
  mode: 'simulated' | 'luxor'
  runId?: string
  domain: string
  status: 'open' | 'broken' | 'signin' | 'blocked' | 'unreachable'
  httpStatus: number | null
  title: string
  answer: string
  quote: string | null
  durationMs: number
}

export type LinkExample = Required<LinkInput> & { label: string; path: string }

// Reserved URLs are offline fixtures. The paths serve public HTML for a
// genuine browser run only when the operator enables the app's own host.
export const linkExamples = {
  booking: {
    label: 'olive booking',
    url: 'https://book.example/olive/17-00',
    path: '/examples/17-00',
    question: 'what time does booking close?',
  },
  broken: {
    label: 'broken link',
    url: 'https://book.example/olive/moved',
    path: '/examples/moved',
    question: 'does the link work?',
  },
  signin: {
    label: 'sign-in required',
    url: 'https://account.example/bookings',
    path: '/examples/bookings',
    question: 'can i see the booking without signing in?',
  },
} as const satisfies Record<string, LinkExample>

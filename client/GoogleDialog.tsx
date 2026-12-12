import { useEffect, useState } from 'react'
import { ArrowRight } from 'lucide-react'
import { Mark } from './Art.tsx'
import { ApiError, connectGoogle, disconnectGoogle, getGoogleStatus, previewGoogle, type GoogleStatus } from './api.ts'

type Screen =
  | { stage: 'loading' | 'error' | 'disconnected' | 'unavailable' | 'offline' }
  | { stage: 'ready'; phone: string }
  | GoogleStatus

const services = { gmail: 'gmail', calendar: 'google calendar', tasks: 'google tasks' }
const headings = {
  loading: 'checking your link…', ready: 'connect google', connected: 'google connected',
  disconnected: 'google disconnected', expired: 'this link has expired', error: 'google sign-in didn’t finish',
  idle: 'start in your texts', unavailable: 'google setup is unavailable', offline: 'couldn’t reach aurelia',
}

function failure(error: unknown): Screen {
  if (error instanceof ApiError && error.status === 410) return { stage: 'expired', available: true }
  if (error instanceof ApiError && error.status === 503) return { stage: 'unavailable' }
  return { stage: 'offline' }
}

export default function GoogleConnection({ fragment }: { fragment: string }) {
  const token = /^[\w-]{43}$/.test(fragment) ? fragment : null
  const [screen, setScreen] = useState<Screen>({ stage: 'loading' })
  const [busy, setBusy] = useState(false)
  const [disconnectFailed, setDisconnectFailed] = useState(false)

  useEffect(() => {
    let current = true
    async function load(): Promise<Screen> {
      if (token) return { stage: 'ready', phone: await previewGoogle(token) }
      if (fragment === 'error') return { stage: 'error' }
      if (fragment && fragment !== 'connected') return { stage: 'expired', available: true }
      const status = await getGoogleStatus()
      return status?.available ? status : { stage: 'unavailable' }
    }
    void load().catch(failure).then(next => { if (current) setScreen(next) })
    return () => { current = false }
  }, [fragment, token])

  async function signIn() {
    if (!token || busy || screen.stage !== 'ready') return
    setBusy(true)
    try {
      window.location.replace(await connectGoogle(token))
    } catch (error) {
      setScreen(failure(error))
      setBusy(false)
    }
  }

  async function disconnect() {
    if (busy) return
    setBusy(true)
    setDisconnectFailed(false)
    try {
      await disconnectGoogle()
      setScreen({ stage: 'disconnected' })
    } catch {
      setDisconnectFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="google-page ph-no-capture">
      <section className="google-note" aria-live="polite" aria-labelledby="google-title">
        <div className="brand"><Mark className="brand-mark" /><span className="brand-word">aurelia</span></div>
        <h1 id="google-title">{headings[screen.stage]}</h1>
        {screen.stage === 'ready' ? (
          <>
            <p>you’re linking your google account to</p>
            <strong className="google-phone" dir="ltr">{screen.phone}</strong>
            <p>only continue if this is your number. i’ll text you here when you’re connected.</p>
            <p className="google-detail">you choose what to share. with gmail, i’ll check subjects and snippets from up to 25 inbox emails from the last week, then watch for new mail. i’ll ask before changing your calendar or tasks.</p>
            <button className="btn btn-primary" type="button" disabled={busy} onClick={signIn}>
              {busy ? 'opening google…' : 'continue with google'} <ArrowRight size={18} aria-hidden />
            </button>
          </>
        ) : screen.stage === 'connected' ? (
          <>
            <p><strong>{screen.email}</strong></p>
            <p>you can now use {new Intl.ListFormat('en').format(screen.services.map(s => services[s]))} by text.</p>
            {screen.services.includes('gmail') && <p>i’ll text you if i spot anything worth catching in your inbox.</p>}
            <p className="google-detail">you can close this page. to unlink later, text me “disconnect google”.</p>
            <button className="btn btn-ghost" type="button" disabled={busy} onClick={disconnect}>
              {busy ? 'disconnecting…' : 'disconnect google'}
            </button>
            {disconnectFailed && <p role="alert">i couldn’t confirm the disconnect. text “disconnect google” to check.</p>}
          </>
        ) : screen.stage === 'disconnected' ? (
          <p>i’ve stopped syncing. text “connect google” any time to link again.</p>
        ) : screen.stage === 'unavailable' ? (
          <p>try again later. you can still text me about reminders and plans.</p>
        ) : screen.stage !== 'loading' && (
          <p>text <strong>“connect google”</strong> to aurelia for a fresh private link. open it on this device within 15 minutes.</p>
        )}
        <a className="google-exit" href="/">{screen.stage === 'ready' ? 'cancel' : 'back to aurelia'}</a>
      </section>
    </main>
  )
}

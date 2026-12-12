import { useEffect, useRef, useState } from 'react'
import { Check, X } from 'lucide-react'
import { chooseCookies, consentKey, cookieChoice, type CookieChoice } from './posthog.ts'
import './cookies.css'

function Biscuit() {
  return (
    <svg className="biscuit" viewBox="0 0 68 62" aria-hidden="true">
      <ellipse cx="31" cy="49" rx="28" ry="7" fill="#e5e3ca" />
      <g stroke="var(--ink)" strokeLinejoin="round" strokeWidth="1.6">
        <path fill="#d78652" d="M8 32C6 48 21 56 33 54Q54 52 55 34L47 24 10 22Z" />
        <path fill="#ffcf96" d="M39 7C25 1 8 12 8 28C8 42 20 52 34 49Q53 46 55 30Q46 31 46 23Q36 23 39 15Q34 12 39 7Z" />
        <path fill="#ffd9c2" d="m49 9 5-2 2 4-4 3ZM57 22l3-5 4 3-2 4Z" />
      </g>
      <path fill="#70462e" d="m17 20 5-3 3 5-6 3Zm11 12 4-5 5 3-4 5Zm12 7 4-5 3 4-4 4Zm-23-5 5-3 1 6-4 1Zm11-21 4-1 1 5-4 1Z" />
      <path fill="none" stroke="#c77b42" strokeLinecap="round" strokeWidth="2" d="m14 28 1-1m11 14 2 1m3-19 1-1m8 5 2 1" />
    </svg>
  )
}

export default function CookieBanner() {
  const [choice, setChoice] = useState(cookieChoice)
  const [editing, setEditing] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const banner = useRef<HTMLElement>(null)
  const settings = useRef<HTMLButtonElement>(null)
  const visitorStarted = useRef(false)
  const open = editing || (choice === 'pending' && !dismissed)

  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key !== consentKey && event.key !== null) return
      setChoice(cookieChoice())
      setEditing(false)
      setDismissed(false)
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])

  useEffect(() => {
    // Once the optional visitor script has run, only navigation removes its listeners.
    if (choice !== 'granted') {
      if (visitorStarted.current) window.location.reload()
      return
    }
    const template = document.querySelector<HTMLTemplateElement>('#aurelia-visitor')
    if (!template) return
    document.head.append(document.importNode(template.content, true))
    template.remove()
    visitorStarted.current = true
  }, [choice])

  useEffect(() => {
    if (editing) banner.current?.focus({ preventScroll: true })
  }, [editing])

  function close() {
    setDismissed(true)
    setEditing(false)
    if (editing) settings.current?.focus({ preventScroll: true })
  }

  function choose(next: CookieChoice) {
    if (choice !== next) chooseCookies(next)
    setChoice(next)
    close()
  }

  return (
    <>
      <footer className="cookie-settings" aria-label="Privacy and terms">
        <a href="https://amber.systems/legal/privacy" target="_blank" rel="noopener noreferrer">privacy policy</a>
        <a href="https://amber.systems/legal/business-terms" target="_blank" rel="noopener noreferrer">business terms</a>
        <button ref={settings} type="button" aria-expanded={open} onClick={() => setEditing(true)}>cookie settings</button>
      </footer>
      {open && (
        <section
          className="cookie-banner"
          aria-label="Cookie choices"
          tabIndex={-1}
          ref={banner}
          onKeyDown={event => { if (event.key === 'Escape') close() }}
        >
          <Biscuit />
          <div className="cookie-copy">
            <h2>a little insight helps</h2>
            <p>
              we use <a href="https://amber.systems/legal/privacy#12-cookies-and-similar-technologies" target="_blank" rel="noopener noreferrer">analytics cookies</a> to improve your experience.
            </p>
          </div>
          <div className="cookie-actions">
            <button type="button" className="btn btn-ghost" aria-pressed={choice === 'denied'} onClick={() => choose('denied')}>
              {choice === 'denied' && <Check size={15} aria-hidden />}decline
            </button>
            <button type="button" className="btn btn-primary" aria-pressed={choice === 'granted'} onClick={() => choose('granted')}>
              {choice === 'granted' && <Check size={15} aria-hidden />}accept
            </button>
          </div>
          <button className="cookie-close" type="button" aria-label="Close cookie choices" onClick={close}>
            <X size={17} aria-hidden />
          </button>
        </section>
      )}
    </>
  )
}

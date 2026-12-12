import { ArrowUpRight } from 'lucide-react'
import { smsHref } from './format.ts'
import './services.css'

const examples = [
  {
    name: 'Google Messages (SMS)', art: 'messages', source: 'family group chat',
    quote: '“Dad’s dentist visit is May 12 at 3 pm.”',
    action: 'drafts a calendar event', detail: ' for the visit. check the date and time before you save it.',
  },
  {
    name: 'Gmail', art: 'mail', source: 'email from your hotel',
    quote: '“Reception closes at 8 pm. Please call if you’ll arrive later.”',
    action: 'texts you a heads-up', detail: ' to call the hotel if you’ll arrive after 8 pm.',
  },
  {
    name: 'Google Tasks', art: 'tasks', source: 'you text aurelia',
    quote: '“Add a task to send Jo the slides by Friday.”',
    action: 'sets Friday as the due date', detail: ' and asks before adding the task.',
  },
  {
    name: 'Google Calendar', art: 'calendar', source: 'you text aurelia',
    quote: '“Move my piano lesson to Thursday at 5 pm.”',
    action: 'shows you both times', detail: ' and moves the lesson only after you confirm.',
  },
] as const

function ServiceArt({ art }: { art: typeof examples[number]['art'] }) {
  return (
    <svg viewBox="0 0 80 76" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinejoin="round" strokeLinecap="round" aria-hidden>
      {art === 'messages' && <>
        <path fill="#82ad91" d="M31 31h33q10 0 10 10v11q0 9-9 9l2 10-15-10H31q-9 0-9-9V41q0-10 9-10Z" />
        <path fill="#def58d" d="M17 12h31q12 0 12 12v12q0 11-12 11H29L12 58l3-12Q5 44 5 35V23q0-11 12-11Z" />
        {[20, 32, 44].map(x => <circle key={x} cx={x} cy="30" r="2.7" fill="currentColor" stroke="none" />)}
        <path d="m62 10 3-6m3 14 7-3" />
      </>}
      {art === 'mail' && <g transform="rotate(-7 40 38)">
        <path fill="#e8895c" d="M7 30 36 7q4-3 8 0l29 23v34H7Z" />
        <rect x="15" y="17" width="50" height="40" rx="3" fill="#fffdf2" />
        <path d="M24 26h32M24 34h18" />
        <path d="m7 30 33 21 33-21v31q0 5-5 5H12q-5 0-5-5Z" fill="#ffd9c2" />
        <path d="m8 63 25-18m39 18L47 45" />
        <circle cx="61" cy="17" r="10" fill="#ffad71" />
      </g>}
      {art === 'tasks' && <g transform="rotate(6 40 38)">
        <rect x="13" y="10" width="53" height="60" rx="6" fill="#78a887" />
        <rect x="18" y="14" width="43" height="50" rx="2" fill="#fffdf2" />
        <path d="M30 17V8h6a4 4 0 0 1 8 0h6v9Z" fill="#ffc450" />
        <path d="m24 29 3 3 6-7m-9 16 3 3 6-7m6-7h15M39 42h15M39 54h11" />
        <rect x="24" y="51" width="7" height="7" rx="1" />
      </g>}
      {art === 'calendar' && <g transform="rotate(-4 40 38)">
        <rect x="9" y="14" width="60" height="53" rx="6" fill="#fffdf2" />
        <path d="M9 30V20q0-6 6-6h48q6 0 6 6v10Z" fill="#ffad86" />
        <path d="M24 8v13M54 8v13M19 40h5m9 0h5m9 0h5M19 53h5m9 0h5" />
        <circle cx="58" cy="55" r="16" fill="#def58d" />
        <path d="M58 45v10l7 4" />
      </g>}
    </svg>
  )
}

export default function Services({ line, showText }: { line: string | null; showText: (body: string) => void }) {
  return (
    <section className="services home-width" aria-labelledby="services-title">
      <h2 id="services-title">it connects to <em>all your services.</em></h2>
      <ul>
        {examples.map(({ name, art, source, quote, action, detail }) => {
          const command = art === 'messages' ? 'connect Google Messages' : 'connect Google'
          const href = smsHref(line, command)
          const label = <>{name} <ArrowUpRight size={18} aria-hidden /></>
          return (
            <li key={name}>
              <h3>
                <ServiceArt art={art} />
                {href
                  ? <a href={href} aria-label={`link ${name} by text`}>{label}</a>
                  : <button type="button" onClick={() => showText(command)} aria-label={`link ${name} by text`} aria-haspopup="dialog">{label}</button>}
              </h3>
              <blockquote><span>{source}</span>{quote}</blockquote>
              <p><strong>aurelia {action}</strong>{detail}</p>
            </li>
          )
        })}
      </ul>
      <p className="services-how">choose a service to start by text. for Google Messages, you’ll get a private link to pair your Android phone in aurelia’s browser.</p>
    </section>
  )
}

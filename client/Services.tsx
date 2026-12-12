import { ArrowUpRight, CalendarDays, ListChecks, MailOpen, MessagesSquare } from 'lucide-react'
import { smsHref } from './format.ts'
import './services.css'

const services = [
  { name: 'Google Messages (SMS)', Icon: MessagesSquare, command: 'connect Google Messages',
    detail: 'pair your Android phone in aurelia’s browser. hand back when you’re ready to spot appointments in texts and group chats.' },
  { name: 'Gmail', Icon: MailOpen, command: 'connect Google',
    detail: 'catch the new check-in time buried in a hotel email.' },
  { name: 'Google Tasks', Icon: ListChecks, command: 'connect Google',
    detail: 'turn “i’ll send the slides by friday” into a task with a due date.' },
  { name: 'Google Calendar', Icon: CalendarDays, command: 'connect Google',
    detail: 'review a calendar entry for that dentist appointment before saving it.' },
]

export default function Services({ line, showText }: { line: string | null; showText: (body: string) => void }) {
  return (
    <section className="services home-width" aria-labelledby="services-title">
      <h2 id="services-title">it connects to <em>all your services.</em></h2>
      <ul>
        {services.map(({ name, Icon, command, detail }) => {
          const href = smsHref(line, command)
          const label = <>{name} <ArrowUpRight size={19} aria-hidden /></>
          return (
            <li key={name}>
              <span><Icon size={29} strokeWidth={1.7} aria-hidden /></span>
              <div>
                <h3>{href
                  ? <a href={href}>{label}</a>
                  : <button type="button" onClick={() => showText(command)} aria-haspopup="dialog">{label}</button>}
                </h3>
                <p>{detail}</p>
              </div>
            </li>
          )
        })}
      </ul>
      <p className="services-how">text <strong>“connect Google Messages”</strong> for a private pairing link, or <strong>“connect Google”</strong> for Gmail, Tasks and Calendar.</p>
    </section>
  )
}

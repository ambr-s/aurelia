import { useState } from 'react'
import { ArrowLeft, ArrowRight, Bell, CalendarDays, ChevronRight, Download, FileText, Inbox, ListChecks, Mail, Monitor, Send } from 'lucide-react'
import { Afternoon } from './Afternoon.tsx'
import { Mark } from './Art.tsx'
import './examples.css'
import './computer.css'

const CHOICES = [
  { label: 'Gmail', Icon: Mail },
  { label: 'Calendar', Icon: CalendarDays },
  { label: 'Tasks', Icon: ListChecks },
  { label: 'Promises', Icon: FileText },
  { label: 'Reminders', Icon: Bell },
] as const

type Label = (typeof CHOICES)[number]['label']
type Message = { time: string; dateTime: string; text: string }

type Entry = {
  source: 'google calendar' | 'google tasks'
  title: string
  when: string
  reminder?: string
}

type Exchange = {
  email: Message & { sender: string; subject: string; sent?: boolean }
  reply: Message
  entry?: Entry
}

// These sample emails and previews never read or change a visitor’s account.
const EXCHANGES: Record<Label, Exchange> = {
  Gmail: {
    email: {
      sender: 'olive', subject: 'booking update', time: '3:18 pm', dateTime: '15:18',
      text: 'your table’s now at 6:30 pm.',
    },
    reply: {
      time: '3:19 pm', dateTime: '15:19',
      text: 'jo’s good for 6:30, but sam still has 7:30. want me to text him?',
    },
  },
  Calendar: {
    email: {
      sender: 'park lido', subject: 'swim confirmed', time: '9:10 am', dateTime: '09:10',
      text: 'thursday, 8–9 am. bring a cap.',
    },
    entry: {
      source: 'google calendar', title: 'swim at park lido', when: 'thursday, 8–9 am',
      reminder: '7:30 am · pack a swim cap',
    },
    reply: {
      time: '9:11 am', dateTime: '09:11',
      text: 'added your swim to your calendar. i’ll remind you to grab your cap at 7:30.',
    },
  },
  Tasks: {
    email: {
      sender: 'city rail', subject: 'your tickets', time: '11:42 am', dateTime: '11:42',
      text: '2 tickets to york, friday at 8:15.',
    },
    entry: { source: 'google tasks', title: 'book train tickets to york', when: 'due today' },
    reply: {
      time: '11:43 am', dateTime: '11:43',
      text: 'your york tickets just came through. want me to tick that off your list?',
    },
  },
  Promises: {
    email: {
      sent: true, sender: 'to jo', subject: 're: today’s talk', time: '10:12 am', dateTime: '10:12',
      text: 'i’ll send the slides by five.',
    },
    reply: {
      time: '4:50 pm', dateTime: '16:50',
      text: 'ten minutes till five. still need to send jo those slides? i wrote you a draft.',
    },
  },
  Reminders: {
    email: {
      sender: 'june’s bakery', subject: 'pie pickup', time: '10:05 am', dateTime: '10:05',
      text: 'apple pie #42. pick up by 6 pm.',
    },
    entry: {
      source: 'google calendar', title: 'pick up apple pie at june’s bakery', when: 'today by 6 pm',
      reminder: '5:30 pm · 30 minutes before pickup',
    },
    reply: {
      time: '5:30 pm', dateTime: '17:30',
      text: 'hey, you’ve got half an hour to pick up your pie. ask for order 42.',
    },
  },
}

const DRAFT = 'hey jo, here are those slides i promised. let me know what you think!'

export default function Examples() {
  return (
    <>
      <Conversations />
      <aside className="computer-note">
        <h2><Monitor size={24} aria-hidden /> aurelia has a full computer</h2>
        <p>
          for live link checks, aurelia uses <a href="https://luxor.ai/">Luxor</a> to open public pages in an isolated browser.
          {' '}it can find a booking deadline or spot a sign-in screen before you share the link.
        </p>
      </aside>
    </>
  )
}

function Conversations() {
  const [selected, setSelected] = useState<Label>('Gmail')
  const [preview, setPreview] = useState(false)
  const { email, entry, reply } = EXCHANGES[selected]
  const calendar = entry?.source === 'google calendar'
  const action = calendar ? 'see calendar entry' : entry ? 'see matching task' : 'see private draft'

  const choose = (label: Label) => {
    setSelected(label)
    setPreview(false)
  }

  return (
    <section className="example-conversations" aria-label="Example conversations">
      <div className="example-choices" role="group" aria-label="Choose an example">
        {CHOICES.map(({ label, Icon }) => (
          <button
            key={label}
            type="button"
            className="example-choice"
            aria-pressed={selected === label}
            onClick={() => choose(label)}
          >
            <Icon size={16} aria-hidden />
            {label.toLowerCase()}
          </button>
        ))}
      </div>

      <div className="example-thread" aria-live="polite" aria-atomic="true">
        <div key={selected} className="example-exchange">
          <article className="example-email" aria-label={email.sent ? 'sent email' : 'received email'}>
            <header>
              {email.sent ? <Send size={15} aria-hidden /> : <Inbox size={16} aria-hidden />}
              gmail <ChevronRight size={13} aria-hidden /> {email.sent ? 'sent' : 'inbox'}
              <time dateTime={email.dateTime}>{email.time}</time>
            </header>
            <div className="email-subject">
              <strong>{email.sender}</strong><span aria-hidden>·</span>{email.subject}
            </div>
            <p>{email.text}</p>
          </article>

          <div className="example-bubble example-reply">
            <div className="example-byline">
              {preview && entry ? (
                calendar ? <CalendarDays size={19} aria-hidden /> : <ListChecks size={19} aria-hidden />
              ) : <Mark className="example-mark" />}
              <strong>{preview ? entry?.source ?? 'private draft' : 'aurelia'}</strong>
              {preview ? <span>{entry ? 'demo' : 'not sent'}</span> : (
                <time dateTime={reply.dateTime}>{reply.time}</time>
              )}
            </div>
            {preview && entry ? (
              <div className="example-match">
                <strong>{entry.title}</strong>
                <span>{entry.when}</span>
                {entry.reminder && <span><Bell size={14} aria-hidden />{entry.reminder}</span>}
              </div>
            ) : <p>{preview ? DRAFT : reply.text}</p>}
            {selected === 'Promises' && preview && (
              <a className="example-file" href="/todays-talk.pptx" download>
                <FileText size={20} aria-hidden />
                <span>today’s talk.pptx<small>demo · 4 slides</small></span>
                <Download size={17} aria-hidden />
              </a>
            )}
            {selected !== 'Gmail' && (
              <button type="button" className="example-action" onClick={() => setPreview(open => !open)}>
                {preview ? (
                  <><ArrowLeft size={16} aria-hidden /> back to message</>
                ) : (
                  <>{action} <ArrowRight size={16} aria-hidden /></>
                )}
              </button>
            )}
          </div>
        </div>
      </div>

      <Afternoon scene={selected} time={reply.dateTime} />
    </section>
  )
}

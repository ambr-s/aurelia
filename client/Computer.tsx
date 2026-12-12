import './computer.css'

export default function Computer() {
  return (
    <section className="computer home-width" aria-labelledby="computer-title">
      <div>
        <h2 id="computer-title">aurelia has a <em>full computer.</em></h2>
        <p>
          aurelia uses <a href="https://luxor.ai/">Luxor</a> to open public links in a fresh,
          isolated browser. text it a link and ask when online check-in opens for your flight,
          how to get into your hotel after hours, or what to bring to check in for a booking.
        </p>
      </div>
      <svg viewBox="0 0 440 270" aria-hidden="true" fill="none" stroke="currentColor"
        strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
        <ellipse cx="221" cy="246" rx="193" ry="14" fill="#e9e8d6" stroke="none" />
        <path d="M187 179l-8 46-34 10q-5 7 4 7h132q8-5 1-8l-34-9-7-46" fill="#95b399" />
        <path d="M182 209h63l-3-24h-56" fill="#47785b" stroke="none" />
        <rect x="69" y="27" width="300" height="171" rx="16" fill="#76a383" />
        <rect x="62" y="23" width="300" height="171" rx="16" fill="#d5e6bc" />
        <rect x="76" y="37" width="272" height="135" rx="7" fill="#fffdf2" />
        <path d="M76 58h272" />
        {[89, 100, 111].map(x => <circle key={x} cx={x} cy="48" r="3" fill="#e8895c" stroke="none" />)}
        <circle cx="212" cy="183" r="3" fill="currentColor" />
        <g fill="currentColor" stroke="none" textAnchor="middle">
          <text x="212" y="105" fontFamily="var(--font-display)" fontSize="40" fontStyle="italic">olive</text>
          <rect x="113" y="119" width="198" height="29" rx="5" fill="var(--lime)" />
          <text x="212" y="139" fontSize="16" fontWeight="600">booking closes at 5 pm</text>
        </g>
        <path d="M294 137l11 38 7-12 12 14 7-6-13-14 14-4Z" fill="#fffdf2" />
        <path d="M365 14l7-10m4 22 17-7m-11 20 11 2" stroke="#e8895c" strokeWidth="4" />
        <path d="M332 233q-23-28 14-27t41 20" />
        <path d="M313 242q2-22 26-21t34 21q-21 9-60 0Z" fill="#ffbb93" />
        <path d="M341 222q-5 3-6 10" />
        <path d="M60 194q2-47-23-70m23 69q7-43 40-52" />
        <path d="M55 166q-32 0-39-29 27 3 39 29Zm14 3q32-4 39-32-30 3-39 32Z" fill="#71a16d" />
        <path d="M32 188h61l-8 52q-21 9-46 0Z" fill="#e8895c" />
        <rect x="27" y="180" width="71" height="15" rx="5" fill="#ffbb93" />
        <g transform="translate(36 119)" fill="#ffc450">
          {[0, 60, 120, 180, 240, 300].map(a =>
            <ellipse key={a} cy="-12" rx="7" ry="11" transform={`rotate(${a})`} strokeWidth="1.6" />
          )}
          <circle r="8" fill="#9c542f" />
        </g>
      </svg>
    </section>
  )
}

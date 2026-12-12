import type { Name } from '../shared/contract.ts'

type ArtProps = { className?: string }

export function Mark({ className }: ArtProps) {
  return <img src="/mark.svg" className={className} width="44" height="44" alt="" />
}

export function Avatar({ name, className }: ArtProps & { name: Name }) {
  const sam = name === 'Sam'
  return <svg className={className} width="32" height="32" viewBox="0 0 40 40" aria-hidden>
    <circle cx="20" cy="20" r="20" fill={sam ? '#f4c7a1' : '#d1d9fa'} />
    {sam ? <path fill="#493227" d="M9 22Q3 16 9 12Q8 6 14 7Q18 1 23 6Q31 3 31 10Q37 12 31 23Z" />
      : <path fill="#232f32" d="M4 29Q9 23 9 13Q12 3 20 5Q30 3 32 17L36 28Q25 37 4 29" />}
    <path fill={sam ? '#276255' : '#df764d'} d="M5 34Q9 27 20 27T35 34Q20 46 5 34" />
    <path fill={sam ? '#cc7e53' : '#fabf92'} d="M11 19Q15 19 17 12Q23 17 29 15L29 20Q34 17 31 23L28 24Q24 33 16 29Q12 27 11 24Q6 24 8 20Z" />
    <path fill="none" stroke="#37271d" strokeLinecap="round" strokeWidth="1.6" d="M17 20v1m7-1v1m-5 4q2 2 4 0" />
  </svg>
}

// The trattoria is drawn as one little ink print. Reuse the same cuts for
// repeated details, with slight changes in position and angle.
export function Restaurant({ className }: ArtProps) {
  return <svg className={className} viewBox="0 0 390 224" fill="none" aria-hidden>
    <defs>
      <filter id="ink" x="-4%" y="-5%" width="108%" height="110%" colorInterpolationFilters="sRGB">
        <feTurbulence type="fractalNoise" baseFrequency=".25" numOctaves="3" result="grain" />
        <feDisplacementMap in="SourceGraphic" in2="grain" scale="1.8" xChannelSelector="R" yChannelSelector="G" />
      </filter>
      <pattern id="shingles" width="10" height="8" patternUnits="userSpaceOnUse" patternTransform="skewX(-25)">
        <rect width="10" height="8" fill="#df8052" />
        <path d="M0 2Q5 5 10 2M0 2V10" stroke="#934932" strokeWidth="1" />
      </pattern>
      <pattern id="checks" width="8" height="8" patternUnits="userSpaceOnUse">
        <rect width="8" height="8" fill="#fff7de" />
        <path d="M2 0v8M0 2h8" strokeWidth="4" stroke="#e05a39" opacity=".55" />
      </pattern>
      <g id="chair" stroke="#683d28" strokeWidth="2.4" strokeLinecap="round">
        <path d="M-8 0l4 36M9 1l-4 35M-7 2Q0-1 8 2M-6 9Q0 6 8 9M-5 20l12 1M-5 29l11-1" />
        <path fill="#ef9359" d="M-7 16l17-1 2 4-18 2z" />
      </g>
      <g id="table">
        <path d="M-15 0l2 26M15 1l-3 25" stroke="#423727" strokeWidth="2.6" />
        <path fill="url(#checks)" stroke="#9c4731" d="M-17-1q17-3 35 0l5 17q-6 3-13 0l-26 2-6-3Z" />
        <path d="M-3-2l-2-9 8 1-1 8" fill="#30624a" />
        <path d="M-2-10l-3-7m5 7 4-6m-4 6v-10" stroke="#316447" />
        <path d="M-6-15q-4-6 2-5l3-3 3 4q7-3 4 5" fill="#d95831" />
        <path d="M-13-2h5m-2 0v-5m-3-4q1 9 5 0Z" stroke="#8f6a48" strokeWidth=".9" fill="#ffeac2" />
      </g>
      <g id="sprig" fill="currentColor">
        <path d="M0 0Q-8-13 1-23Q4-16 0 0M0-2Q7-18 15-15Q13-7 0-2M-3-4Q-16-4-18-15Q-6-12-3-4M2 0Q12-6 20-2Q14 4 2 0" />
      </g>
      <g id="pot">
        <use href="#sprig" transform="translate(0 -19) rotate(-20)" color="#577841" />
        <use href="#sprig" transform="translate(4 -19) rotate(29) scale(.84)" color="#254c36" />
        <path d="M-11-19H10L7 0h-14z" fill="#ce6942" stroke="#783a26" />
        <path d="M-13-21l25-1-1 5-23 1Z" fill="#f39b61" stroke="#854630" />
      </g>
      <g id="window">
        <path d="M0 48V13C0-6 34-6 34 13V48Z" fill="#224d3d" stroke="#303d2d" strokeWidth="2" />
        <path d="M4 38V14C4-1 29-1 30 14V38Z" fill="#f5a853" />
        <path d="M17 0v38M1 17h30" stroke="#67502d" strokeWidth="2.5" />
        <path d="M8 17v8M5 28l3-5 4 6H4M24 17v5m-3 4 3-6 4 6H21" stroke="#ffefac" strokeWidth="1.6" fill="#fff5ac" />
        <path d="M5 38v-6h3v4h4l2-6 2 8m4 0 2-8 2 7 4-4v5" fill="#7b4c2b" />
      </g>
      <g id="light"><path d="M0 0v4" stroke="#394029" /><path d="M-2 4h4l1 4-3 2-3-2Z" fill="#ffc043" stroke="#b77225" /></g>
    </defs>
    <g filter="url(#ink)" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="292" cy="86" r="62" fill="#ffe8ad" />
      <g fill="#98a873">
        <path d="M301 169q-20-31 2-123 21 83 8 125m20-4q-17-42 5-108 17 71 4 111" />
        <path d="M37 181q7-41 26-25 4-49 32-25v59M282 154q31-48 50 1 12-44 26-11 25-5 18 34l-86 9" fill="#bdc583" />
      </g>
      <path d="M27 198q16-12 88-11l166-3q102-3 100 10l-12 5-109 6-119 4-91-4Z" fill="#e8d5a7" />
      <path d="M156 45V17l21-1v30M240 46l1-25h17v26" fill="#f3bc7d" stroke="#94522e" />
      <path d="M152 15l28-1m58 6 23-1" stroke="#b45c36" strokeWidth="5" />
      <path d="M98 72l17-34 150-4 28 32-6 124-181 1Z" fill="#ffe4ad" stroke="#6e4a30" strokeWidth="1.6" />
      <path d="M264 36l30 28-5 126-27 1Z" fill="#e09a66" />
      <path d="M112 36l154-5 34 40-211 2z" fill="url(#shingles)" stroke="#9e5332" strokeWidth="2.4" />
      <path d="M92 75l206-2" stroke="#753f28" strokeWidth="4" />
      <path d="M113 93l150-2-2 97-146 2Z" fill="#ffcf8d" />
      <path d="M103 104l10 36 158-5 3-32Z" fill="#9a663b" opacity=".36" />
      <path d="M113 189l153-1M119 174l143-1" stroke="#705637" strokeWidth="3" />
      <use href="#window" transform="translate(124 113) scale(1.2 1.35)" />
      <use href="#window" transform="translate(214 112) scale(1.2 1.35)" />
      <path d="M172 190l1-58q0-17 17-17t17 15v59" fill="#174936" />
      <path d="M177 159v-26q0-12 13-12t12 13v25Z" fill="#fcaf4e" />
      <path d="M190 120v40m-13-21 26 1M176 165h26v19h-25Z" stroke="#31563c" strokeWidth="2" />
      <path d="M177 169v13h24v-13zM167 190h47" stroke="#a3834d" strokeWidth="1.8" />
      <circle cx="201" cy="163" r="1.8" fill="#f8cc61" />
      <path d="M106 93h166l12 22-185 1z" fill="#fff7dd" stroke="#344a32" />
      {Array.from({ length: 15 }, (_, i) => {
        const x = 99 + i * 12.3
        return <path key={i} d={`M${106 + i * 11.1} 93h11.1L${x + 12.3} 115v4q-6 9-12.3 0v-4Z`}
          fill={i % 2 ? '#fff6d8' : '#38724f'} stroke="#365035" strokeWidth=".8" />
      })}
      <path d="M107 93q87 1 165-1m-172 23 183-1" stroke="#375635" strokeWidth="1.6" />
      <path d="M150 91l2-16 75-1 1 17Z" fill="#fff4cb" />
      <text x="190" y="89" fill="#224937" textAnchor="middle" fontFamily="'Fraunces Variable', Georgia, serif" letterSpacing="3" fontWeight="800" fontSize="15">OLIVE</text>
      <path d="M89 53q-17 60 58 100M283 91q44 23 81-26" stroke="#574e2f" strokeWidth="1.3" />
      {[[290,94],[304,97],[320,95],[335,89],[349,79],[359,71],[101,112],[110,126],[124,137]].map(([x,y]) => <use key={x} x={x} y={y} href="#light" />)}
      <path d="M69 186q-2-55 14-96l-15 31-14-27 13 40-7 54Z" fill="#785836" stroke="#664026" strokeWidth="2" />
      <path d="M65 169q20-44 35-48m-36 29Q54 132 39 123m31-10 19-35M66 139l-6-63" stroke="#775334" strokeWidth="3" />
      {Array.from({ length: 51 }, (_,i) => {
        const a = i * 2.4, r = Math.sqrt(i) * 6.7
        return <use key={i} href="#sprig" color={['#1d5136','#6e893c','#4e783b','#889644','#456737'][i % 5]} transform={`translate(${69+Math.cos(a)*r*1.1} ${92+Math.sin(a)*r}) rotate(${i*79}) scale(${.65 + i%4*.14})`} />
      })}
      {[[35,88],[54,63],[75,45],[60,104],[46,120],[93,89],[102,115],[82,125],[111,68],[28,111]].map(([x,y]) => <ellipse key={x} cx={x} cy={y} rx="3.7" ry="4.8" fill="#ffd553" stroke="#91612b" strokeWidth=".6" transform={`rotate(30 ${x} ${y})`} />)}
      <use href="#pot" x="45" y="191" />
      <use href="#pot" x="163" y="193" />
      <use href="#pot" transform="translate(276 192) scale(1.3)" />
      <use href="#pot" x="356" y="187" />
      <g transform="translate(108 177)">
        <use href="#chair" transform="translate(-26 -11) rotate(-7)" />
        <use href="#chair" transform="translate(26 -10) scale(-1 1) rotate(-7)" />
        <use href="#table" />
      </g>
      <g transform="translate(320 171) scale(.95)">
        <use href="#chair" transform="translate(-25 -12) rotate(-7)" />
        <use href="#chair" transform="translate(25 -10) scale(-1 1) rotate(-7)" />
        <use href="#table" />
      </g>
      <path d="M235 170l12 34m-18-32-7 33 24-1-4-32z" fill="#254f3c" stroke="#a26539" strokeWidth="3" />
      <path d="M231 177h8m-10 6h10m-9 5h6m-9 4h12" stroke="#fff8d8" strokeWidth="1.2" />
      <path d="M42 202H11m42 6h24m36 2 41-1m27-6h24m64-2 85-1m-60 6h27" stroke="#a28b5d" />
      <path d="M30 35q8-3 11 2 3-7 12-7m205-18q5-1 8 4 2-6 8-7m60 19q6-2 9 2 2-6 8-7" stroke="#3e5836" strokeWidth="1.8" />
    </g>
  </svg>
}

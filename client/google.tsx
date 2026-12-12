import { createRoot } from 'react-dom/client'
import '@fontsource-variable/dm-sans/index.css'
import '@fontsource-variable/fraunces/full.css'
import './aurelia.css'
import GoogleConnection from './GoogleDialog.tsx'

// A separate entry keeps replay, analytics and visitor scripts off this page.
// Forget the fragment before rendering, including on a second link in this tab.
const root = createRoot(document.getElementById('root')!)
let visit = 0
function openLink() {
  const fragment = location.hash.slice(1)
  history.replaceState(null, '', location.pathname)
  root.render(<GoogleConnection key={++visit} fragment={fragment} />)
}

openLink()
window.addEventListener('hashchange', openLink)
window.addEventListener('pageshow', event => { if (event.persisted) openLink() })

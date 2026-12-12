import posthog from 'posthog-js'

const token = import.meta.env.VITE_POSTHOG_PROJECT_TOKEN as string | undefined
const host = import.meta.env.VITE_POSTHOG_HOST as string | undefined
export const consentKey = 'aurelia_analytics'
export type CookieChoice = 'granted' | 'denied'

if (token && host) {
  posthog.init(token, {
    api_host: host,
    defaults: '2025-05-24',
    // Treat pending consent as cookieless from the very first pageview. The SDK
    // still distinguishes an unanswered banner from an explicit decline.
    cookieless_mode: 'on_reject',
    opt_out_capturing_by_default: true,
    consent_persistence_name: consentKey,
    cross_subdomain_cookie: false,
    mask_all_text: true,
    mask_all_element_attributes: true,
    capture_exceptions: true,
  })
}

export function cookieChoice(): CookieChoice | 'pending' {
  if (token && host) return posthog.get_explicit_consent_status()
  // Builds without PostHog still remember the preference in the same format.
  try {
    const value = localStorage.getItem(consentKey)
    if (value === '1') return 'granted'
    if (value === '0') return 'denied'
  } catch { /* Storage may be unavailable in private webviews. */ }
  return 'pending'
}

export function chooseCookies(choice: CookieChoice) {
  if (token && host) {
    if (choice === 'granted') posthog.opt_in_capturing()
    else posthog.opt_out_capturing()
    return
  }
  try {
    localStorage.setItem(consentKey, choice === 'granted' ? '1' : '0')
  } catch { /* The banner keeps the choice for this page. */ }
}

export default posthog

# Joining aurelia’s browser

Text **connect Google Messages** in a private conversation. aurelia opens a cloud browser at Google Messages and texts a one-use link. Open it, select **join aurelia’s browser**, sign in with Google, and approve the device on your phone. Check the account and origin inside the live window. Never share the invitation, password or pairing challenge.

Open a chat, then select **hand back to aurelia**. The window remains interactive. **Pause aurelia** stops further scans and discards results of any in-flight scan. **Reconnect view** refreshes the viewer without creating a new browser. Closing the viewer leaves the agent in its current state. Text the original command to pause and rejoin the same active session with a fresh link. **End session** revokes app access and queues remote shutdown. Unpair the browser in Google Messages on your phone to remove the device.

## Configuration

The shared browser is disabled by default. Configure the following server variables in the deployment secret store.

- `PUBLIC_BASE_URL` must be `https://aurelia.amber.systems`.
- Reuse `LUXOR_MODE=live`, `LUXOR_API_KEY` and `LUXOR_BROWSER_IMAGE`. The guest image needs Chromium, Playwright Core and Node. Simulated link checks never launch a sign-in browser.
- Every phone number can request its own session by private text. New sessions share the existing `LUXOR_DAILY_LIMIT` with link checks, with one launch per minute per owner. Remote browser time can incur charges.
- The existing Linq webhook, outbox and single worker must be running. No Google OAuth scopes or callback changes are needed for device pairing.

The existing aurelia VM relays keyboard, pointer and screen data to an isolated Luxor Chromium session using the private SDK process stream. No guest port or public debug URL is exposed. The viewer shows the page viewport and provides tab selection, scrolling, keyboard entry and full screen. Press Escape to move keyboard focus back to the handoff button. On phones use the keyboard field under the view. Only the Google Accounts and Messages origins accept input.

The relay handles sensitive input including sign-in keystrokes. Use TLS and disable request/response body capture for the handoff routes at every proxy. The application does not persist frames or keystrokes. The guest has no injected secrets, no inbound connections and restricted outbound domains. HTTPS interception is off for sign-in. The existing anonymous Luxor checker remains separate.

The process stream lives in one server process. Restarting it interrupts the session. The guest has a 15-minute hard limit. The next worker check clears an interrupted session. Request a new link to start again.

## Scope and limits

The worker checks up to 60 rendered texts in the open chat and 25 rendered conversation previews every 15 seconds while running. It never opens other chats or sends replies through Messages. Keyword and date rules highlight potential appointments, changes, plans and commitments. Confirm the latest information before using an editable one-hour calendar draft in the viewer’s local time zone. Saving in Google Calendar is a separate user action.

Findings are in server memory for this session only. The database stores the provider session ID, control state and hashed invitation credentials. The private outbound text itself contains the initial invitation. No login form values, cookies or raw chat transcripts are requested by the agent. The browser ends after at most 15 minutes. STOP, plan removal and revision changes block further reads and trigger cleanup on the next worker check. There is no ongoing inbox sync after expiry.

Google may reject a hosted browser login. Changes to the Google Messages page can break text detection. Automated tests use synthetic pages and simulate the Luxor transport. Live Google pairing requires a separate authorized test.

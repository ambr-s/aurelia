# aurelia

aurelia watches for changes to plans and promises, works out who needs an
update, and asks before sending a message.

Try the dinner replay. Olive moves the booking from 19:30 to 18:30. Jo has
already confirmed the earlier time. Sam still expects 19:30. Inspect the
evidence, edit the draft for Sam, then approve or decline it. The replay
simulates delivery and replies. It never sends a real text.

## Run locally

Use Node.js 22.18 or later and npm. In a fresh clone, run these commands
from the repository root in a POSIX shell.

```sh
npm ci
env -i PATH="$PATH" HOME="$HOME" DOTENV_CONFIG_PATH=/dev/null \
  DATABASE_URL=memory:// LUXOR_MODE=simulated HOST=127.0.0.1 PORT=4396 \
  node --import tsx server/index.ts --dev
```

Open [localhost on port 4396](http://127.0.0.1:4396). This starts the app
and worker with an in-memory database, local text parsing and simulated
link checks. No account or API keys are required. Stop with Ctrl+C to
discard the session.

The regular `npm run dev` command loads local environment settings and
starts the worker. Keep credentials out of Git. See the
[configuration template](.env.example) before enabling live integrations.

## Check a fresh clone

```sh
npm run check
npm test
npm run build
npx playwright install chromium
npm run test:browser
```

Playwright starts its own server on port 4173 and tests desktop and mobile
layouts. Set `AURELIA_E2E_PORT` to choose another free port.

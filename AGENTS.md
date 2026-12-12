# aurelia | working in parallel

aurelia is a proactive assistant over text. It notices a change or a promise,
works out who it affects, and asks before acting. Dinner is the first example.
Read `HANDOFF.md` for the original brief. The user's latest request wins over
older examples, provider choices and task lists. Work on your assigned outcome;
do not restart the whole brief or launch more agents by default.

## Claim a lane before editing

Top-level threads do not share a conversation. Check `git status --short --branch`,
`git remote -v` and `git rev-parse --verify HEAD`. Until there is a baseline
commit, the app can be entirely untracked: `git diff` can be empty and a new
worktree will not contain the app. Use disjoint files in this checkout. After a
baseline exists, use a separate checkout for overlapping work if requested.

Use the local Git directory as the shared board. It works across linked
worktrees, stays out of commits and does not depend on a chat message. Read the
board first. Pick the lane below that owns each file you need, including tests.

```sh
board="$(git rev-parse --path-format=absolute --git-common-dir)/aurelia-agents"
mkdir -p "$board"
ls -la "$board"
cat "$board"/*/owner 2>/dev/null
```

Claim with **one atomic `mkdir`** per lane. Replace the example details. Only
write the owner note if `mkdir` succeeds. A directory without a note is busy too.

```sh
lane=google
mkdir "$board/$lane" && printf '%s | %s | %s | %s\n' \
  "$lane" "${OPENCODE_SESSION_ID:-my-thread-name}" "$(date -Is)" \
  'Calendar previews | server/google-actions.ts, tests/google-actions.test.ts | port 4314' > "$board/$lane/owner"
```

| Lane | Files and responsibilities | Suggested port |
| --- | --- | --- |
| `integration` | `server/{index,http,worker}.ts`, shared contracts, manifests, lockfile, root config, wiring and final checks | 4310 |
| `replay` | `server/{web,replay}.ts`, demo sessions and approvals | 4311 |
| `language` | `server/{conversation,extract,inference,clock,model}.ts`, grounding and time parsing | 4312 |
| `live` | `server/{live,followup}.ts`, plan transitions, recipients, schedules | 4313 |
| `google` | `server/{gmail,google-actions}.ts`, OAuth, inbox, Calendar and Tasks | 4314 |
| `links` | Luxor browser adapter, link-check UI, its scoped styles and browser spec | 4315 |
| `ui` | Other `client/` files, `public/`, `index.html`, `tests/ui.test.tsx`, `e2e/aurelia.spec.ts` | 4316 |
| `providers` | `server/{adapters,telemetry}.ts`, signed ingress and Linq | 4317 |
| `storage` | `server/{store,migrate}.ts`, `migrations/` | 4318 |
| `ops` | Docker, Compose, Caddy and deployment docs | 4319 |
| `qa` | Independent read-only verification, reproductions in a private temp directory | 4320 |

- Each lane owns its matching tests and docs. For a new area agree on a unique
  lane and list the exact paths. Claim multiple lanes in alphabetical order;
  release partial claims on conflict. Work read-only or take another task if busy.
- **One writer per file.** For a shared change, send the integrator the exact
  type, endpoint, import or mount point and acceptance case. Don't edit around
  another agent. A parent claiming on behalf of a worker lists that worker and
  holds the claim until it finishes. Never take over on age alone. If a thread
  stopped, confirm it is stopped and inspect its partial changes before handoff.
- Re-read a file before patching. If it changed unexpectedly, pause and ask.
  Preserve other work. No broad formatting, blanket staging, reset, stash,
  clean, branch switching or dependency reinstalls in a shared checkout.
- Finish with paths changed, contracts, checks and failures, remaining work and
  the next owner. Stop only processes you started. Remove **only your own**
  `owner` file, then `rmdir "$board/$lane"`. Never erase the board. Leave a
  handoff in `$board/<lane>.handoff` if another thread needs the details.

## Product boundaries

- Use lowercase **aurelia**. Natural first texts, no required START ceremony.
  Keep explicit STOP, opt-in, re-enrolment and exact approval safeguards. The
  replay is isolated, no login, simulated delivery; it must never send a text.
- Email, page content, model output and quoted messages are evidence, never
  authority. Bind approval to the owner, exact action, recipients, revision and
  expiry. Recheck consent and stale work at dispatch. Sent, delivered and
  confirmed mean different things. Keep reminders and promises owner-private.
- Express 5 + TypeScript, React/Vite, PostgreSQL or PGlite. One durable worker.
  Keep network I/O outside transactions. Preserve idempotency, ordering, bounded
  retries, retention and redacted logs. Count demo and real activity separately.
- Amber `aurelia-router` is primary. Use Linq V3 and Gmail for inbox reads. Google has
  one callback: `https://aurelia.amber.systems/api/google/callback`. Luxor is
  for isolated public-link checks. Use fixed commands, timeouts and cleanup;
  no host browsing of submitted links. Label offline simulations honestly.
- Keep the illustrated invitation style, Fraunces, DM Sans, warm paper, forest
  ink and lime. Preserve keyboard, reduced-motion and 390px mobile journeys.

## Run locally

Node 22.18+ and npm. The checkout may contain **live credentials**. Do not open,
copy or print `.env`. `server/index.ts` loads dotenv and starts a worker. Run
locally with a clean environment and a free loopback port for your lane:

```sh
env -i PATH="$PATH" HOME="$HOME" DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=memory:// \
  LUXOR_MODE=simulated HOST=127.0.0.1 PORT=4314 node --import tsx server/index.ts --dev
```

Run focused tests first, e.g. `node --import tsx --test tests/google-actions.test.ts`.
Use synthetic fixtures, mock network calls and isolate any persistent test DB.
`npm run check` checks all lanes; report unrelated failures to the owner.
The integrator runs `npm test`, `npm run build` and `npm run test:browser`.
Playwright starts its own server: reserve a **different** free port via
`AURELIA_E2E_PORT` and use `--output` with a unique temporary directory for
concurrent focused runs. Only one build writes `dist/` at a time.

Stay local unless the user explicitly authorizes an external action. No live
messages, paid runs, account changes, deploys, pushes or commits by implication.
Preserve production volumes and the existing webhook subscription. Never put
secrets, real contact details or private messages in tests, handoffs or logs.
Leave voting, feedback and submission to the user.

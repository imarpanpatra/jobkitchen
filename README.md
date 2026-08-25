# JobKitchen

**AI Job Application Tracker** - AIM Code Kitchen Season 01, Track 03.
Presented by Google Cloud.

Log applications, generate cover letters and follow-ups that are grounded in the
letters that actually worked, and get nudged before a deadline passes. Built to
ingest the evaluation datasets end to end, on Google Cloud only.

> Created at Code Kitchen Season 01.

**Live:** <https://jobkitchen-415764357778.us-central1.run.app>

Deployed to Cloud Run in the Code Kitchen sandbox project. That sandbox is
temporary and is deleted when its timer expires, taking the URL with it - so if
the link is dead, the build still stands on its own: `deploy/cloudshell.sh`
brings the whole stack up in any GCP project in about ten minutes, and the
walkthrough video shows it running.

---

## The thing worth reading first

The track brief specifies the evaluation dataset like this:

```
<id>, <from>, <to>, <type>, <description>

1, 2026-06-01, 2026-06-30, full-time, Senior Backend Engineer - Python, Bengaluru
```

Count the commas. Five declared columns, **six fields**. The comma before
`Bengaluru` is unquoted, because the location is part of the free-text
description.

Every off-the-shelf CSV parser handles that row one of two ways: it throws on
the column-count mismatch, or it silently keeps six tokens and drops `Bengaluru`
on the floor. The first loses the row. The second loses the location - the most
useful token in it - and never tells you.

So the parser here is hand-written, and the last column of each schema is
declared **greedy**. Overflow tokens are re-joined into it, and the repair is
reported on the row rather than hidden:

```
line 8  id 1  created  repaired: 2 tokens re-joined into "description"
                                 (unquoted comma inside the field)
```

The drafts schema makes the same trick harder, on purpose:

```
<id>, <jobId>, <type>, <contents>, <status>
```

Here the greedy column - `<contents>`, a letter body full of commas - is **not
last**. A merge that ran to the end of the row would swallow `<status>` with it.
The tokenizer absorbs exactly the overflow and stops, leaving the trailing
columns intact - the `greedy` handling in
[`tokenize.ts`](src/server/ingest/tokenize.ts). It is the first thing the test
suite asserts, against the brief's literal rows.

This is the whole thesis of the build: **the pipeline reports what it did to
your data.** Judged on "efficiency and robustness", robustness is not a parser
that never crashes - it is a parser whose every decision is inspectable.

---

## What it does

**Ingest at scale.** Postings and drafts, together or separately, as CSV, TSV,
JSON or JSONL - the format is sniffed. Every row comes back with a verdict:
`created`, `updated`, `unchanged`, `quarantined` or `rejected`, plus a reason
code and a plain-English detail.

- **Idempotent.** Document ids derive deterministically from
  `(ownerId, sourceId)`. Post the same dataset twice and the second run reports
  `unchanged` on every row instead of doubling the corpus.
- **Forward references.** A draft's `<jobId>` resolves against the postings in
  the same request first, then against storage - so the two files may arrive in
  either order.
- **Quarantine, not silence.** A draft pointing at a posting that exists nowhere
  is stored, flagged `unresolved_job_reference`, and excluded from the exemplar
  pool. It is never dropped.
- **Dry run by default.** Full parse, full reference resolution, full report,
  zero writes. Validating a dataset should not be destructive.
- **It closes the loop.** The datasets describe postings and letters but never
  applications - so a posting that carries drafts is read as pursued and gets a
  tracked application, dated from the posting's own `<from>` rather than the
  import time. Every inference is reported and stamped `by: 'ingest'`, so it is
  never mistaken for something the user logged. Without this the pipeline would
  end half-connected: drafts stored, funnel empty, nudge engine with nothing to
  evaluate.

**AI drafts grounded in outcomes.** Cover letters and follow-ups are generated
from the posting, the candidate profile, and *retrieved past drafts weighted by
what happened to them*. A letter attached to an application that reached Offer
is the strongest signal in the corpus; a rejected one is passed to the model as
an explicit **counter-example** ("do not reproduce its structure"), not as
undifferentiated context. Every generated draft shows which prior letters shaped
it and why.

**A match score, and the gaps behind it.** Gemini extracts the skills a posting
asks for; the profile says what you have. The comparison is done in code, not by
a second model call - so the number is reproducible, free, and explainable token
by token. Skill names are normalised and aliased first, because "Node.js",
"NodeJS" and "Node" are one skill, and someone who listed "AWS" can work with
"AWS Lambda". Containment is whole-token, so **"Java" never matches
"JavaScript"** - the substring version of that check would score it 100% and be
confidently wrong, which is the same failure the parser exists to prevent. An
unanalysed posting scores `null` and says why, rather than rendering 0%: "not
scored yet" and "you match none of these" are different facts.

**A real status machine.** Applied → Interview → Offer → Reject, with the legal
moves enforced server-side. Interview is re-enterable (round two is still
Interview) and the repeat is recorded. Reject is terminal - an illegal move
returns 409 with the reason, and the UI prints that sentence.

**Scheduled nudges.** Cloud Scheduler drives a daily sweep. Five rules fire on
silence, deadlines, unsent drafts and stale offers. Nudge ids derive from
`(application, rule, due date)`, so the sweep can run twice and the user still
sees one reminder - a scheduler that produces duplicate nudges trains people to
ignore all of them.

**Outcome analysis that refuses to over-claim.** Once there is history, the
Insights tab reports which kinds of role actually convert - by employment type,
seniority and domain - and recommends where to focus. The discipline is in what
it *won't* say: nothing is claimed below five tracked applications, a segment is
never compared until it has three of its own, every insight carries the numbers
behind it, and confidence is derived from sample size rather than asserted. A
confident percentage drawn from three applications is a lie with a percent sign
on it.

**Asynchronous by default.** The bulk analysis pass publishes one Pub/Sub
message per posting and returns a batch id immediately, rather than holding an
HTTP request open through twenty sequential model calls. Pub/Sub pushes each one
back to the same service over OIDC, the browser polls the batch, and postings
appear as they finish. With no topic configured - local development - it falls
back to running inline, so the feature degrades rather than failing.

The delivery guarantees are the interesting part. Pub/Sub is **at least once**,
so the worker is written to expect duplicates: task ids are deterministic within
a batch, and a delivery for a posting that already carries an analysis is acked
without spending a second model call. Failures use **bounded retry** - the
synchronous path capped concurrency at four because Vertex rate-limits, and
Pub/Sub has no such cap, so a transient 429 is the likely failure and the worker
returns 503 to get redelivery with backoff. After three attempts, counted on the
task document so the number survives across deliveries, it stops and records the
failure rather than replaying a call that costs money every time.

**A cost meter.** Code Kitchen scores an episode round on ROI and cost-to-scale
("Mileage kitna deti hai"). So the dashboard reports measured spend per
generation, from the token counts Vertex actually returned, and extrapolates to
1,000 generations. Not an estimate, not a diagram.

**Light and dark.** The whole palette is one set of `ink-*` tokens, so light mode
redefines what those steps *mean* rather than restyling components - a single
`data-theme` attribute inverts the scale and nothing else in the app knows the
theme changed. That is why the two themes cannot drift apart one component at a
time. The choice is remembered; with none recorded, the operating system decides.

---

## Architecture

```
                        Identity Platform
                         (ID token, uid)
                                │
  browser ── React 19 ──────────┼──────────────────┐
                                ▼                  │
                     ┌──────────────────────┐      │
                     │   Cloud Run service  │      │
                     │  Express + static    │      │
                     └──────────┬───────────┘      │
                                │                  │
     ┌───────────┬──────────┬───┴──────┬───────────┘
     ▼           ▼          ▼          ▼
 ingest/     ai/ (Vertex)  domain/   nudges/
 parse →     analyse job   status ·  5 rules →
 resolve →   retrieve      match ·   idempotent
 BulkWriter  exemplars     insights  upsert
     │       generate      (pure)        ▲
     │            ▲                      │
     │            │ push, OIDC           │
     │            │ /internal/tasks/process
     │      ┌─────┴──────┐               │
     │      │  Pub/Sub   │ ◀── publish, one message per posting
     │      └────────────┘               │
     ▼                                   │
 ┌──────────────────────────────────┐  Cloud Scheduler
 │            Firestore             │  daily 09:00 IST
 │ postings · applications · tasks  │  OIDC → /internal
 │ drafts · nudges · usage          │
 └──────────────────────────────────┘
```

**GCP services**, matching the track's reference stack:

| Service | Used for |
| --- | --- |
| **Cloud Run** | The API and the web app |
| **Firestore** (Native) | All persistence |
| **Identity Platform** | Authentication; `uid` scopes every read and write |
| **Vertex AI - Gemini** | Job analysis, cover letters, follow-ups |
| **Cloud Scheduler** | The daily nudge sweep, OIDC-authenticated |
| **Pub/Sub** | Fans the bulk analysis pass out so model calls never block a request |
| **Cloud Build / Artifact Registry** | `gcloud run deploy --source`, via buildpacks |

### Four decisions that differ from the reference stack, deliberately

**One Cloud Run service, not two.** The track lists a "Cloud Run frontend" and a
"Cloud Run API". This is one container serving both. A second always-on service
doubles the idle footprint and adds a CORS surface, to serve a static bundle
Express already has in memory. On a show that scores cost-to-scale, the cheapest
request is the one that never crossed a network boundary.

**Firestore, where the approach note said Cloud SQL.** The note proposed Cloud
SQL; the track's own service list says Firestore, and the sandbox is temporary
and metered. A Cloud SQL instance bills for every idle hour of a seven-day
window, and needs a VPC connector - the likeliest thing to fail inside a locked
down Classroom project. Firestore is serverless, scales to zero, and needs no
networking. The relational shape the datasets imply (`drafts.jobId → postings.id`)
is enforced in the ingest layer instead, which is where the quarantine reporting
had to live regardless.

**No Dockerfile.** With none present, Cloud Build uses Google Cloud buildpacks:
they detect Node from `package.json`, run the `build` script, prune
devDependencies, and start the app with the `start` script. That is exactly this
layout, so a hand-written Dockerfile would only be a second description of the
same thing - one more file to keep in sync with `package.json`, and one that
nothing in the toolchain verifies. Docker is never required, locally or
otherwise; the build happens in Cloud Build.

**Cloud Scheduler → Cloud Run directly, not via Cloud Functions.** Cloud
Functions gen2 *is* Cloud Run underneath. Scheduler invokes the existing service
with an OIDC token, which removes a deploy target without removing a capability.

### What changed between the approach note and the build

The qualifying approach note described a slightly different system. Everything
it promised is here, with one substitution - recorded openly, because a reader
holding both documents deserves the reasoning rather than a silent gap.

| From the note | In the build | Why |
| --- | --- | --- |
| Cloud SQL for PostgreSQL | **Firestore (Native)** | The only substitution. The track's own service list names Firestore, and the sandbox is temporary and metered: Cloud SQL bills every idle hour of a seven-day window and needs a VPC connector, the likeliest thing to fail in a locked-down Classroom project. The relational constraint (`drafts.jobId → postings.id`) is enforced in the ingest layer, which is where the quarantine reporting had to live anyway. |
| Match score | **Built** - `domain/match.ts` | Computed in code rather than by a second model call, so it is reproducible and free. |
| Skill-gap identification | **Built** - per posting, and aggregated across all of them | A gap that recurs across nine postings is worth study time; one that appeared once is noise, so gaps are ranked by frequency. |
| Historical outcome analysis → patterns → where to focus | **Built** - `domain/insights.ts`, the Insights tab | With explicit sample floors, so it stays quiet rather than inventing a trend. |
| Pub/Sub for asynchronous processing | **Built** - `queue/pubsub.ts`, push subscription over OIDC | Published over REST rather than adding a second client library and its gRPC stack to send one JSON body. |
| Firebase Authentication | **Identity Platform** | The same product - Identity Platform is its enterprise tier, and the browser uses the Firebase SDK against it. |

Both `match.ts` and `insights.ts` are pure functions with no I/O, which is why
their 23 tests need no network, no emulator and no credentials.

### The note's edge cases, and where each one lives

| Claim | Where it is enforced |
| --- | --- |
| Authentication and authorization isolate user data | Every function in [`repo.ts`](src/server/store/repo.ts) takes an `ownerId` and every query filters on it. Routes never build a query themselves, so a forgotten `where('ownerId', …)` cannot become a data leak. **No route anywhere accepts an `ownerId` from the client** - it comes from the verified ID token. |
| Sensitive information is encrypted | Firestore encrypts at rest by default, and every hop is TLS. Nothing is stored that the platform does not already encrypt, and no secret is kept in the image: the Identity Platform config is served at runtime from `/api/health`. |
| AI requests are minimized | Analysis is cached on the posting and only re-runs with `?force=1`; the match score and the entire Insights tab are computed in code with **zero** model calls; and the real spend is metered from Vertex's returned token counts rather than estimated. |
| Asynchronous processing prevents slow AI operations from blocking users | The Pub/Sub fan-out above. A bulk pass returns `202` in milliseconds instead of holding a request open through twenty model calls. |
| Cloud Run enables scaling with demand | `min-instances=0`, `max-instances=4`. It scales to zero between demos, which is also why the idle cost of a second service was not worth paying. |

---

## Running it locally

No GCP project and no credentials needed for the tests.

```bash
npm install
npm test          # 126 tests, no network, no emulator
npm run typecheck # server + web
```

To run the app against the Firestore emulator:

```bash
cp .env.example .env          # DEV_AUTH_BYPASS=1 skips Identity Platform
npx firebase-tools emulators:start --only firestore
npm run dev                   # api :8080, web :5173
```

`DEV_AUTH_BYPASS` refuses to activate when `NODE_ENV=production`, so it cannot
be the reason a deployment is open.

## Deploying

One pasteable block in Cloud Shell. See [`deploy/README.md`](deploy/README.md).

```bash
git clone <this repo> && cd jobkitchen
bash deploy/cloudshell.sh
```

---

## Trying the pipeline

`data/` ships two datasets.

**`job-postings.csv` + `drafts.csv`** - 12 postings and 15 drafts in the brief's
exact schema, including its two literal sample rows. This is the happy path: 27
rows, 0 rejected.

**`edge-cases-postings.csv` + `edge-cases-drafts.csv`** - a deliberately hostile
set. Every row is a real failure mode of a naive import, and every one has a
defined verdict:

| Row | What it is | Verdict |
| --- | --- | --- |
| 101 | Two unquoted commas in `<description>` | `created`, repair reported |
| 102-104 | `Full Time` / `FULLTIME` / `Contractor` | `created`, normalised |
| 105 | `<from>` is `not-a-date` | `created` without an open date |
| 106 | `2026-02-30` | `created`, flagged as not a real date |
| 107 | `<to>` precedes `<from>` | `created`, dates swapped, reported |
| 108 | `gig-ish` employment type | `created` as `unknown` - never guessed |
| 109 | Empty `<description>` | `rejected` |
| 111 | No `<id>` | `rejected` - cannot be de-duplicated |
| 112 | The same `<id>` twice | second row `quarantined` |
| 113 | `15/07/2026` | `created`, read as dd/mm/yyyy, reported |
| 203 | Letter body ending in the word "sent" | `created` - not mistaken for `<status>` |
| 205 | `<jobId>` 9999, which exists nowhere | `quarantined`, stored anyway |

Both ship with the deployment and load from the **Ingest** tab in one click -
*Evaluation dataset* or *Hostile dataset* - with *Dry run* ticked by default.

Or over HTTP:

```bash
curl -X POST "$URL/api/ingest" \
  -H "Authorization: Bearer $ID_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"dryRun":true,"datasets":[{"kind":"job_postings","text":"1, 2026-06-01, 2026-06-30, full-time, Senior Backend Engineer - Python, Bengaluru"}]}'
```

---

## API

All routes are owner-scoped by the `uid` on the verified ID token. **No route
anywhere accepts an `ownerId` from the client.**

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/health` | Model in use, region, Identity Platform config |
| `GET` | `/api/samples` · `/api/samples/:id` | The bundled datasets, so the live app can demo itself |
| `POST` | `/api/ingest` | The evaluation entry point. `dryRun` supported |
| `GET` | `/api/jobs` | Ingested postings, each with its computed match score and gaps |
| `POST` | `/api/jobs/:id/analyse` | Gemini structured extraction, cached |
| `POST` | `/api/jobs/analyse-all` | Publishes to Pub/Sub and returns 202 with a batch id; falls back to bounded-concurrency inline when no topic is set |
| `GET` | `/api/batches/:id` | Progress of one async batch, for the poller |
| `GET` | `/api/insights` | Funnel, segment conversion, recurring gaps, recommendations |
| `GET/POST` | `/api/applications` | List / start tracking |
| `PATCH` | `/api/applications/:id` | Status move; 409 with a reason if illegal |
| `GET` | `/api/drafts` | Imported and generated |
| `POST` | `/api/drafts/generate` | Returns the exemplars that informed it |
| `PATCH` | `/api/drafts/:id` | Mark sent - this is what resets the nudge clock |
| `GET` | `/api/nudges` · `/api/nudges/rules` | Inbox, and the live rule list |
| `POST` | `/api/nudges/run` | This account's sweep, on demand |
| `GET` | `/api/usage` | Measured token spend |
| `POST` | `/internal/nudges/sweep` | Cloud Scheduler only, OIDC verified |
| `POST` | `/internal/tasks/process` | Pub/Sub push only, same OIDC verification |

---

## Tests

126 tests. No network, no emulator, no credentials, no JDK.

```
tests/parse.test.ts        32  the brief's literal rows, every malformed shape, line numbering
tests/rules.test.ts        26  nudge rules, idempotency, status machine, retrieval
tests/ingest.test.ts       11  the full service against the real files in data/
tests/persistence.test.ts  14  the write path, against an in-memory Firestore
tests/match.test.ts        23  skill matching, gap detection, outcome analysis
tests/queue.test.ts        17  Pub/Sub message encoding and batch state
```

The ingest tests run the **whole pipeline** - parse, de-duplicate, resolve
references, report - in dry-run mode, which touches Firestore not at all. So the
code path the evaluator exercises is the code path under test.

The persistence suite goes further and holds the README's own claims honest. It
swaps a small in-memory double in through `setDb()` and asserts the things this
file asserts: that importing the dataset twice writes **nothing** the second
time, that two owners with identical source ids do not collide, and that the
nudge sweep run twice on the same day raises nothing new. The Firestore emulator
needs a JDK, which would turn "clone and run the tests" into a Java install.

---

## Layout

```
src/server/ingest/    tokenize · schemas · parse · ingest-service
src/server/ai/        vertex (model fallback, cost) · retriever · generate
src/server/nudges/    rules (pure) · runner (the sweep)
src/server/domain/    status machine · skill matching · outcome insights
src/server/queue/     Pub/Sub publish + push decoding
src/server/store/     Firestore access, owner-scoped
src/server/routes/    the HTTP surface
src/web/              React 19 · Vite · Tailwind 4
data/                 the evaluation datasets and the hostile set
deploy/               Cloud Shell deploy, idempotent
```

Anything with a decision in it is pure and lives outside the route handlers, so
it is testable without a socket. Handlers parse, call, and shape.

---

## AI assistance

Built with assistance from Claude (Anthropic) for implementation and review.
Architecture, the problem framing, and every design decision recorded above are
the author's. The runtime AI in the product is Google's Gemini on Vertex AI.

## Author

Arpan Patra - [imarpan.in](https://imarpan.in) · hello@imarpan.in

Created at Code Kitchen Season 01.

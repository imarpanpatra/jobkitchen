# Deploying JobKitchen

Everything runs in **Cloud Shell** in the browser — nothing needs installing
locally.

## The short version

Open Cloud Shell from your sandbox project (the `>_` icon, top right of the
Google Cloud console), then paste this in one go:

```bash
git clone https://github.com/imarpanpatra/jobkitchen.git && cd jobkitchen && bash deploy/cloudshell.sh
```

It prints the live URL when it finishes. First run takes roughly 10 minutes,
most of it waiting on API enablement and the first container build.

Then do the one thing that is a console click and cannot be scripted reliably:

**Identity Platform → Providers → enable Email/Password.**

## How it builds

There is no Dockerfile and Docker is never needed — not on your machine, not
anywhere. `gcloud run deploy --source` uploads the source to **Cloud Build**,
which uses **Google Cloud buildpacks**: they detect Node from `package.json`,
run `npm run build`, drop the devDependencies, and start the container with
`npm start`. `.gcloudignore` keeps `node_modules/` and `dist/` out of the
upload, since both are regenerated in the cloud.

## What the script creates

| Resource | Why |
| --- | --- |
| Cloud Run service `jobkitchen` | The API and the web app, one container |
| Firestore (Native mode) | Postings, applications, drafts, nudges, usage |
| Service account `jobkitchen-run` | Runtime identity — Firestore + Vertex AI only |
| Service account `jobkitchen-sched` | The only principal allowed to call the sweep |
| Cloud Scheduler `jobkitchen-nudges` | Daily 09:00 IST nudge sweep, OIDC-authenticated |
| Pub/Sub topic `jobkitchen-tasks` | Bulk analysis fan-out, one message per posting |
| Pub/Sub subscription `jobkitchen-tasks-push` | Pushes each task back to the service over OIDC |
| Browser API key | Public client identifier for Identity Platform |

The runtime service account gets `datastore.user`, `aiplatform.user`,
`firebaseauth.viewer`, `logging.logWriter` and `pubsub.publisher`. Not editor,
not owner.

## Re-running it

The script is idempotent. Every create is guarded, so a re-run after a failure
picks up where it stopped rather than needing a fresh project.

To ship a code change, that is the whole deploy:

```bash
gcloud run deploy jobkitchen --source . --region us-central1
```

## Configuration

All of it is environment variables on the Cloud Run service, so changing any of
it is an update rather than a rebuild.

| Variable | Purpose |
| --- | --- |
| `GOOGLE_CLOUD_PROJECT` | Firestore and Vertex AI project |
| `GOOGLE_CLOUD_LOCATION` | Vertex AI region, default `us-central1` |
| `GEMINI_MODEL` | Optional. Unset means the fallback chain picks |
| `GEMINI_PRICE_INPUT` / `GEMINI_PRICE_OUTPUT` | Optional. USD per million tokens, if published prices move |
| `FIREBASE_API_KEY` | Browser client identifier (public, not a secret) |
| `FIREBASE_AUTH_DOMAIN` | Usually `<project>.firebaseapp.com` |
| `FIREBASE_PROJECT_ID` | Defaults to `GOOGLE_CLOUD_PROJECT` |
| `SCHEDULER_AUDIENCE` | The service URL; the OIDC audience must match |
| `SCHEDULER_SERVICE_ACCOUNT` | Only this account may call the sweep, and the Pub/Sub push |
| `PUBSUB_TOPIC` | Topic for async analysis. Unset means run inline instead |

The web bundle reads the three `FIREBASE_*` values at runtime from
`/api/health`, deliberately. Baking them in with `VITE_*` vars would make the
image project-specific and force a rebuild for every config change.

## If something goes wrong

**`allUsers` is blocked when deploying.** Some sandbox projects enforce the
domain-restricted-sharing org policy, which refuses the public IAM binding.
Deploy without it and disable the invoker check instead:

```bash
gcloud run deploy jobkitchen --source . --region us-central1 \
  --no-allow-unauthenticated --no-invoker-iam-check
```

**Vertex AI returns 404 for the model.** The region's catalogue differs from the
default chain. Pin one explicitly:

```bash
gcloud run services update jobkitchen --region us-central1 \
  --update-env-vars GEMINI_MODEL=gemini-2.5-flash
```

`/api/health` reports the model the process actually settled on, so check there
first.

**Sign-in says the provider is not enabled.** Identity Platform ships with every
provider off. Turn on Email/Password in the console.

**The scheduler call returns 403.** The OIDC audience must equal the service URL
exactly, including `https://` and no trailing slash. Compare:

```bash
gcloud run services describe jobkitchen --region us-central1 --format='value(status.url)'
gcloud scheduler jobs describe jobkitchen-nudges --location us-central1
```

**Async analysis never completes.** Postings stay queued because Pub/Sub could
not mint the OIDC token for its push. Its own service agent needs permission to
impersonate the caller service account; the script grants this, but a locked-down
project can refuse it. Check for the binding, and confirm deliveries are not
piling up:

```bash
gcloud pubsub subscriptions describe jobkitchen-tasks-push
gcloud iam service-accounts get-iam-policy 
  jobkitchen-sched@$(gcloud config get-value project).iam.gserviceaccount.com
```

Unsetting `PUBSUB_TOPIC` falls back to running the pass inline, which always
works and is only slower:

```bash
gcloud run services update jobkitchen --region us-central1 --remove-env-vars PUBSUB_TOPIC
```

## Cost

At the sandbox's scale this is close to free. The service scales to zero
(`min-instances=0`), Firestore stays inside its free daily quota at this data
size, and the only metered spend is Gemini — which the dashboard reports per
generation from Vertex's own token counts rather than estimating.

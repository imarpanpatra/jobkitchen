#!/usr/bin/env bash
#
# JobKitchen - one-shot deploy into a Google Cloud Skills Boost sandbox.
#
# Run this in Cloud Shell (the >_ icon in the console), from the repo root:
#
#     git clone <your repo url> && cd jobkitchen
#     bash deploy/cloudshell.sh
#
# It is idempotent: every step tolerates the resource already existing, so it is
# safe to re-run after a failure rather than needing a clean project.

set -euo pipefail

# ---------------------------------------------------------------------------
# Settings
# ---------------------------------------------------------------------------
PROJECT_ID="${PROJECT_ID:-$(gcloud config get-value project 2>/dev/null)}"
REGION="${REGION:-us-central1}"
SERVICE="${SERVICE:-jobkitchen}"
RUNTIME_SA="${RUNTIME_SA:-jobkitchen-run}"
SCHEDULER_SA="${SCHEDULER_SA:-jobkitchen-sched}"
TOPIC="${TOPIC:-jobkitchen-tasks}"
SUBSCRIPTION="${SUBSCRIPTION:-jobkitchen-tasks-push}"

if [[ -z "${PROJECT_ID}" || "${PROJECT_ID}" == "(unset)" ]]; then
  echo "No project configured. Run: gcloud config set project YOUR_PROJECT_ID" >&2
  exit 1
fi

RUNTIME_EMAIL="${RUNTIME_SA}@${PROJECT_ID}.iam.gserviceaccount.com"
SCHEDULER_EMAIL="${SCHEDULER_SA}@${PROJECT_ID}.iam.gserviceaccount.com"

echo "==> project ${PROJECT_ID} · region ${REGION} · service ${SERVICE}"
gcloud config set project "${PROJECT_ID}" >/dev/null

step() { echo; echo "==> $*"; }

# ---------------------------------------------------------------------------
# 1. APIs
# ---------------------------------------------------------------------------
step "Enabling APIs (2-3 minutes the first time)"
gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  firestore.googleapis.com \
  aiplatform.googleapis.com \
  cloudscheduler.googleapis.com \
  identitytoolkit.googleapis.com \
  iamcredentials.googleapis.com \
  apikeys.googleapis.com \
  pubsub.googleapis.com

# ---------------------------------------------------------------------------
# 2. Firestore
# ---------------------------------------------------------------------------
# A Native-mode database in the same region as the service. Creating one that
# already exists is an error rather than a no-op, so the failure is swallowed
# deliberately here - this script has to be re-runnable.
step "Creating the Firestore database (skipped if it exists)"
gcloud firestore databases create --location="${REGION}" --type=firestore-native 2>/dev/null \
  || echo "    already exists - continuing"

# ---------------------------------------------------------------------------
# 3. Service accounts
# ---------------------------------------------------------------------------
step "Creating service accounts"
gcloud iam service-accounts create "${RUNTIME_SA}" \
  --display-name="JobKitchen Cloud Run runtime" 2>/dev/null || echo "    ${RUNTIME_SA} already exists"
gcloud iam service-accounts create "${SCHEDULER_SA}" \
  --display-name="JobKitchen Cloud Scheduler caller" 2>/dev/null || echo "    ${SCHEDULER_SA} already exists"

step "Granting roles to the runtime service account"
# Least privilege: Firestore data access, Vertex AI prediction, and the ability
# to verify Identity Platform ID tokens. No project-level editor anywhere.
for ROLE in roles/datastore.user roles/aiplatform.user roles/firebaseauth.viewer roles/logging.logWriter roles/pubsub.publisher; do
  gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
    --member="serviceAccount:${RUNTIME_EMAIL}" \
    --role="${ROLE}" \
    --condition=None >/dev/null
  echo "    ${ROLE}"
done

# ---------------------------------------------------------------------------
# 3b. Pub/Sub topic for asynchronous analysis
# ---------------------------------------------------------------------------
# The bulk analysis pass publishes one message per posting instead of running
# every Gemini call inside one HTTP request. The push subscription is created
# after the deploy, because its endpoint and OIDC audience are the service URL.
step "Creating the Pub/Sub topic"
gcloud pubsub topics create "${TOPIC}" 2>/dev/null || echo "    ${TOPIC} already exists"

# Pub/Sub mints the OIDC token for the push itself, which it can only do if its
# own service agent is allowed to impersonate the caller service account.
# Without this the subscription is created successfully and then silently fails
# to deliver, which is a miserable thing to debug.
step "Letting the Pub/Sub service agent mint OIDC tokens"
PROJECT_NUMBER="$(gcloud projects describe "${PROJECT_ID}" --format='value(projectNumber)')"
PUBSUB_AGENT="service-${PROJECT_NUMBER}@gcp-sa-pubsub.iam.gserviceaccount.com"

# The service agent is created lazily, and enabling the API does not always
# create it before the next command runs. Granting a role to a principal that
# does not exist yet fails, and the failure is easy to miss - the subscription
# is still created and then silently never delivers. Force it into existence
# first; this is a no-op when it already exists.
gcloud beta services identity create --service=pubsub.googleapis.com --project="${PROJECT_ID}" >/dev/null 2>&1 || true
gcloud iam service-accounts add-iam-policy-binding "${SCHEDULER_EMAIL}" \
  --member="serviceAccount:${PUBSUB_AGENT}" \
  --role=roles/iam.serviceAccountTokenCreator >/dev/null 2>&1 \
  || echo "    !! could not grant tokenCreator to ${PUBSUB_AGENT} - async analysis will fall back to synchronous"

# ---------------------------------------------------------------------------
# 4. Identity Platform web API key
# ---------------------------------------------------------------------------
# The browser needs a Firebase Web API key. It is a public client identifier,
# not a secret. If none exists yet, create the Identity Platform tenant in the
# console once (Security > Identity Platform), then re-run.
step "Looking up a browser API key"
# `api-keys list` never returns the secret. keyString is only populated by a
# separate get-key-string call, so asking list for it yields an empty string
# even when the project already has a key - which then creates a fresh key on
# every run. Look the existing one up properly, and only create as a fallback.
API_KEY="${API_KEY:-}"
if [[ -z "${API_KEY}" ]]; then
  EXISTING_KEY="$(gcloud services api-keys list \
    --format='value(name)' --limit=1 2>/dev/null || true)"
  if [[ -n "${EXISTING_KEY}" ]]; then
    API_KEY="$(gcloud services api-keys get-key-string "${EXISTING_KEY}" \
      --format='value(keyString)' 2>/dev/null || true)"
    [[ -n "${API_KEY}" ]] && echo "    reusing the project's existing key"
  fi
fi
if [[ -z "${API_KEY}" ]]; then
  API_KEY="$(gcloud services api-keys create --display-name='JobKitchen web' \
    --format='value(response.keyString)' 2>/dev/null || true)"
  [[ -n "${API_KEY}" ]] && echo "    created one"
fi
# Without a key the browser cannot sign in, and DEV_AUTH_BYPASS refuses to run
# in production - so the app would deploy and be completely unusable. The
# warning is repeated in the closing banner because an 8-minute build scrolls
# this off the screen.
if [[ -z "${API_KEY}" ]]; then
  API_KEY_OK="no"
  echo "    !! Could not obtain an API key automatically."
  echo "    Enable Identity Platform in the console, copy the Web API key, then re-run with:"
  echo "        API_KEY=xxxx bash deploy/cloudshell.sh"
else
  API_KEY_OK="yes"
  echo "    got one"
fi

# ---------------------------------------------------------------------------
# 5. Deploy
# ---------------------------------------------------------------------------
step "Building and deploying to Cloud Run (5-8 minutes the first time)"
gcloud run deploy "${SERVICE}" \
  --source . \
  --region="${REGION}" \
  --service-account="${RUNTIME_EMAIL}" \
  --allow-unauthenticated \
  --cpu=1 \
  --memory=512Mi \
  --min-instances=0 \
  --max-instances=4 \
  --timeout=300 \
  --set-env-vars="GOOGLE_CLOUD_PROJECT=${PROJECT_ID},GOOGLE_CLOUD_LOCATION=${REGION},FIREBASE_PROJECT_ID=${PROJECT_ID},FIREBASE_AUTH_DOMAIN=${PROJECT_ID}.firebaseapp.com,FIREBASE_API_KEY=${API_KEY},SCHEDULER_SERVICE_ACCOUNT=${SCHEDULER_EMAIL}"

SERVICE_URL="$(gcloud run services describe "${SERVICE}" --region="${REGION}" --format='value(status.url)')"
echo "    ${SERVICE_URL}"

# The OIDC audience must equal the service URL, which is only known after the
# first deploy - hence the second, cheap update rather than one big command.
step "Pinning the scheduler audience to the deployed URL"
gcloud run services update "${SERVICE}" \
  --region="${REGION}" \
  --update-env-vars="SCHEDULER_AUDIENCE=${SERVICE_URL},PUBSUB_TOPIC=${TOPIC}" >/dev/null

# ---------------------------------------------------------------------------
# 6. Scheduled nudges
# ---------------------------------------------------------------------------
step "Granting the scheduler permission to invoke the service"
gcloud run services add-iam-policy-binding "${SERVICE}" \
  --region="${REGION}" \
  --member="serviceAccount:${SCHEDULER_EMAIL}" \
  --role=roles/run.invoker >/dev/null

step "Creating the daily nudge sweep (09:00 IST)"
SCHEDULE_ARGS=(
  --location="${REGION}"
  --schedule="0 9 * * *"
  --time-zone="Asia/Kolkata"
  --uri="${SERVICE_URL}/internal/nudges/sweep"
  --http-method=POST
  --oidc-service-account-email="${SCHEDULER_EMAIL}"
  --oidc-token-audience="${SERVICE_URL}"
  --attempt-deadline=300s
)
gcloud scheduler jobs create http jobkitchen-nudges "${SCHEDULE_ARGS[@]}" 2>/dev/null \
  || gcloud scheduler jobs update http jobkitchen-nudges "${SCHEDULE_ARGS[@]}" >/dev/null

# ---------------------------------------------------------------------------
# 7. Pub/Sub push subscription
# ---------------------------------------------------------------------------
# Created last, because both the endpoint and the OIDC audience are the service
# URL. The audience must match exactly - same rule as the scheduler.
step "Wiring the Pub/Sub push subscription to the service"
PUSH_ARGS=(
  --topic="${TOPIC}"
  --push-endpoint="${SERVICE_URL}/internal/tasks/process"
  --push-auth-service-account="${SCHEDULER_EMAIL}"
  --push-auth-token-audience="${SERVICE_URL}"
  --ack-deadline=600
  --message-retention-duration=1d
)
gcloud pubsub subscriptions create "${SUBSCRIPTION}" "${PUSH_ARGS[@]}" 2>/dev/null \
  || gcloud pubsub subscriptions update "${SUBSCRIPTION}" \
       --push-endpoint="${SERVICE_URL}/internal/tasks/process" \
       --push-auth-service-account="${SCHEDULER_EMAIL}" \
       --push-auth-token-audience="${SERVICE_URL}" \
       --ack-deadline=600 >/dev/null

# ---------------------------------------------------------------------------
# Done
# ---------------------------------------------------------------------------
cat <<EOF

===============================================================
  JobKitchen is live

  ${SERVICE_URL}

  Health check:
    curl ${SERVICE_URL}/api/health

  Trigger the nudge sweep by hand:
    gcloud scheduler jobs run jobkitchen-nudges --location=${REGION}

  One step is left and it is a console click:
    Identity Platform > Providers > enable Email/Password
    https://console.cloud.google.com/customer-identity/providers?project=${PROJECT_ID}
===============================================================
EOF

if [[ "${API_KEY_OK}" == "no" ]]; then
  cat <<EOF
  !! NO BROWSER API KEY - sign-in will not work and the app is unusable.
     /api/health will report "firebase": null.
     Enable Identity Platform in the console (link above), copy the Web API
     key, then re-run:  API_KEY=xxxx bash deploy/cloudshell.sh
===============================================================
EOF
fi

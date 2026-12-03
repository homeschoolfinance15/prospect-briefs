#!/usr/bin/env bash
# Deploy Prospect Briefs to Google Cloud Run as two services, built in the cloud from the Dockerfiles:
#   prospect-briefs-api   backend/   FastAPI + Playwright (headless Chromium): collection, AI brief, storage
#   prospect-briefs-web   frontend/  Next.js site; talks to the api with a shared secret
#
# Usage (from anywhere):
#   PROJECT_ID=my-gcp-project ./deploy/gcp/deploy.sh
# Optional environment:
#   REGION=us-central1       Cloud Run region
#   SKIP_WEB=1               deploy only the backend (host the site on Vercel instead; the script prints the
#                            two environment variables to set there)
#   MYSQL_URL=mysql://...    strongly recommended: Cloud Run's disk is temporary, so without a database saved
#                            briefs disappear when the instance restarts (see README, "Deploy to Google Cloud")
#   LLM_API_KEY=...          server-side Gemini key, so visitors get AI verdicts without pasting their own
# Prerequisites: the gcloud CLI, `gcloud auth login`, and a project with billing enabled.
# Re-running the script redeploys both services with the current code.
set -euo pipefail

PROJECT_ID=${PROJECT_ID:?Set PROJECT_ID, e.g. PROJECT_ID=my-project ./deploy/gcp/deploy.sh}
REGION=${REGION:-us-central1}
API=prospect-briefs-api
WEB=prospect-briefs-web
cd "$(dirname "$0")/../.."

gcloud config set project "$PROJECT_ID" >/dev/null
echo "== Enabling APIs (Cloud Run, Cloud Build, Artifact Registry, Secret Manager)"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com

PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
RUNTIME_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"

# Store a value in Secret Manager (new version only when it changed) and let Cloud Run read it.
put_secret() {
  local name=$1 value=$2
  if ! gcloud secrets describe "$name" >/dev/null 2>&1; then
    gcloud secrets create "$name" --replication-policy=automatic >/dev/null
  fi
  if [ "$(gcloud secrets versions access latest --secret="$name" 2>/dev/null || true)" != "$value" ]; then
    printf %s "$value" | gcloud secrets versions add "$name" --data-file=- >/dev/null
  fi
  gcloud secrets add-iam-policy-binding "$name" --member="serviceAccount:${RUNTIME_SA}" \
    --role=roles/secretmanager.secretAccessor >/dev/null
}

echo "== Secrets"
TOKEN=$(gcloud secrets versions access latest --secret=pb-backend-token 2>/dev/null || openssl rand -hex 24)
put_secret pb-backend-token "$TOKEN"
API_SECRETS="BACKEND_TOKEN=pb-backend-token:latest"
if [ -n "${MYSQL_URL:-}" ]; then
  put_secret pb-mysql-url "$MYSQL_URL"
  API_SECRETS="$API_SECRETS,MYSQL_URL=pb-mysql-url:latest"
else
  echo "   No MYSQL_URL: briefs are stored on the instance's temporary disk and will not survive restarts."
fi
if [ -n "${LLM_API_KEY:-}" ]; then
  put_secret pb-llm-api-key "$LLM_API_KEY"
  API_SECRETS="$API_SECRETS,LLM_API_KEY=pb-llm-api-key:latest"
fi

echo "== Backend: build + deploy $API (a few minutes the first time: it installs Chromium)"
# 2 GiB / 2 CPU: headless Chromium. One instance: the app runs one browser at a time and queues the rest.
# 15 min timeout: a scan is ~1 min, a long batch row with the AI step a few. gen2: full Linux sandbox for Chromium.
gcloud run deploy "$API" --source backend --region "$REGION" \
  --execution-environment gen2 --memory 2Gi --cpu 2 --cpu-boost \
  --timeout 900 --concurrency 10 --min-instances 0 --max-instances 1 \
  --set-env-vars COLLECTION_MODE=cloud_run \
  --set-secrets "$API_SECRETS" \
  --allow-unauthenticated --quiet
API_URL=$(gcloud run services describe "$API" --region "$REGION" --format='value(status.url)')

if [ -n "${SKIP_WEB:-}" ]; then
  echo
  echo "Backend: $API_URL"
  echo "Site: not deployed (SKIP_WEB). In Vercel (Root Directory: frontend), set these environment variables:"
  echo "   BACKEND_URL   = $API_URL"
  echo "   BACKEND_TOKEN = the output of: gcloud secrets versions access latest --secret=pb-backend-token"
  exit 0
fi

echo "== Site: build + deploy $WEB"
gcloud run deploy "$WEB" --source frontend --region "$REGION" \
  --memory 512Mi --cpu 1 --timeout 900 --min-instances 0 --max-instances 3 \
  --set-env-vars "BACKEND_URL=$API_URL" \
  --set-secrets BACKEND_TOKEN=pb-backend-token:latest \
  --allow-unauthenticated --quiet
WEB_URL=$(gcloud run services describe "$WEB" --region "$REGION" --format='value(status.url)')

echo
echo "Site:    $WEB_URL"
echo "Backend: $API_URL (every call except /health needs the X-Backend-Token header)"

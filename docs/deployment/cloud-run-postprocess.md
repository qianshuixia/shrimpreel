# Cloud Run Postprocess Service Deployment

Deploy `containers/postprocess` (`ffmpeg` + `c2patool`) to Google Cloud Run for C2PA signing, preview generation, and poster extraction. The Worker calls it after video generation when both `POSTPROCESS_URL` and `POSTPROCESS_AUTH_TOKEN` are configured. The generated preview and poster are returned by the service, while the Worker currently stores the signed video.

## Prerequisites

- GCP Project: `gen-lang-client-0613137669`
- Region: `us-west1`
- Required APIs: `run.googleapis.com`, `cloudbuild.googleapis.com`, `artifactregistry.googleapis.com`
- Cloud Run HTTP/1.1 ingress is limited to `32 MiB`, so `MAX_INPUT_BYTES` defaults to `32 MiB` (`32 * 1024 * 1024`). The Worker only sends buffered inputs up to `24 MiB`, matching its current memory budget. Responses omit `Content-Length` and stream via `Transfer-Encoding: chunked`, which Cloud Run supports.

## 1. Prepare Secrets (Never Commit Real Values)

Generate a random bearer token (example):

```bash
openssl rand -hex 32
```

Prepare the following values out-of-band:
- `POSTPROCESS_AUTH_TOKEN`: shared bearer token between Cloudflare Worker and Cloud Run
- `C2PA_PRIVATE_KEY`: PEM-encoded ES256 private key for C2PA signing
- `C2PA_SIGN_CERT`: PEM-encoded signing certificate chain

## 2. Deploy to Cloud Run

Run from the repository root:

```bash
gcloud run deploy video-postprocess \
  --source=containers/postprocess \
  --project=gen-lang-client-0613137669 \
  --region=us-west1 \
  --allow-unauthenticated \
  --min-instances=0 \
  --max-instances=3 \
  --concurrency=1 \
  --cpu=2 \
  --memory=2Gi \
  --timeout=300 \
  --set-env-vars="NODE_ENV=production" \
  --set-secrets="POSTPROCESS_AUTH_TOKEN=postprocess-auth-token:latest,C2PA_PRIVATE_KEY=c2pa-private-key:latest,C2PA_SIGN_CERT=c2pa-sign-cert:latest"
```

> Note: `--allow-unauthenticated` is used at the Cloud Run IAM layer because the service enforces its own `POSTPROCESS_AUTH_TOKEN` Bearer check on `POST /process` (failing closed with `503` if unset) while keeping `GET /health` public.

If passing env vars directly during initial staging setup (prefer Secret Manager above for production):

```bash
--set-env-vars="POSTPROCESS_AUTH_TOKEN=<POSTPROCESS_AUTH_TOKEN>,C2PA_PRIVATE_KEY=<C2PA_PRIVATE_KEY>,C2PA_SIGN_CERT=<C2PA_SIGN_CERT>"
```

## 3. Configure Cloudflare Worker Secrets

Set the deployed Cloud Run URL and matching bearer token on the Worker:

```bash
npx wrangler secret put POSTPROCESS_URL
npx wrangler secret put POSTPROCESS_AUTH_TOKEN
```

Optionally set `POSTPROCESS_EXPIRES_AT` in the selected Wrangler config to a future ISO 8601 timestamp. The Worker skips Cloud Run after that time. Both Worker secrets should otherwise be left unset to disable this integration.

## 4. Verify Health

```bash
curl -sS "https://<CLOUD_RUN_SERVICE_URL>/health"
# Expected: {"ok":true,"signer":"configured","auth":"bearer"}
```

## 5. Rollback & Teardown

Roll back to a previous Cloud Run revision:

```bash
gcloud run revisions list --service=video-postprocess --project=gen-lang-client-0613137669 --region=us-west1
gcloud run services update-traffic video-postprocess --to-revisions=<PREVIOUS_REVISION>=100 --project=gen-lang-client-0613137669 --region=us-west1
```

Delete the Cloud Run service completely:

```bash
gcloud run services delete video-postprocess --project=gen-lang-client-0613137669 --region=us-west1
```

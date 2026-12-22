# Storage Runbook — Cloudflare R2 Setup & Verification

InzuHub uses two Cloudflare R2 buckets per environment to keep raw uploaded originals completely private while serving processed, watermarked WebP variants fast over a public CDN.

---

## 1. Bucket Architecture (Per Environment)

Create **two buckets** per environment (`dev`, `staging`, `prod`) in the **Cloudflare Dashboard → R2 Object Storage → Create bucket**:

| Bucket Name Pattern     | Visibility  | Contents                                                                           | Public Access Setting                                                                  |
| :---------------------- | :---------- | :--------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------- |
| `inzuhub-{env}-private` | **Private** | Raw uploaded originals (`listings/{listingId}/raw/{mediaId}.{ext}`)                | **Disabled** (never enable public access)                                              |
| `inzuhub-{env}-public`  | **Public**  | Processed WebP variants (`listings/{listingId}/{mediaId}/full.webp`, `thumb.webp`) | **Enabled** (`r2.dev` subdomain in dev; custom domain e.g. `media.inzuhub.rw` in prod) |

### Public Access Rules

1. Open **`inzuhub-{env}-public` → Settings → Public access** and enable public access (`r2.dev` URL for development, or attach a custom domain for production).
2. Open **`inzuhub-{env}-private` → Settings → Public access** and confirm **both** `r2.dev` subdomain and Custom Domains remain **Disabled**. Unauthenticated `GET` requests to the private bucket must always return `403 Forbidden`.

---

## 2. Scoped R2 API Token

Create a least-privilege API token restricted strictly to these two buckets:

1. Go to **R2 Object Storage → Manage R2 API Tokens → Create API token**.
2. Configure the token settings:
   - **Token name:** `inzuhub-{env}-api`
   - **Permissions:** **Object Read & Write**
   - **Specify bucket(s):** Select **only** `inzuhub-{env}-private` and `inzuhub-{env}-public` (do not grant account-wide bucket access).
   - **TTL:** Forever (or rotate on your security schedule).
3. Copy the generated values into your environment configuration (`.env` / deployment secrets):
   - `S3_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com`
   - `S3_REGION=auto`
   - `S3_PRIVATE_BUCKET=inzuhub-{env}-private`
   - `S3_PUBLIC_BUCKET=inzuhub-{env}-public`
   - `S3_PUBLIC_BASE_URL=https://pub-<HASH>.r2.dev` _(or `https://inzuhub.rw` in production)_
   - `S3_ACCESS_KEY=<R2_ACCESS_KEY_ID>`
   - `S3_SECRET_KEY=<R2_SECRET_ACCESS_KEY>`

---

## 3. CORS Policy on `inzuhub-{env}-private`

Because browsers upload photos directly to `inzuhub-{env}-private` using a presigned `PUT` URL, configure CORS on the **private bucket only**:

1. Open **`inzuhub-{env}-private` → Settings → CORS Policy → Add CORS policy**.
2. Paste the following JSON policy (adjusting `AllowedOrigins` to match your dev and production frontend origins):

```json
[
  {
    "AllowedOrigins": ["http://localhost:3000", "https://inzuhub.rw", "https://inzuhub.rw"],
    "AllowedMethods": ["PUT"],
    "AllowedHeaders": ["Content-Type"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

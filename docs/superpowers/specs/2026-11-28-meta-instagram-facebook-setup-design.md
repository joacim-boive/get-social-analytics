# Meta (Instagram & Facebook) Setup Rewrite Design

**Date:** 2026-11-28
**Status:** Approved design — pending live verification gate before implementation
**Scope:** Dedicated Meta Business app OAuth, Graph API v27.0 client hardening, multi-account/Page pickers, Disconnect flow, and multi-user Meta compliance callbacks.

---

## 1. Goals & Constraints

- **Dedicated Meta Business app:** Stop sharing the `social-inbox` Meta app. Use one Meta Business app owned by this project's business portfolio with `Require App Secret` enabled.
- **Multi-user ready:** Support external users connecting their own Instagram professional accounts and Facebook Pages (App Review and Business Verification ready).
- **Meta 2026 recommended auth paths:**
  - **Instagram:** Instagram API with Unified Login (`config_id`, **Instagram Login Compatible**, Business Integration System User access token — works with Instagram or Facebook credentials and does not require a linked Facebook Page).
  - **Facebook:** Facebook Login for Business (`config_id`, User access token exchanged for a long-lived User token → never-expiring Page access token).
- **Single Graph API host & version:** `https://graph.facebook.com/v27.0` (`META_GRAPH_VERSION = "v27.0"`). Remove legacy Instagram Login (`graph.instagram.com`, `META_FACEBOOK_APP_ID/SECRET`, pasted Meta tokens, and Instagram token refresh).
- **Compliance & safe lifecycle:** Public Deauthorize and Data Deletion callbacks verified via HMAC-SHA256 `signed_request`, public zero-PII deletion status page, and in-app Disconnect for all platforms.
- **Preserved product rules:** All reporting, clamping, unavailable-metric, and secret-masking rules in `AGENTS.md` remain unchanged.

---

## 2. Environment Variables & Meta App Configuration

Replace the split `META_APP_ID` / `META_FACEBOOK_APP_ID` variables with one dedicated Meta app set:

| Variable                   | Purpose                                                                                                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `META_APP_ID`              | Dedicated Meta Business app ID.                                                                                                                                                            |
| `META_APP_SECRET`          | Dedicated Meta Business app secret (trimmed; empty string counts as unset).                                                                                                                |
| `META_INSTAGRAM_CONFIG_ID` | Facebook Login for Business configuration ID (**Instagram Login Compatible**, System-user access token, set to non-expiring, permissions `instagram_basic` + `instagram_manage_insights`). |
| `META_FACEBOOK_CONFIG_ID`  | Facebook Login for Business configuration ID (Facebook Pages, User access token, permissions `pages_show_list` + `pages_read_engagement` + `read_insights`).                               |

- **Removed variables:** `META_FACEBOOK_APP_ID`, `META_FACEBOOK_APP_SECRET`.
- **Same-deploy cutover note:** `META_APP_ID` and `META_APP_SECRET` previously held the legacy Instagram app credentials. Updating their values to the new dedicated Meta Business app happens together with this deploy.
- **Dashboard note for Instagram permissions:** Meta's default Unified Login configuration includes `instagram_manage_messages`. Verify in the Meta App Dashboard whether it can be removed; if Meta requires keeping it on the configuration, it will also need Advanced Access during App Review.
- **Multi-user Clerk gate:** `ALLOWED_CLERK_EMAIL` in `src/auth.ts` is an optional single-user lock. When unset, any signed-in Clerk user gets an isolated Turso row set keyed by `user_id`. Unset `ALLOWED_CLERK_EMAIL` (or restrict sign-ups in Clerk) for multi-user deployments and Meta App Review.

---

## 3. Shared Meta Client (`src/platforms/meta.ts`) & Error Mapping

Centralize Meta configuration, HTTP transport, token exchange, token inspection, and `signed_request` verification in `src/platforms/meta.ts`.

### 3.1 Graph transport & `appsecret_proof`

- Constant: `META_GRAPH_VERSION = "v27.0"` and `META_GRAPH_ORIGIN = "https://graph.facebook.com/v27.0"`.
- Remove `INSTAGRAM_GRAPH` from `src/platforms/insights.ts`.
- `graphGet(host, path, token, params)` sends:
  - Header: `Authorization: Bearer ${token}` (removes `?access_token=` from Graph URLs).
  - Query parameter: `appsecret_proof = HMAC-SHA256(key = META_APP_SECRET, message = token)` (lowercase hex) whenever `META_APP_SECRET` is configured.
- All Meta requests continue to flow through `requestJson` so network errors never leak URLs or headers.

### 3.2 Token exchange & `/debug_token`

- **OAuth code & long-lived user token exchange:** Target `POST https://graph.facebook.com/v27.0/oauth/access_token` with `application/x-www-form-urlencoded` body (subject to Live Check #1; fall back to `GET` if Meta rejects `POST`).
- **`/debug_token`:** Call `GET https://graph.facebook.com/v27.0/debug_token?input_token=<token>` with header `Authorization: Bearer ${appId}|${appSecret}` (note: Meta requires `input_token` in the query string, while app credentials stay in the header).
  - Verify `data.is_valid === true`.
  - Verify required scopes are a subset of granted scopes (`required.every((s) => granted.includes(s))`), guarding against a misconfigured `config_id`.
  - Extract `expiresAt`: `null` when `data.expires_at === 0` or absent; otherwise `new Date(data.expires_at * 1000).toISOString()`.
  - Extract `userId` (`data.user_id`) and `granularScopes` (`data.granular_scopes`).
- **Token-specific inspection rules:**
  - **Facebook:** Inspect the long-lived User token for `metaUserId`, granted scopes, and `granular_scopes`. After selecting a Page, inspect the **stored Page access token** for `tokenExpiresAt` (`null` when `expires_at === 0`) — never take expiry from the discarded short-lived User token.
  - **Instagram:** Inspect the System-user access token for granted scopes and `tokenExpiresAt`. Fetch `systemUserId` and `clientBusinessId` via `GET /v27.0/me?fields=id,client_business_id`.

### 3.3 `mapMetaError` updates (`src/platforms/errors.ts`)

Read both `error.code` and `error.error_subcode` from Meta error bodies:

1. `code === 190 || status === 401` → `token_invalid` ("Open the settings page and sign in again.").
2. `code === 100` where `message` mentions `appsecret_proof` (case-insensitive) → `token_invalid` (action points to checking `META_APP_SECRET` and signing in again). Must run **before** the generic `code === 100` mapping so `fetchInsightMetrics` never swallows a proof mismatch as `invalid_metric`.
3. `(code === 100 && subcode === 33) || code === 10 || code === 200 || status === 403` → `permission_denied` ("Check that the account is still shared and professional, then sign in again."). Mapping `100/33` and `10` to `permission_denied` (not `token_invalid`) bubbles up at account/profile level while letting per-post `mediaInsightSafe` and `postInsights` degrade gracefully if a single post was deleted.
4. `code ∈ {4, 17, 32, 80001} || status === 429` → `rate_limited`.
5. Generic `code === 100` (without `appsecret_proof` or subcode `33`) → `invalid_metric`.
6. Everything else → `api_error`.

---

## 4. Credentials, Storage Schema, & Store Contracts

### 4.1 Clean Meta credential types (`src/credentials.ts`)

Drop legacy `appId`, `appSecret`, and `pendingPages` from Meta credentials:

```ts
export type InstagramCredentials = {
  accessToken: string;
  accountId: string;
  clientBusinessId: string;
  systemUserId: string;
};

export type FacebookCredentials = {
  pageAccessToken: string;
  pageId: string;
  metaUserId: string;
};
```

- **Tolerant legacy reads:** Legacy Meta rows (from `social-inbox` or old paste saves) lack `clientBusinessId`/`systemUserId` or `metaUserId`, and their tokens fail `appsecret_proof` under the new app secret. Add a tolerant reader used by **both** `store.get()` and `store.save()`'s previous-row lookup: an unreadable Meta row returns `null` (never throws, never auto-deletes on read), so the UI and `list_platforms` show `"Not connected"` and the first sign-in cleanly overwrites the legacy row.
- **No pasted Meta tokens:** Remove pasted-token saving from `saveInstagram` and `saveFacebook` in `src/settings/save.ts`. `POST /api/connections/instagram` and `POST /api/connections/facebook` return `400` ("Use Sign in to connect…").

### 4.2 Pending choices (`oauth_choices`)

Replace `pendingPages` in `connections` with a short-lived `oauth_choices` table (10-minute TTL):

```ts
type ChoiceBase = {
  nonce: string;
  expiresAt: number;
};

export type InstagramChoice = ChoiceBase & {
  platform: "instagram";
  accessToken: string;
  clientBusinessId: string;
  systemUserId: string;
  tokenExpiresAt: string | null;
  options: { id: string; username: string }[];
};

export type FacebookChoice = ChoiceBase & {
  platform: "facebook";
  metaUserId: string;
  options: { id: string; name: string; accessToken: string }[];
};

export type OAuthChoice = InstagramChoice | FacebookChoice;
```

- **SQL table:**
  - Hosted Turso: `oauth_choices (user_id TEXT NOT NULL, platform TEXT NOT NULL, payload TEXT NOT NULL, meta_user_id TEXT, meta_business_id TEXT, expires_at INTEGER NOT NULL, PRIMARY KEY (user_id, platform))`.
  - Local SQLite: same columns without `user_id`, `PRIMARY KEY (platform)`.
- **Read/write lifecycle:**
  - `listChoices()` filters `WHERE expires_at > ?` in SQL (pure read — never writes on read).
  - `saveChoice(choice)` upserts the row and runs a global expired-row sweep (`DELETE FROM oauth_choices WHERE expires_at <= ?`). `saveOAuth` runs the same global sweep on `oauth_choices`.
  - `clearChoice(platform)` deletes the user's choice row.
  - All three methods are `async` and hit Turso directly (not pulled into the per-request in-memory mirror, so MCP requests never load choice tokens).
  - `toPublic(store, platform, choices)` and `listPublic(store, choices)` stay synchronous by accepting the pre-loaded `OAuthChoice[]` once per request, exposing only `{ choices: { id: string; name: string; current: boolean }[], choiceNonce: string | null, hasStoredRow: boolean }` (never tokens; for Instagram choices, `name` is `@${username}`).

### 4.3 `CredentialStore` additions & concurrency safety

Extend `CredentialStore` (`src/store.ts`, `src/store-turso.ts`):

- `has(platform: PlatformId): boolean` — raw row-existence check (no credential parse), used by `PublicConnection.hasStoredRow` so Disconnect stays reachable for unreadable legacy rows (not exposed in MCP `describePlatforms`).
- `delete(platform: PlatformId): void` — blind delete (no credential parse). In Turso, deletes from the in-memory mirror and queues `DELETE FROM connections WHERE user_id = ? AND platform = ?` on the write chain.
- `updateAccount(platform: PlatformId, account: AccountProfile): void` — narrow account-metadata update used by `rememberAccount` and replacing `facebook.ts`'s full-row saves in `testFacebook`/`loadFacebook`:
  - No-op when `id`, `name`, and `handle` are already identical to the cached row.
  - Runs a targeted SQL `UPDATE` (never `INSERT OR REPLACE` / full upsert) and does **not** bump `updated_at` so `updated_at` reflects the last credential write:
    ```sql
    UPDATE connections
    SET account_id = ?, account_name = ?, account_handle = ?
    WHERE user_id = ? AND platform = ?
      AND (account_id = ? OR (account_id IS NULL AND updated_at = ?))
    ```
  - Prevents in-flight analytics calls from reverting a reconnect/Page switch or resurrecting a disconnected row.
  - **TikTok/YouTube companion rule:** Whenever TikTok or YouTube replaces a token (in OAuth callbacks in `src/settings/routes.ts` or pasted token replacement in `src/settings/save.ts`), explicitly pass `{ account: null, tokenExpiresAt: ... }` so `updateAccount` can fill the new identity safely.
- `saveChoice`, `listChoices`, `clearChoice` (async, as defined in 4.2).
- **Hosted `takeOAuth` tightening:** Add `AND user_id = ?` to `DELETE FROM oauth_pending WHERE state = ? AND user_id = ?` in `src/store-turso.ts`.

### 4.4 Hosted Turso schema migration & Meta key columns

- Derive `{ metaUserId, metaBusinessId }` in one place via a pure helper `metaKeys(platform, credentials)` inside the hosted `save` wrapper (`src/store-turso.ts`):
  - Facebook → `{ metaUserId: credentials.metaUserId, metaBusinessId: null }`
  - Instagram → `{ metaUserId: null, metaBusinessId: credentials.clientBusinessId }`
  - TikTok / YouTube → `{ metaUserId: null, metaBusinessId: null }`
- `upsertConnection` writes `meta_user_id` and `meta_business_id` and updates both from `excluded.*` in `ON CONFLICT(user_id, platform) DO UPDATE`.
- **Safe `ensureSchema(client)`:**
  1. Create base tables (`connections`, `oauth_pending`, `refresh_locks`, `oauth_choices`, `meta_deletion_requests`) via `IF NOT EXISTS`.
  2. Query `PRAGMA table_info(connections)`. For each missing column (`meta_user_id TEXT`, `meta_business_id TEXT`), execute `ALTER TABLE connections ADD COLUMN ...` individually outside the batch, ignoring `"duplicate column name"` from concurrent cold starts.
  3. Create index `CREATE INDEX IF NOT EXISTS idx_connections_meta_user_id ON connections (meta_user_id)`.
  4. On any failure, reset `schemaReady = null` so the instance does not wedge on cached rejected promises.
  5. Allow injecting a `@libsql/client` `Client` into `openHostedStore` and `openComplianceStore` so tests run real SQL against `:memory:` libsql.

---

## 5. OAuth Flows, Account/Page Pickers, & Settings UI

### 5.1 Authorize URLs & origin guard

- Both Meta providers authorize at `https://www.facebook.com/v27.0/dialog/oauth` with `client_id=META_APP_ID`, `redirect_uri=${origin}/oauth/${provider}/callback`, `response_type=code`, `state`, no `scope`, and no PKCE:
  - Instagram: `config_id=META_INSTAGRAM_CONFIG_ID` and `prompt=login`.
  - Facebook: `config_id=META_FACEBOOK_CONFIG_ID`.
- **Preview-host guard:** In `oauthRedirect(origin, provider)`, keep `localhost`/`127.0.0.1` allowed for tests, but for Meta providers (`instagram`, `facebook`) reject non-localhost origins where `origin !== productionOrigin()` (prevents dead-end redirects from Vercel preview URLs before creating an `oauth_pending` row).

### 5.2 Instagram callback (`/oauth/instagram/callback`)

1. Exchange `code` for a Business Integration System User access token.
2. Inspect via `/debug_token`: require `is_valid === true` and `["instagram_basic", "instagram_manage_insights"]` ⊆ `scopes`; read `tokenExpiresAt` (`null` when `0`).
3. Fetch `GET /v27.0/me?fields=id,client_business_id` → `systemUserId`, `clientBusinessId`.
4. Paginate `GET /v27.0/me/assigned_instagram_accounts?fields=id,username` (stop on empty `data` or page cap of 10; do not request undocumented `name` on this edge).
5. **0 accounts:** redirect with error ("No professional Instagram account was shared.").
6. **1 account:** verify profile via `GET /v27.0/${id}?fields=id,username,name,followers_count` **before** saving; save `{ accessToken, accountId, clientBusinessId, systemUserId }` with explicit `{ account, tokenExpiresAt }`, `await store.drain()`, `await store.clearChoice("instagram")`, redirect `/?connected=instagram`.
7. **>1 accounts:** save `InstagramChoice` in `oauth_choices`, redirect `/?choose=instagram`.

### 5.3 Facebook callback (`/oauth/facebook/callback`)

1. Exchange `code` → short-lived User token → exchange via `grant_type=fb_exchange_token` for long-lived User token.
2. Inspect the long-lived User token via `/debug_token`: require `is_valid === true` and `["pages_show_list", "pages_read_engagement", "read_insights"]` ⊆ `scopes`; read `metaUserId` and `granular_scopes`.
3. Paginate `GET /v27.0/me/accounts?fields=id,name,access_token,tasks` (stop on empty `data` or page cap of 10).
4. Filter Pages using **positive evidence only**:
   - Exclude a Page only if `granular_scopes` lists explicit `target_ids` for `pages_show_list`, `pages_read_engagement`, or `read_insights` that omit `page.id` (missing `granular_scopes` or missing `target_ids` means granted for all).
   - Exclude a Page only if `tasks` is present and does not contain `"ANALYZE"`.
   - Track count of skipped Pages so a zero-eligible result reports how many Pages lacked insights access.
5. **0 eligible Pages:** redirect with error explaining whether no Pages were found or how many lacked insights access.
6. **1 eligible Page:** inspect its Page token via `/debug_token` for `tokenExpiresAt`, verify via `fetchPage(page.accessToken, page.id)` **before** saving, then save `{ pageAccessToken, pageId, metaUserId }` with explicit `{ account, tokenExpiresAt }`, `await store.drain()`, `await store.clearChoice("facebook")`, redirect `/?connected=facebook`.
7. **>1 eligible Pages:** always save eligible Pages in `FacebookChoice` (`oauth_choices`) and redirect `/?choose=facebook` (no silent `pageId` auto-match, so users can always switch Pages).

### 5.4 Unified choose endpoint (`POST /api/connections/:platform/choose`)

- Reject non-Meta platforms (`404`).
- Covered by a `POST /api/connections/*` middleware requiring `Content-Type: application/json` (blocks cross-origin simple form POSTs against local servers).
- Parse `{ id, nonce }` inside `try/catch` (`400` on malformed JSON or missing fields).
- Load active choice via `listChoices()`. Missing/expired choice or mismatched `nonce` → `400` ("Sign-in expired. Try again."). Unknown `id` → `400` ("Choose an account from the list.").
- Verify candidate profile (and inspect Facebook Page token for `tokenExpiresAt`) **before** writing. On verification failure, leave the choice row intact and return `400`.
- On success: `store.save(...)` (explicit `account` and `tokenExpiresAt`) → `await store.drain()` → `await store.clearChoice(platform)` → return `200 { ok: true, message, connection }`.

### 5.5 Analytics, Disconnect, & Settings UI

- **Instagram client (`src/platforms/instagram.ts`):** Query `/${credentials.accountId}`, `/${credentials.accountId}/insights`, and `/${credentials.accountId}/media` directly. Remove `instagramAuthorizeUrl`, `exchangeInstagramCode`, `instagramAppConfig`, `refreshInstagramCredentials`, and update `"Graph v26"` notes to `"Graph v27"`.
- **Test route (`POST /api/connections/:platform/test`):** Call `saveConnection` only when `PLATFORM_FIELDS[platform].length > 0`.
- **Disconnect route (`DELETE /api/connections/:platform`):**
  - Unknown platform → `404`. Entire handler wrapped in `try/catch` returning `{ ok: false, message }`.
  - For TikTok and YouTube, run deletion inside `store.withLock("<platform>-refresh")` so an in-flight refresh cannot write rotated tokens back after deletion.
  - Run `store.delete(platform)` → `await store.drain()` → `await store.clearChoice(platform)`.
  - Do not call `DELETE /me/permissions` upstream (Facebook only stores a Page token; Instagram System User permission revocation uninstalls the whole Business Portfolio). Return `200` noting that access remains listed in Meta settings until removed there.
- **Settings UI (`src/settings/page.ts`):**
  - Generalize picker buttons (`data-choice-id`, `data-choice-nonce`, `POST /api/connections/${platform}/choose`), mark the currently connected account/Page, derive picker notices from active `choices`, and reload on every choose response so stale buttons never linger.
  - Hide **Test connection** only on field-less platforms (`instagram`, `facebook`) when not connected; keep it on fresh TikTok and YouTube cards. Update `requireConnection` action text for field-less platforms to say "Use Sign in".
  - Render `<button type="button" data-action="disconnect">Disconnect</button>` whenever `connection.hasStoredRow || connection.choices.length > 0`. Prompt `confirm()` before disconnecting TikTok or YouTube (whole-row delete also clears saved client credentials). Generalize client `postJson` to support `DELETE` (no body, no `Content-Type`), redirect to `/?disconnected=<platform>`, and handle `disconnected` in `readNotice`.

---

## 6. Public Meta Compliance Routes (`src/compliance/routes.ts`)

Mounted **only** in `src/server.ts` **before** the Clerk session guard (not mounted in local `src/http.ts`).

### 6.1 `verifyMetaSignedRequest(input, appSecret)` (`src/platforms/meta.ts`)

1. Guard empty/unset `appSecret` at route level → `503` (never run HMAC with an empty key).
2. Read `signed_request` via `try { (await c.req.parseBody()).signed_request } catch { undefined }` (supports `application/x-www-form-urlencoded` and `multipart/form-data`, safely catches malformed multipart).
3. Reject (`400`) unless `input` is a string ≤ 4096 bytes with exactly two `.`-separated non-empty segments matching `/^[A-Za-z0-9_-]+={0,2}$/`.
4. Verify HMAC-SHA256 signature **before** parsing JSON or opening Turso: `expected = createHmac("sha256", appSecret).update(encodedPayload).digest()`, compared against `Buffer.from(encodedSignature, "base64url")` via equal-length check + `timingSafeEqual`.
5. Parse decoded JSON payload; require `algorithm` string equal to `"HMAC-SHA256"` (case-insensitive) and `user_id` matching `/^\d{1,32}$/`. Read optional finite `issued_at`.
6. Map all rejection reasons (`malformed`, `bad_signature`, `bad_payload`) to the same generic `400` response.

### 6.2 Endpoints

- **`POST /webhooks/meta/deauthorize`** & **`POST /webhooks/meta/data-deletion`** (all non-POST methods on these two paths return `405` so they never fall through to Clerk):
  - Open compliance store (`openComplianceStore()`, closed in `finally`).
  - Run a single atomic `client.batch([...], "write")` (rolling back all statements on error → `503`):
    1. `DELETE FROM connections WHERE platform IN ('instagram', 'facebook') AND meta_user_id = ? AND (? IS NULL OR updated_at <= ?)` where cutoff is `new Date((issuedAt + 300) * 1000).toISOString()` when `issuedAt` is present, else `null`.
    2. `DELETE FROM oauth_choices WHERE platform IN ('instagram', 'facebook') AND meta_user_id = ?` (unconditional).
    3. _(Data deletion only)_ `INSERT INTO meta_deletion_requests (code, completed_at) VALUES (?, ?) ON CONFLICT(code) DO NOTHING` where `code = createHmac("sha256", appSecret).update("deletion:" + encodedPayload).digest().subarray(0, 16).toString("hex")` (deterministic, idempotent on retries, zero PII).
  - Log outcome and `rowsAffected` only — never `signed_request` or `user_id`.
  - Deauthorize returns `200 { ok: true }`.
  - Data deletion returns `200`:
    ```json
    {
      "url": "<productionOrigin()>/meta/deletion/<code>",
      "confirmation_code": "<code>"
    }
    ```
- **`GET /meta/deletion/:code`**
  - Validate `code` against `/^[0-9a-f]{32}$/` before querying Turso (`404` otherwise).
  - Send `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow`, and `Referrer-Policy: no-referrer` on both `200` and `404`.
  - Render minimal HTML with zero PII and status wording accurate whether 0 or N rows matched:
    _"Any Facebook Page connection and token stored for this Facebook login was deleted on \<date\>. Instagram accounts connected through a business portfolio are removed with Disconnect, or from Business Settings → Integrations → Connected apps."_

---

## 7. Cutover & Live Verification Gate

### 7.1 Live checks against the new dedicated Meta Business app (required before finalising production deploy / App Review)

1. **OAuth code exchange:** Confirm whether `POST /v27.0/oauth/access_token` with `application/x-www-form-urlencoded` works (and whether Unified Login requires omitting or including `redirect_uri`).
2. **Bearer + `appsecret_proof`:** Confirm `Authorization: Bearer <token>` + `?appsecret_proof=<hmac>` succeeds on `graph.facebook.com/v27.0` with **Require App Secret** toggled ON.
3. **Unified Login lifecycle & compliance:**
   - Confirm whether the owner's own Instagram account can connect under Business Portfolio separation rules, and whether re-consenting with a different account revokes the previously shared account if the picker is abandoned.
   - Capture keys-only payloads from one real Deauthorize and one real Data Deletion delivery (`Content-Type`, keys including `issued_at`, whether `user_id` equals stored `metaUserId`, retry behavior on non-200).
   - Remove the app from Business Settings → Connected apps and observe what fires:
     - If a business-level signal arrives carrying `clientBusinessId`, add the uninstall webhook route and index `connections(meta_business_id)`.
     - If a person-level callback fires for Unified Login, record which ID it sends and map accordingly.
     - If nothing fires, keep Instagram deletion documented as Disconnect-only permanently.

### 7.2 Mandatory production cutover sequence

1. Deploy the schema migration and rewritten OAuth/compliance code with the new `META_APP_ID`, `META_APP_SECRET`, `META_INSTAGRAM_CONFIG_ID`, and `META_FACEBOOK_CONFIG_ID`.
2. Run a count check and purge legacy Meta rows minted under the `social-inbox` app:

   ```sql
   SELECT count(*) FROM connections
   WHERE platform IN ('instagram', 'facebook')
     AND meta_user_id IS NULL
     AND meta_business_id IS NULL;

   DELETE FROM connections
   WHERE platform IN ('instagram', 'facebook')
     AND meta_user_id IS NULL
     AND meta_business_id IS NULL;
   ```

3. Register the Deauthorize and Data Deletion callback URLs in the Meta App Dashboard.

---

## 8. Testing, Browser Verification, & Documentation

- **Vitest (all mocked `fetch`, real `:memory:` libsql for Turso & compliance):**
  - `test/meta.test.ts` (new): `appsecret_proof`, Bearer header, `verifyMetaSignedRequest` (valid, tampered payload, wrong algorithm, bad base64, padded, multipart, JSON body, oversized, empty secret), `/debug_token` subset check, `granular_scopes` + `tasks` Page filtering, `code 100` `appsecret_proof` / `100/33` / `code 10` error mapping.
  - `test/oauth.test.ts`: rewritten for Unified Login + FLfB `config_id`, preview-host rejection, verify-before-save, 0/1/N pickers for IG and FB, `oauth_choices` TTL/nonce/bad-JSON/404, overwriting legacy Meta rows on first sign-in.
  - `test/compliance.test.ts` (new): deauthorize, data-deletion idempotency (same request twice → same code, no extra row), replay cutoff sparing newer rows and non-Meta platforms, `GET /meta/deletion/:code` (`200`/`404` + headers), `405` on non-POST, `DELETE /api/connections/:platform` (including unreadable legacy row and TikTok/YouTube refresh lock), idempotent `ensureSchema` run twice.
  - Update `test/save.test.ts`, `test/turso.test.ts`, `test/errors.test.ts`, `test/api.test.ts`.
- **Browser pass (`AGENTS.md`):** Exercise TikTok/YouTube (empty save, masked secret, failed test, sign-in before client credentials), Disconnect (including legacy row and confirm dialog), and seeded `oauth_choices` pickers for Instagram and Facebook.
- **Docs (`README.md`, `AGENTS.md`):** Dedicated Meta Business app setup checklist, env vars, hosted multi-user note on `ALLOWED_CLERK_EMAIL` (Privacy Policy URL + access levels for App Review), public compliance route exception, Graph v27.0 notes, and updated browser-test checklist.

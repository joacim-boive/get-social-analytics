# Meta (Instagram & Facebook) Setup Rewrite Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rewrite Instagram and Facebook authentication, Graph API transport, storage, settings UI, and compliance webhooks onto one dedicated Meta Business app using Graph API v27.0, Instagram API with Unified Login, and Facebook Login for Business.

**Architecture:** Centralize Meta HTTP/OAuth/HMAC primitives in `src/platforms/meta.ts`, split short-lived multi-account/Page choices into an `oauth_choices` table with narrow account-metadata updates on `connections`, remove legacy `graph.instagram.com` and pasted Meta tokens, add a `DELETE /api/connections/:platform` Disconnect flow, and mount a hosted-only public Meta compliance app (`src/compliance/routes.ts`) ahead of Clerk in `src/server.ts`.

**Tech Stack:** TypeScript (strict, `type` aliases, no `any`), Node.js 22+, Hono, `better-sqlite3`, `@libsql/client`, Vitest.

## Global Constraints

- Single Meta host & version: `https://graph.facebook.com/v27.0` (`META_GRAPH_VERSION = "v27.0"`). No `graph.instagram.com`.
- Env vars: `META_APP_ID`, `META_APP_SECRET`, `META_INSTAGRAM_CONFIG_ID`, `META_FACEBOOK_CONFIG_ID`. Drop `META_FACEBOOK_APP_ID` and `META_FACEBOOK_APP_SECRET`. Empty/whitespace-only secrets count as unset.
- Every `graph.facebook.com` call sends `Authorization: Bearer <token>` and `?appsecret_proof=HMAC-SHA256(key=META_APP_SECRET, message=token)` (when `META_APP_SECRET` is set).
- Do not send PKCE challenges to Meta. Do not send `scope` on `dialog/oauth` (use `config_id`).
- Never log tokens, `signed_request`, or `user_id`, and never leak secrets in errors or `/api/connections`.
- Platform modules may only type-import `src/platforms/client.ts` (never runtime-import).
- Preserve all report rules in `AGENTS.md`.

---

## File Structure

- Create: `src/platforms/meta.ts` — Meta env config, `appsecret_proof`, OAuth URL/code/long-lived exchanges, `/debug_token`, `verifyMetaSignedRequest`, deterministic deletion code.
- Modify: `src/platforms/insights.ts` — `META_GRAPH` (`v27.0`), Bearer header + `appsecret_proof` in `graphGet`, remove `INSTAGRAM_GRAPH`.
- Modify: `src/platforms/errors.ts` — read `error_subcode`, map `appsecret_proof` (`100`) → `token_invalid`, `100/33` & `10` → `permission_denied`.
- Modify: `src/credentials.ts` — clean `InstagramCredentials`, `FacebookCredentials`, `OAuthChoice` union, `parseCredentialsOrNull`, `metaKeys`.
- Modify: `src/store.ts` — tolerant Meta reader in `get`/`save`, `has`, `delete`, `updateAccount`, `oauth_choices` table + `saveChoice`/`listChoices`/`clearChoice`.
- Modify: `src/store-turso.ts` — injectable `Client`, safe `ensureSchema` (`PRAGMA table_info`, individual `ALTER`s, reset `schemaReady` on error), `metaKeys` in hosted `save`, `has`, `delete`, `updateAccount`, `oauth_choices`, `takeOAuth` `AND user_id = ?`, `openComplianceStore`.
- Modify: `src/platforms/remember.ts` — `updateAccount` in `rememberAccount`, platform-appropriate `requireConnection` action text.
- Modify: `src/platforms/instagram.ts` — Unified Login helpers, stored `accountId` queries, remove legacy Instagram Login & refresh, update `"Graph v26"` → `"Graph v27"`.
- Modify: `src/platforms/facebook.ts` — FLfB helpers, `granular_scopes` + `tasks` positive-evidence filtering, paginated `/me/accounts`, `verifyFacebookPage`, `rememberAccount` instead of full saves.
- Modify: `src/settings/save.ts` — reject pasted IG/FB tokens, clear `account: null` when TikTok/YouTube replace a token.
- Modify: `src/settings/origin.ts` — `assertMetaOrigin` (allows localhost or `productionOrigin()`, blocks Vercel previews).
- Modify: `src/settings/public.ts` — sync `toPublic`/`listPublic` accepting preloaded `OAuthChoice[]`, `hasStoredRow`, `choices` (`{ id, name, current }`), `choiceNonce`.
- Modify: `src/settings/routes.ts` — `POST /api/connections/*` JSON middleware, unified `POST /api/connections/:platform/choose`, `DELETE /api/connections/:platform`, verify-before-save callbacks, TikTok/YouTube `account: null` on token replace.
- Modify: `src/settings/page.ts` — generalized IG/FB pickers, Disconnect button + confirm, hide Test only on disconnected field-less cards, reload on choose/disconnect.
- Create: `src/compliance/routes.ts` — `createComplianceApp` (`POST /webhooks/meta/deauthorize`, `POST /webhooks/meta/data-deletion`, `405` on non-POST, `GET /meta/deletion/:code`).
- Modify: `src/server.ts` — mount `createComplianceApp` before Clerk guard.
- Modify: `README.md`, `AGENTS.md` — dedicated Meta Business app docs, env vars, multi-user `ALLOWED_CLERK_EMAIL` note, cutover SQL, Live Check Gate, Graph v27.0.
- Create/Update Tests: `test/meta.test.ts`, `test/compliance.test.ts`, `test/errors.test.ts`, `test/oauth.test.ts`, `test/save.test.ts`, `test/turso.test.ts`, `test/api.test.ts`, `test/origin.test.ts`.

---

## Tasks

### Task 1: Shared Meta Core, Graph v27.0 Transport, & Error Mapping
- **Files:** Create `src/platforms/meta.ts`, `test/meta.test.ts`; Modify `src/platforms/insights.ts`, `src/platforms/errors.ts`, `test/errors.test.ts`, `test/insights.test.ts`.
- **Steps:**
  - [ ] Write failing unit tests in `test/meta.test.ts` and `test/errors.test.ts` covering `appsecret_proof`, Bearer header in `graphGet`, `verifyMetaSignedRequest` (all malformed/tampered/valid cases), `deletionConfirmationCode`, `debugMetaToken` subset scope check, and `mapMetaError` (`appsecret_proof`, `100/33`, `10`, generic `100`).
  - [ ] Implement `src/platforms/meta.ts`, update `src/platforms/insights.ts` and `src/platforms/errors.ts`.
  - [ ] Run `npx vitest run test/meta.test.ts test/errors.test.ts test/insights.test.ts` and commit.

### Task 2: Credentials, SQLite Store, Turso Store, & `rememberAccount`
- **Files:** Modify `src/credentials.ts`, `src/store.ts`, `src/store-turso.ts`, `src/platforms/remember.ts`, `test/turso.test.ts`.
- **Steps:**
  - [ ] Write failing tests in `test/turso.test.ts` (using real `:memory:` `@libsql/client`) for idempotent double migration, `metaKeys` persistence & `ON CONFLICT` updates, tolerant legacy Meta reads & overwrite on save, `has`/`delete`, `updateAccount` race guards (without bumping `updated_at`), `oauth_choices` TTL filtering & global sweep, and `openComplianceStore`.
  - [ ] Implement `src/credentials.ts`, `src/store.ts`, `src/store-turso.ts`, and `src/platforms/remember.ts`.
  - [ ] Run `npx vitest run test/turso.test.ts` and commit.

### Task 3: Instagram & Facebook Clients + Save Rules
- **Files:** Modify `src/platforms/instagram.ts`, `src/platforms/facebook.ts`, `src/settings/save.ts`, `test/save.test.ts`, `test/youtube-save.test.ts`.
- **Steps:**
  - [ ] Update `test/save.test.ts` (IG/FB paste rejection, TikTok/YouTube token replacement clearing `account`).
  - [ ] Rewrite `src/platforms/instagram.ts` (Unified Login only, stored `accountId`, Graph v27 notes) and `src/platforms/facebook.ts` (FLfB `config_id`, `granular_scopes` + `tasks` filtering, paginated `/me/accounts`, `verifyFacebookPage`, `rememberAccount`).
  - [ ] Update `src/settings/save.ts`.
  - [ ] Run `npx vitest run test/save.test.ts test/youtube-save.test.ts` and commit.

### Task 4: Settings Routes, Origin Guard, Public View, & Settings UI
- **Files:** Modify `src/settings/origin.ts`, `src/settings/public.ts`, `src/settings/routes.ts`, `src/settings/page.ts`, `test/oauth.test.ts`, `test/api.test.ts`, `test/origin.test.ts`.
- **Steps:**
  - [ ] Rewrite `test/oauth.test.ts` and update `test/api.test.ts` & `test/origin.test.ts` for Unified Login + FLfB flows, preview-host block, verify-before-save, 0/1/N IG & FB pickers, `oauth_choices` expiry/nonce/bad-JSON/404, `Content-Type` enforcement, Disconnect route, and generalized UI markup.
  - [ ] Implement `src/settings/origin.ts`, `src/settings/public.ts`, `src/settings/routes.ts`, `src/settings/page.ts`.
  - [ ] Run `npx vitest run test/oauth.test.ts test/api.test.ts test/origin.test.ts` and commit.

### Task 5: Public Meta Compliance App & Server Wiring
- **Files:** Create `src/compliance/routes.ts`, `test/compliance.test.ts`; Modify `src/server.ts`.
- **Steps:**
  - [ ] Write failing tests in `test/compliance.test.ts` (real `:memory:` libsql): deauthorize, data-deletion idempotency, replay cutoff sparing newer rows & other platforms, `GET /meta/deletion/:code` (`200`/`404` + security headers), `405` on non-POST, empty `META_APP_SECRET` → `503`, malformed multipart → `400`.
  - [ ] Implement `src/compliance/routes.ts` and mount it before Clerk in `src/server.ts`.
  - [ ] Run `npx vitest run test/compliance.test.ts` and commit.

### Task 6: Documentation Updates
- **Files:** Modify `README.md`, `AGENTS.md`.
- **Steps:**
  - [ ] Update `README.md` and `AGENTS.md` to match the dedicated Meta Business app setup, env vars, compliance URLs, mandatory legacy purge cutover SQL, Live Check Gate, multi-user `ALLOWED_CLERK_EMAIL` note, Graph v27.0, and browser verification checklist.
  - [ ] Commit docs updates.

### Task 7: Full Test Suite, Typecheck, & Browser Verification
- **Steps:**
  - [ ] Run `npm test` and `npm run typecheck` and verify zero failures/errors.
  - [ ] Start local server against a temporary SQLite DB with seeded `oauth_choices` rows and verify all settings UI flows in Playwright (empty save, masked secret, failed test, sign-in before credentials, Disconnect + confirm, Instagram & Facebook pickers).
  - [ ] Stop temp server, remove temp DB, confirm clean `git status`.

# Social analytics

A hosted server that gives agents current numbers from your own Instagram, Facebook, TikTok, and YouTube accounts. You sign in with Clerk, connect each account once, and an agent signs in with that same account.

The site and the MCP endpoint run on Vercel. Platform tokens live in Turso, one row set per Clerk user. Set `ALLOWED_CLERK_EMAIL` to restrict the deployment to one person, or leave it unset for multi-user access (required for Meta App Review testers and external users).

## Requirements

- Node.js 22 or newer
- Accounts you administer:
  - Instagram professional account (Business or Creator)
  - Facebook Page you can analyze (`ANALYZE` task)
  - TikTok account, plus a TikTok developer app
  - YouTube channel, plus a Google Cloud OAuth client

## Run

```bash
npm install
npm start
```

Open [http://127.0.0.1:8787](http://127.0.0.1:8787). Set `PORT` if you need a different port. The settings page, the JSON API, and the HTTP MCP endpoint share that port, so the redirect URIs on the TikTok and YouTube cards change with it.

Each card has a short note on where credentials come from, **Sign in**, **Disconnect** (once connected or awaiting a choice), and **Test connection**. TikTok and YouTube cards also have credential fields and **Save**; after a secret is saved, the field is cleared and the placeholder shows the last four characters (leave a secret blank to keep the saved value).

**Copy for an agent** pulls the platforms and day count you choose, then shows the same JSON as `GET /api/analytics`. Copy that text and paste it into the agent.

## Connect an agent

Stdio and the settings page share the same database. Add this to Cursor, Claude Desktop, or Claude Code, and replace the path:

```json
{
  "mcpServers": {
    "social-analytics": {
      "command": "npm",
      "args": ["run", "stdio"],
      "cwd": "/absolute/path/to/get-social-analytics"
    }
  }
}
```

Agents that speak [streamable HTTP](https://modelcontextprotocol.io) use `https://get-social-analytics.vercel.app/mcp`. Add that URL and choose sign-in. Cursor, Claude, and other clients open Clerk and you approve access with the same account as the website.

Stdio writes protocol messages to stdout. Leave that stream alone if you are debugging the server.

## HTTP API

The API returns the same report as the MCP tools. A platform that is not connected, or that fails upstream, stays inside the report as `status: "error"` or `status: "not_configured"`. A bad query is HTTP 400. An unknown platform path is HTTP 404.

| Method | Path                       | What it returns                                                               |
| ------ | -------------------------- | ----------------------------------------------------------------------------- |
| `GET`  | `/api/platforms`           | Saved accounts, expiry, and capabilities. No live social call and no secrets. |
| `GET`  | `/api/analytics`           | Every platform.                                                               |
| `GET`  | `/api/analytics/:platform` | One of `instagram`, `facebook`, `tiktok`, `youtube`.                          |
| `GET`  | `/api/content`             | Ranked posts or videos for every platform.                                    |
| `GET`  | `/api/content/:platform`   | Ranked posts or videos for one platform.                                      |

`POST /api/analytics` and `POST /api/content` take the same JSON body as the matching MCP tool. A platform in the path overrides `platforms` in the body.

Query parameters match the tool arguments:

| Parameter      | Default       | Values                                                                                                 |
| -------------- | ------------- | ------------------------------------------------------------------------------------------------------ |
| `platforms`    | `all`         | Comma-separated ids, or `all`. Ignored when the path names one platform.                               |
| `period`       | `last_7_days` | `yesterday`, `last_7_days`, `last_28_days`, `last_30_days`, `last_90_days`, `this_month`, `last_month` |
| `start`, `end` |               | Inclusive `YYYY-MM-DD`. Use these instead of `period`.                                                 |
| `days`         |               | Whole number from 1 to 730, ending today and including today. Use this instead of `period`.            |
| `include`      | `both`        | `summary`, `content`, `both`. Content routes always return content.                                    |
| `contentLimit` | `10`          | `1`–`50`                                                                                               |
| `format`       | `json`        | `json`, or `markdown` (`text/markdown`, daily series omitted)                                          |

```bash
curl "http://127.0.0.1:8787/api/analytics/youtube?period=last_7_days"
curl "http://127.0.0.1:8787/api/analytics?platforms=instagram,tiktok&start=2026-10-01&end=2026-10-07&include=summary"
curl -X POST "http://127.0.0.1:8787/api/content/youtube" \
  -H "Content-Type: application/json" \
  -d '{"period":{"preset":"last_28_days"},"contentLimit":5}'
```

## Tools

Call `list_platforms` first. It reports which accounts are saved, the account name, token expiry, and what a later call can and cannot answer. It does not call the social APIs and it never returns secrets.

`get_analytics` is the decision tool. `get_content` returns posts or videos only, ranked by views, then engagements.

| Argument       | Default       | Values                                                        |
| -------------- | ------------- | ------------------------------------------------------------- |
| `platforms`    | `all`         | `instagram`, `facebook`, `tiktok`, `youtube`, `all`           |
| `period`       | `last_7_days` | A preset, or `{ "start": "YYYY-MM-DD", "end": "YYYY-MM-DD" }` |
| `format`       | `json`        | `json`, `markdown`                                            |
| `include`      | `both`        | `summary`, `content`, `both` (`get_analytics` only)           |
| `contentLimit` | `10`          | `1`–`50`                                                      |

Presets: `yesterday`, `last_7_days`, `last_28_days`, `last_30_days`, `last_90_days`, `this_month`, `last_month`. Ranges are inclusive calendar days in the timezone of the machine running the server. `last_7_days` includes today.

Markdown leaves out the daily series. JSON includes it when the platform has daily points.

One platform's failure does not fail the others. That block comes back as `status: "error"` or `status: "not_configured"` with `error.code`, `error.message`, and `error.action`.

## How to read a report

Every successful platform block has the same fields: `account`, `period.requested`, `period.applied`, `period.notes`, `summary`, optional `series`, optional `content`, and `unavailable`.

Each metric has an `aggregation` and a `source`:

- `period_total` — measured during the applied range
- `period_average` — a mean during the applied range. YouTube uses this for average view duration and average view percentage
- `snapshot` — the current value, such as follower count right now
- `content_lifetime_sum` — lifetime totals of items published in the range

`content[].metricWindow` is `period` or `lifetime`. Read `unavailable` and `period.notes` before treating a missing value, or a zero, as a result. A platform may clamp `period.applied` when the API does not store the range you asked for.

Shared summary keys, filled only when the mapping is real:

- `followers` — current snapshot
- `followers_gained` and `followers_lost` — period totals where the API has them
- `views`, `reach`, `engagements` — period totals where the API has them
- `watch_time_minutes` — YouTube only

### What each platform can actually return

**Instagram.** Account reach, views, and engagements for about the last 90 days. Daily follower totals cover about 30 days. Media counts are lifetime totals for posts published in the range. Accounts under 100 followers often get an empty insight set; that is reported as unavailable rather than zero. Uses Graph API `v27.0` with Instagram API with Unified Login (Business Integration System User token). [Instagram API with Unified Login](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started).

**Facebook.** Page views, post engagements, and follow changes, plus the current follower count. Reach is included only when Facebook returns one unique count for the whole range. Daily unique counts are not added together. Post reactions, comments, and shares are lifetime totals. Uses Graph API `v27.0` with Facebook Login for Business, verifies granted scopes and `ANALYZE` task eligibility, and asks you to choose a Page when more than one qualifies. [Facebook Login for Business](https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business).

**TikTok.** Current follower count, plus lifetime view, like, comment, and share counts for public videos posted in the range. TikTok's display API has no period analytics, so "last 7 days" means videos published in those 7 days. Their view totals are labeled `content_lifetime_sum`. Scopes: `user.info.basic`, `user.info.stats`, `video.list`. The access token expires in 24 hours. This server refreshes it and stores the rotated refresh token. [Login Kit](https://developers.tiktok.com/doc/login-kit-web).

**YouTube.** Period views, watch time, likes, comments, shares, and subscriber gain and loss, plus the current subscriber count. Content is ranked by activity during the range, including older videos. Analytics often omits the most recent one or two days. An API key cannot supply these reports. Scopes: `youtube.readonly` and `yt-analytics.readonly`. Enable YouTube Data API v3 and YouTube Analytics API. [Reports.query](https://developers.google.com/youtube/analytics/reference/reports/query).

## Connect a platform

### Instagram and Facebook (dedicated Meta Business app)

Instagram and Facebook use one dedicated Meta Business app (separate from any other app) on Graph API `v27.0` (`https://graph.facebook.com/v27.0`). All Graph API requests send `Authorization: Bearer <token>` and `appsecret_proof` (`HMAC-SHA256` with `META_APP_SECRET`), token exchanges use `POST`, and callbacks inspect tokens through `/debug_token` before saving. Meta sign-in works only on the production origin (`APP_ORIGIN` / `VERCEL_PROJECT_PRODUCTION_URL`) or localhost for local tests — Vercel preview URLs are rejected.

Set these environment variables:

| Variable                   | Purpose                                                                                                                                                                            |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `META_APP_ID`              | Dedicated Meta Business app ID.                                                                                                                                                    |
| `META_APP_SECRET`          | Dedicated Meta Business app secret (enable **Require App Secret** in Meta App Settings → Advanced).                                                                                |
| `META_INSTAGRAM_CONFIG_ID` | Facebook Login for Business configuration (**Instagram Login Compatible**, System-user access token, non-expiring, permissions `instagram_basic`, `instagram_manage_insights`).    |
| `META_FACEBOOK_CONFIG_ID`  | Facebook Login for Business configuration (Facebook Pages, User access token, permissions `pages_show_list`, `pages_read_engagement`, `pages_read_user_content`, `read_insights`). |

Configure both Valid OAuth Redirect URIs on the Meta app:

- `https://<production-host>/oauth/instagram/callback` (selected on `META_INSTAGRAM_CONFIG_ID`)
- `https://<production-host>/oauth/facebook/callback` (selected on `META_FACEBOOK_CONFIG_ID`)

Configure Meta compliance callbacks on the Meta app (served publicly by `src/server.ts` ahead of Clerk):

- **Deauthorize Callback URL:** `https://<production-host>/webhooks/meta/deauthorize`
- **Data Deletion Request URL:** `https://<production-host>/webhooks/meta/data-deletion`
- Status pages render at `https://<production-host>/meta/deletion/:code` with zero PII and `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow`, `Referrer-Policy: no-referrer`.

**Disconnect & revoking access:** Clicking **Disconnect** removes stored tokens and any pending account/Page choice from this server. To revoke the app's permission on Meta itself, remove it in **Meta Business Settings → Integrations → Connected apps** (Instagram) or **Facebook Settings → Business Integrations** (Facebook).

#### Production cutover & Live Check Gate

Before switching an existing deployment to the dedicated Meta app and registering webhooks:

1. Deploy this version with `META_APP_ID`, `META_APP_SECRET`, `META_INSTAGRAM_CONFIG_ID`, and `META_FACEBOOK_CONFIG_ID`.
2. Check and remove any legacy Meta rows minted under an older app (they lack `meta_user_id` / `meta_business_id`):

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

3. Run the **Live Check Gate** against the new Meta Business app before going live / submitting App Review:
   - Verify `POST /v27.0/oauth/access_token` succeeds for both Unified Login and Facebook Login for Business.
   - Verify `Authorization: Bearer <token>` + `appsecret_proof` succeeds with **Require App Secret** enabled.
   - Verify Instagram Unified Login returns a non-expiring Business Integration System User token, `/debug_token` returns expected `scopes` and `user_id`, and `/me/assigned_instagram_accounts` returns the shared professional account(s).
   - Register the Deauthorize and Data Deletion callback URLs and test both from Meta App Dashboard / Facebook Business Integrations.
4. For multi-user App Review & Live Mode: publish a Privacy Policy URL in Meta App Settings, complete Business Verification, request Advanced Access for `instagram_basic`, `instagram_manage_insights`, `pages_show_list`, `pages_read_engagement`, `pages_read_user_content`, and `read_insights`, and unset `ALLOWED_CLERK_EMAIL` when opening sign-in beyond a single Clerk user.

### TikTok and YouTube

TikTok and YouTube need a client id and secret saved on the card, then **Sign in**. With the default port their redirect URIs are `http://127.0.0.1:8787/oauth/tiktok/callback` and `http://127.0.0.1:8787/oauth/youtube/callback`.

Pasting a token still works for TikTok and YouTube. YouTube can be saved with only the client id and secret until sign-in returns a refresh token.

If Google does not return a refresh token, remove the app's access at [Google Account permissions](https://myaccount.google.com/permissions) and sign in again.

## Development

```bash
npm test
npm run typecheck
```

Tests mock `fetch` and use in-memory SQLite / `@libsql/client`. They cover period clamping, JSON and markdown formatting, API error mapping, Meta OAuth / `appsecret_proof` / `signed_request` compliance, Turso schema migration and race-safe updates, and TikTok and YouTube refresh persistence.

`AGENTS.md` is the working agreement for changes in this repo: where the code lives, and which report rules have to stay intact.

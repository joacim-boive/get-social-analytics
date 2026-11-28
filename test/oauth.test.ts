import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCredentialsOrNull } from "../src/credentials.js";
import { facebookAuthorizeUrl } from "../src/platforms/facebook.js";
import { instagramAuthorizeUrl } from "../src/platforms/instagram.js";
import { appSecretProof } from "../src/platforms/meta.js";
import { createSettingsApp } from "../src/settings/routes.js";
import { openStore, type CredentialStore } from "../src/store.js";

const directories: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.META_APP_ID;
  delete process.env.META_APP_SECRET;
  delete process.env.META_INSTAGRAM_CONFIG_ID;
  delete process.env.META_FACEBOOK_CONFIG_ID;
  delete process.env.APP_ORIGIN;
  delete process.env.VERCEL_URL;
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("Meta OAuth and settings routes", () => {
  it("returns null for unreadable legacy Meta rows instead of throwing", () => {
    expect(
      parseCredentialsOrNull("instagram", {
        accessToken: "igaatoken",
        appSecret: "secret",
      }),
    ).toBeNull();
    expect(
      parseCredentialsOrNull("facebook", {
        pageAccessToken: "page-token",
        pageId: "12",
      }),
    ).toBeNull();
  });

  it("builds Instagram Unified Login and Facebook Login for Business URLs on Graph v27.0 without scope or PKCE", () => {
    const instagram = new URL(
      instagramAuthorizeUrl({
        appId: "meta-app",
        configId: "ig-cfg",
        redirectUri: "http://127.0.0.1:8787/oauth/instagram/callback",
        state: "state-1",
      }),
    );
    expect(instagram.origin).toBe("https://www.facebook.com");
    expect(instagram.pathname).toBe("/v27.0/dialog/oauth");
    expect(instagram.searchParams.get("client_id")).toBe("meta-app");
    expect(instagram.searchParams.get("config_id")).toBe("ig-cfg");
    expect(instagram.searchParams.has("scope")).toBe(false);
    expect(instagram.searchParams.has("code_challenge")).toBe(false);

    const facebook = new URL(
      facebookAuthorizeUrl({
        appId: "meta-app",
        configId: "fb-cfg",
        redirectUri: "http://127.0.0.1:8787/oauth/facebook/callback",
        state: "state-2",
      }),
    );
    expect(facebook.origin).toBe("https://www.facebook.com");
    expect(facebook.pathname).toBe("/v27.0/dialog/oauth");
    expect(facebook.searchParams.get("client_id")).toBe("meta-app");
    expect(facebook.searchParams.get("config_id")).toBe("fb-cfg");
    expect(facebook.searchParams.has("scope")).toBe(false);
    expect(facebook.searchParams.has("code_challenge")).toBe(false);
  });

  it("rejects Vercel preview hosts for Meta sign-in", async () => {
    const { app, store } = tempApp();
    process.env.META_APP_ID = "meta-app";
    process.env.META_APP_SECRET = "meta-secret";
    process.env.META_INSTAGRAM_CONFIG_ID = "ig-cfg";
    process.env.APP_ORIGIN = "https://get-social-analytics.vercel.app";
    process.env.VERCEL_URL = "preview-1.vercel.app";
    const response = await app.request(
      "http://internal/oauth/instagram/start",
      {
        headers: {
          "x-forwarded-host": "preview-1.vercel.app",
          "x-forwarded-proto": "https",
        },
      },
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("error=instagram");
    store.close();
  });

  it("completes single-account Instagram Unified Login via POST token exchange, debug_token, and appsecret_proof", async () => {
    const { app, store } = tempApp();
    process.env.META_APP_ID = "meta-app";
    process.env.META_APP_SECRET = "meta-secret";
    process.env.META_INSTAGRAM_CONFIG_ID = "ig-cfg";

    const start = await app.request(
      "http://127.0.0.1:8787/oauth/instagram/start",
    );
    expect(start.status).toBe(302);
    const startUrl = new URL(start.headers.get("location") ?? "");
    expect(startUrl.pathname).toBe("/v27.0/dialog/oauth");
    expect(startUrl.searchParams.get("config_id")).toBe("ig-cfg");
    const state = startUrl.searchParams.get("state") ?? "";

    const expectedProof = appSecretProof("bisu-token", "meta-secret");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url === "https://graph.facebook.com/v27.0/oauth/access_token") {
          expect(init?.method).toBe("POST");
          expect(String(init?.body)).toContain("code=auth-code");
          expect(String(init?.body)).toContain("client_secret=meta-secret");
          return jsonResponse({ access_token: "bisu-token" });
        }
        if (url.startsWith("https://graph.facebook.com/v27.0/debug_token?")) {
          expect(headers.get("authorization")).toBe(
            "Bearer meta-app|meta-secret",
          );
          return jsonResponse({
            data: {
              is_valid: true,
              user_id: "sys-user-1",
              scopes: ["instagram_basic", "instagram_manage_insights"],
              data_access_expires_at: 0,
            },
          });
        }
        if (url.includes("/me/assigned_instagram_accounts")) {
          expect(headers.get("authorization")).toBe("Bearer bisu-token");
          expect(url).toContain(`appsecret_proof=${expectedProof}`);
          return jsonResponse({
            data: [{ id: "1789", username: "studio" }],
          });
        }
        if (
          url.includes("/me?") &&
          url.includes("client_business_id")
        ) {
          return jsonResponse({
            id: "sys-user-1",
            client_business_id: "biz-42",
          });
        }
        if (url.includes("/1789?fields=")) {
          expect(headers.get("authorization")).toBe("Bearer bisu-token");
          expect(url).toContain(`appsecret_proof=${expectedProof}`);
          return jsonResponse({
            id: "1789",
            username: "studio",
            name: "Studio",
            followers_count: 10,
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const callback = await app.request(
      `http://127.0.0.1:8787/oauth/instagram/callback?code=auth-code&state=${state}`,
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/?connected=instagram");
    expect(store.get("instagram")?.credentials).toEqual({
      accessToken: "bisu-token",
      accountId: "1789",
      clientBusinessId: "biz-42",
      systemUserId: "sys-user-1",
    });
    expect(store.get("instagram")?.account?.handle).toBe("studio");

    const testResponse = await app.request(
      "http://127.0.0.1:8787/api/connections/instagram/test",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
    );
    expect(testResponse.status).toBe(200);
    expect(await testResponse.json()).toMatchObject({
      ok: true,
      message: "Connected as Studio.",
    });
    store.close();
  });

  it("supports Instagram multi-account choice with nonce validation and keeps choice on verification failure", async () => {
    const { app, store } = tempApp();
    process.env.META_APP_ID = "meta-app";
    process.env.META_APP_SECRET = "meta-secret";
    process.env.META_INSTAGRAM_CONFIG_ID = "ig-cfg";

    const start = await app.request(
      "http://127.0.0.1:8787/oauth/instagram/start",
    );
    const state =
      new URL(start.headers.get("location") ?? "").searchParams.get("state") ??
      "";

    let failSecond = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url === "https://graph.facebook.com/v27.0/oauth/access_token") {
          return jsonResponse({ access_token: "bisu-multi" });
        }
        if (url.startsWith("https://graph.facebook.com/v27.0/debug_token?")) {
          return jsonResponse({
            data: {
              is_valid: true,
              user_id: "sys-user-2",
              scopes: ["instagram_basic", "instagram_manage_insights"],
            },
          });
        }
        if (url.includes("/me/assigned_instagram_accounts")) {
          return jsonResponse({
            data: [
              { id: "100", username: "first_acct" },
              { id: "200", username: "second_acct" },
            ],
          });
        }
        if (
          url.includes("/me?") &&
          url.includes("client_business_id")
        ) {
          return jsonResponse({
            id: "sys-user-2",
            client_business_id: "biz-99",
          });
        }
        if (url.includes("/200?fields=")) {
          if (failSecond) {
            return new Response(
              JSON.stringify({
                error: { message: "Temporarily blocked", code: 10 },
              }),
              { status: 403, headers: { "Content-Type": "application/json" } },
            );
          }
          return jsonResponse({
            id: "200",
            username: "second_acct",
            name: "Second",
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const callback = await app.request(
      `http://127.0.0.1:8787/oauth/instagram/callback?code=c1&state=${state}`,
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/?choose=instagram");

    const listed = await app.request(
      "http://127.0.0.1:8787/api/connections",
    );
    const listBody = await listed.json();
    const ig = listBody.connections.find(
      (c: { platform: string }) => c.platform === "instagram",
    );
    expect(ig.choices).toEqual([
      { id: "100", name: "@first_acct", current: false },
      { id: "200", name: "@second_acct", current: false },
    ]);
    expect(ig.choiceNonce).toEqual(expect.any(String));
    expect(JSON.stringify(listBody)).not.toContain("bisu-multi");

    const badNonce = await app.request(
      "http://127.0.0.1:8787/api/connections/instagram/choose",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "200", nonce: "wrong" }),
      },
    );
    expect(badNonce.status).toBe(400);
    expect((await badNonce.json()).message).toContain("expired");

    const failedVerify = await app.request(
      "http://127.0.0.1:8787/api/connections/instagram/choose",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "200", nonce: ig.choiceNonce }),
      },
    );
    expect(failedVerify.status).toBe(400);
    expect(store.get("instagram")).toBeNull();
    expect(await store.listChoices()).toHaveLength(1);

    failSecond = false;
    const chosen = await app.request(
      "http://127.0.0.1:8787/api/connections/instagram/choose",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "200", nonce: ig.choiceNonce }),
      },
    );
    expect(chosen.status).toBe(200);
    expect(store.get("instagram")?.credentials.accountId).toBe("200");
    expect(await store.listChoices()).toEqual([]);
    store.close();
  });

  it("filters Facebook Pages by granular_scopes and ANALYZE task and paginates /me/accounts", async () => {
    const { app, store } = tempApp();
    process.env.META_APP_ID = "meta-app";
    process.env.META_APP_SECRET = "meta-secret";
    process.env.META_FACEBOOK_CONFIG_ID = "fb-cfg";

    const start = await app.request(
      "http://127.0.0.1:8787/oauth/facebook/start",
    );
    const state =
      new URL(start.headers.get("location") ?? "").searchParams.get("state") ??
      "";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://graph.facebook.com/v27.0/oauth/access_token") {
          const body = String(init?.body ?? "");
          if (body.includes("grant_type=fb_exchange_token")) {
            return jsonResponse({ access_token: "user-long" });
          }
          return jsonResponse({ access_token: "user-short" });
        }
        if (url.includes("/debug_token?input_token=user-long")) {
          return jsonResponse({
            data: {
              is_valid: true,
              user_id: "meta-user-7",
              scopes: [
                "pages_show_list",
                "pages_read_engagement",
                "read_insights",
              ],
              granular_scopes: [
                { scope: "pages_read_engagement", target_ids: ["111", "222"] },
                { scope: "read_insights", target_ids: ["111", "222"] },
              ],
            },
          });
        }
        if (url.includes("/debug_token?input_token=page-222")) {
          return jsonResponse({
            data: {
              is_valid: true,
              scopes: ["pages_read_engagement", "read_insights"],
              expires_at: 0,
            },
          });
        }
        if (url.includes("/me/accounts") && !url.includes("after=cursor2")) {
          return jsonResponse({
            data: [
              {
                id: "111",
                name: "No Analyze",
                access_token: "page-111",
                tasks: ["MODERATE"],
              },
              {
                id: "333",
                name: "Not Granted",
                access_token: "page-333",
                tasks: ["ANALYZE"],
              },
            ],
            paging: {
              cursors: { after: "cursor2" },
              next: "https://graph.facebook.com/v27.0/me/accounts?after=cursor2",
            },
          });
        }
        if (url.includes("after=cursor2")) {
          return jsonResponse({
            data: [
              {
                id: "222",
                name: "Studio Page",
                access_token: "page-222",
                tasks: ["ANALYZE", "MANAGE"],
              },
            ],
          });
        }
        if (url.includes("/222?fields=")) {
          return jsonResponse({
            id: "222",
            name: "Studio Page",
            username: "studiopage",
            followers_count: 55,
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const callback = await app.request(
      `http://127.0.0.1:8787/oauth/facebook/callback?code=fb-code&state=${state}`,
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/?connected=facebook");
    expect(store.get("facebook")?.credentials).toEqual({
      pageAccessToken: "page-222",
      pageId: "222",
      metaUserId: "meta-user-7",
    });
    expect(store.get("facebook")?.account?.name).toBe("Studio Page");
    store.close();
  });

  it("enforces JSON Content-Type on POST /api/connections/*, allows DELETE without it, and disconnects legacy rows", async () => {
    const { app, store, dbPath } = tempApp();

    const wrongType = await app.request(
      "http://127.0.0.1:8787/api/connections/youtube",
      {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "{}",
      },
    );
    expect(wrongType.status).toBe(415);

    const rawDb = new DatabaseSync(dbPath);
    rawDb
      .prepare(
        `INSERT INTO connections (platform, credentials, updated_at)
         VALUES ('instagram', '{"accessToken":"legacy-only"}', ?)`,
      )
      .run(new Date().toISOString());
    rawDb.close();

    const connections = await (
      await app.request("http://127.0.0.1:8787/api/connections")
    ).json();
    const ig = connections.connections.find(
      (c: { platform: string }) => c.platform === "instagram",
    );
    expect(ig.configured).toBe(false);
    expect(ig.hasStoredRow).toBe(true);

    const html = await (await app.request("http://127.0.0.1:8787/")).text();
    expect(html).toContain('data-action="disconnect"');

    const deleted = await app.request(
      "http://127.0.0.1:8787/api/connections/instagram",
      { method: "DELETE" },
    );
    expect(deleted.status).toBe(200);
    const deleteBody = await deleted.json();
    expect(deleteBody.ok).toBe(true);
    expect(deleteBody.message).toContain("Meta settings");
    expect(store.has("instagram")).toBe(false);

    const unknownDelete = await app.request(
      "http://127.0.0.1:8787/api/connections/myspace",
      { method: "DELETE" },
    );
    expect(unknownDelete.status).toBe(404);
    store.close();
  });
});

function tempApp(): {
  app: ReturnType<typeof createSettingsApp>;
  store: CredentialStore;
  dbPath: string;
} {
  const directory = mkdtempSync(path.join(tmpdir(), "social-analytics-"));
  directories.push(directory);
  const dbPath = path.join(directory, "analytics.sqlite");
  const store = openStore(dbPath);
  return { app: createSettingsApp(store), store, dbPath };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

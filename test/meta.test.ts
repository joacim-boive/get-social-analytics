import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlatformApiError } from "../src/platforms/errors.js";
import { graphGet, META_GRAPH } from "../src/platforms/insights.js";
import {
  appSecretProof,
  debugMetaToken,
  deletionConfirmationCode,
  exchangeLongLivedUserToken,
  exchangeMetaOAuthCode,
  META_GRAPH_VERSION,
  metaAppConfig,
  metaAuthorizeUrl,
  metaFacebookConfig,
  metaInstagramConfig,
  verifyMetaSignedRequest,
} from "../src/platforms/meta.js";

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.META_APP_ID;
  delete process.env.META_APP_SECRET;
  delete process.env.META_INSTAGRAM_CONFIG_ID;
  delete process.env.META_FACEBOOK_CONFIG_ID;
});

function signPayload(payload: unknown, secret: string, pad = false): string {
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const sig = createHmac("sha256", secret).update(encodedPayload).digest();
  const encodedSig = pad
    ? sig.toString("base64").replace(/\+/g, "-").replace(/\//g, "_")
    : sig.toString("base64url");
  return `${encodedSig}.${encodedPayload}`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Meta core helpers", () => {
  it("uses Graph API v27.0 and trims Meta env configuration", () => {
    expect(META_GRAPH_VERSION).toBe("v27.0");
    expect(META_GRAPH).toBe("https://graph.facebook.com/v27.0");
    expect(metaAppConfig()).toBeNull();

    process.env.META_APP_ID = "  app-1  ";
    process.env.META_APP_SECRET = "   ";
    expect(metaAppConfig()).toBeNull();

    process.env.META_APP_SECRET = "  secret-1  ";
    expect(metaAppConfig()).toEqual({ appId: "app-1", appSecret: "secret-1" });
    expect(metaInstagramConfig()).toBeNull();
    expect(metaFacebookConfig()).toBeNull();

    process.env.META_INSTAGRAM_CONFIG_ID = " ig-cfg ";
    process.env.META_FACEBOOK_CONFIG_ID = " fb-cfg ";
    expect(metaInstagramConfig()).toEqual({
      appId: "app-1",
      appSecret: "secret-1",
      configId: "ig-cfg",
    });
    expect(metaFacebookConfig()).toEqual({
      appId: "app-1",
      appSecret: "secret-1",
      configId: "fb-cfg",
    });
  });

  it("computes appsecret_proof with appSecret as HMAC key and token as message", () => {
    const expected = createHmac("sha256", "my-secret")
      .update("my-token")
      .digest("hex");
    expect(appSecretProof("my-token", "my-secret")).toBe(expected);
  });

  it("sends Authorization Bearer header and appsecret_proof in graphGet without access_token in URL", async () => {
    process.env.META_APP_ID = "app-1";
    process.env.META_APP_SECRET = "secret-1";
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://graph.facebook.com");
      expect(url.pathname).toBe("/v27.0/12345");
      expect(url.searchParams.has("access_token")).toBe(false);
      expect(url.searchParams.get("appsecret_proof")).toBe(
        appSecretProof("tok-abc", "secret-1"),
      );
      expect(url.searchParams.get("fields")).toBe("id,name");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer tok-abc");
      return jsonResponse({ id: "12345", name: "Studio" });
    });
    vi.stubGlobal("fetch", fetchMock);

    const body = await graphGet(META_GRAPH, "12345", "tok-abc", {
      fields: "id,name",
    });
    expect(body).toEqual({ id: "12345", name: "Studio" });
  });

  it("builds Meta dialog/oauth URLs with config_id and no scope or PKCE", () => {
    const url = new URL(
      metaAuthorizeUrl({
        appId: "app-1",
        configId: "cfg-1",
        redirectUri: "https://get-social-analytics.vercel.app/oauth/instagram/callback",
        state: "state-1",
        prompt: "login",
      }),
    );
    expect(url.origin).toBe("https://www.facebook.com");
    expect(url.pathname).toBe("/v27.0/dialog/oauth");
    expect(url.searchParams.get("client_id")).toBe("app-1");
    expect(url.searchParams.get("config_id")).toBe("cfg-1");
    expect(url.searchParams.get("prompt")).toBe("login");
    expect(url.searchParams.has("scope")).toBe(false);
    expect(url.searchParams.has("code_challenge")).toBe(false);
  });

  it("exchanges OAuth code and long-lived user token via POST form body", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, method: init?.method, body: String(init?.body ?? "") });
        if (String(init?.body ?? "").includes("fb_exchange_token")) {
          return jsonResponse({ access_token: "long-user-token", expires_in: 5184000 });
        }
        return jsonResponse({ access_token: "short-token", expires_in: 3600 });
      }),
    );

    const shortToken = await exchangeMetaOAuthCode({
      appId: "app-1",
      appSecret: "secret-1",
      code: "code-1",
      redirectUri: "https://get-social-analytics.vercel.app/oauth/facebook/callback",
    });
    expect(shortToken.accessToken).toBe("short-token");

    const longToken = await exchangeLongLivedUserToken({
      appId: "app-1",
      appSecret: "secret-1",
      shortLivedToken: "short-token",
    });
    expect(longToken.accessToken).toBe("long-user-token");

    for (const call of calls) {
      expect(call.url).toBe("https://graph.facebook.com/v27.0/oauth/access_token");
      expect(call.method).toBe("POST");
      expect(call.url).not.toContain("secret-1");
      expect(call.body).toContain("client_secret=secret-1");
    }
  });

  it("inspects tokens via /debug_token with Bearer app credentials and verifies required scopes as a subset", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        expect(url.pathname).toBe("/v27.0/debug_token");
        expect(url.searchParams.get("input_token")).toBe("target-token");
        expect(url.searchParams.has("access_token")).toBe(false);
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe("Bearer app-1|secret-1");
        return jsonResponse({
          data: {
            is_valid: true,
            user_id: "987654321",
            expires_at: 0,
            scopes: [
              "instagram_basic",
              "instagram_manage_insights",
              "instagram_manage_messages",
            ],
            granular_scopes: [
              { scope: "read_insights", target_ids: ["111", "222"] },
            ],
          },
        });
      }),
    );

    const inspected = await debugMetaToken({
      appId: "app-1",
      appSecret: "secret-1",
      inputToken: "target-token",
      requiredScopes: ["instagram_basic", "instagram_manage_insights"],
    });
    expect(inspected).toEqual({
      userId: "987654321",
      expiresAt: null,
      scopes: [
        "instagram_basic",
        "instagram_manage_insights",
        "instagram_manage_messages",
      ],
      granularScopes: [{ scope: "read_insights", targetIds: ["111", "222"] }],
    });

    await expect(
      debugMetaToken({
        appId: "app-1",
        appSecret: "secret-1",
        inputToken: "target-token",
        requiredScopes: ["instagram_basic", "read_insights"],
      }),
    ).rejects.toMatchObject({ code: "permission_denied" });
  });

  it("rejects invalid /debug_token responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ data: { is_valid: false, scopes: [] } }),
      ),
    );
    await expect(
      debugMetaToken({
        appId: "app-1",
        appSecret: "secret-1",
        inputToken: "bad-token",
      }),
    ).rejects.toBeInstanceOf(PlatformApiError);
  });
});

describe("verifyMetaSignedRequest", () => {
  const secret = "meta-app-secret";

  it("accepts a valid unpadded or padded HMAC-SHA256 signed_request", () => {
    const valid = signPayload(
      { algorithm: "HMAC-SHA256", user_id: "1234567890", issued_at: 1700000000 },
      secret,
    );
    const result = verifyMetaSignedRequest(valid, secret);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.userId).toBe("1234567890");
      expect(result.value.issuedAt).toBe(1700000000);
    }

    const padded = signPayload(
      { algorithm: "hmac-sha256", user_id: "42" },
      secret,
      true,
    );
    const paddedResult = verifyMetaSignedRequest(padded, secret);
    expect(paddedResult.ok).toBe(true);
    if (paddedResult.ok) {
      expect(paddedResult.value.userId).toBe("42");
      expect(paddedResult.value.issuedAt).toBeNull();
    }
  });

  it("rejects tampered, wrong-algorithm, malformed, non-digit user_id, and oversized requests", () => {
    const valid = signPayload(
      { algorithm: "HMAC-SHA256", user_id: "123" },
      secret,
    );
    const [sig, payload] = valid.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({ algorithm: "HMAC-SHA256", user_id: "999" }),
      "utf8",
    ).toString("base64url");
    expect(verifyMetaSignedRequest(`${sig}.${tamperedPayload}`, secret)).toEqual({
      ok: false,
      reason: "bad_signature",
    });

    const wrongAlg = signPayload(
      { algorithm: "NONE", user_id: "123" },
      secret,
    );
    expect(verifyMetaSignedRequest(wrongAlg, secret)).toEqual({
      ok: false,
      reason: "bad_payload",
    });

    const badUserId = signPayload(
      { algorithm: "HMAC-SHA256", user_id: "not-digits" },
      secret,
    );
    expect(verifyMetaSignedRequest(badUserId, secret)).toEqual({
      ok: false,
      reason: "bad_payload",
    });

    expect(verifyMetaSignedRequest("bad!chars.abc", secret)).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(verifyMetaSignedRequest(`${sig}.${payload}.extra`, secret)).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(verifyMetaSignedRequest("a".repeat(4097), secret)).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(verifyMetaSignedRequest(null, secret)).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("derives a deterministic 32-hex confirmation code", () => {
    const codeA = deletionConfirmationCode("encoded-payload", secret);
    const codeB = deletionConfirmationCode("encoded-payload", secret);
    const codeC = deletionConfirmationCode("other-payload", secret);
    expect(codeA).toMatch(/^[0-9a-f]{32}$/);
    expect(codeA).toBe(codeB);
    expect(codeA).not.toBe(codeC);
  });
});

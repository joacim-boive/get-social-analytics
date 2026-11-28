import { Hono } from "hono";
import { createHash, randomBytes } from "node:crypto";
import { registerDataRoutes } from "../api/routes.js";
import type { OAuthChoice } from "../credentials.js";
import { getClient } from "../platforms/client.js";
import { PlatformApiError } from "../platforms/errors.js";
import {
  completeFacebookSignIn,
  facebookAuthorizeUrl,
  verifyFacebookPage,
} from "../platforms/facebook.js";
import {
  completeInstagramSignIn,
  instagramAuthorizeUrl,
  verifyInstagramAccount,
} from "../platforms/instagram.js";
import {
  metaAppConfig,
  metaFacebookConfig,
  metaInstagramConfig,
} from "../platforms/meta.js";
import { exchangeTikTokCode } from "../platforms/tiktok.js";
import { exchangeYouTubeCode } from "../platforms/youtube.js";
import type { PlatformId } from "../report/types.js";
import { isPlatformId, platformLabel } from "../report/types.js";
import type { CredentialStore } from "../store.js";
import { isRecord, readString } from "../util.js";
import { PLATFORM_FIELDS } from "./fields.js";
import {
  assertAllowedOrigin,
  assertMetaOrigin,
  requestOrigin,
} from "./origin.js";
import { renderSettingsPage, type PageNotice } from "./page.js";
import { listPublic, toPublic } from "./public.js";
import { saveConnection, SettingsError } from "./save.js";

const CHOICE_TTL_MS = 10 * 60 * 1000;

export type SettingsAppOptions = {
  viewer?: string | null;
  publishableKey?: string | null;
};

export function createSettingsApp(
  store: CredentialStore,
  options: SettingsAppOptions = {},
): Hono {
  const app = new Hono();
  registerDataRoutes(app, store);

  app.get("/favicon.ico", (c) => c.body(null, 204));

  app.use("/api/connections/*", async (c, next) => {
    if (c.req.method === "POST") {
      const contentType = c.req.header("content-type")?.toLowerCase() ?? "";
      if (!contentType.includes("application/json")) {
        return c.json(
          { ok: false, message: "Content-Type must be application/json." },
          415,
        );
      }
    }
    await next();
  });

  app.get("/", async (c) => {
    const origin = requestOrigin(c.req.url, c.req.raw.headers);
    const choices = await store.listChoices();
    return c.html(
      renderSettingsPage({
        origin,
        connections: listPublic(store, choices),
        notice: readNotice(c.req.query(), choices),
        viewer: options.viewer ?? null,
        publishableKey: options.publishableKey ?? null,
      }),
    );
  });

  app.get("/api/connections", async (c) => {
    const choices = await store.listChoices();
    return c.json({ connections: listPublic(store, choices) });
  });

  app.post("/api/connections/:platform", async (c) => {
    const platform = readPlatform(c.req.param("platform"));
    if (!platform) {
      return c.json({ ok: false, message: "Unknown platform." }, 404);
    }
    const choices = await store.listChoices();
    try {
      const body: unknown = await parseJsonBody(c.req);
      saveConnection(store, platform, body);
      return c.json({
        ok: true,
        message: "Saved.",
        connection: toPublic(store, platform, choices),
      });
    } catch (error) {
      return c.json(
        {
          ok: false,
          message: errorMessage(error),
          connection: toPublic(store, platform, choices),
        },
        error instanceof SettingsError ? 400 : 500,
      );
    }
  });

  app.post("/api/connections/:platform/choose", async (c) => {
    const rawPlatform = c.req.param("platform");
    if (rawPlatform !== "instagram" && rawPlatform !== "facebook") {
      return c.json({ ok: false, message: "Unknown platform." }, 404);
    }
    const platform = rawPlatform;
    let body: unknown;
    try {
      body = await parseJsonBody(c.req);
    } catch (error) {
      return c.json({ ok: false, message: errorMessage(error) }, 400);
    }
    const id = isRecord(body) ? readString(body, "id") : null;
    const nonce = isRecord(body) ? readString(body, "nonce") : null;
    if (!id || !nonce) {
      return c.json(
        { ok: false, message: "Choose an account from the list." },
        400,
      );
    }
    const choices = await store.listChoices();
    const pending = choices.find((entry) => entry.platform === platform);
    if (!pending || pending.nonce !== nonce) {
      return c.json(
        { ok: false, message: "That sign-in expired. Sign in again." },
        400,
      );
    }
    try {
      if (pending.platform === "instagram") {
        const option = pending.options.find((item) => item.id === id);
        if (!option) {
          return c.json(
            { ok: false, message: "Choose an account from the list." },
            400,
          );
        }
        const profile = await verifyInstagramAccount(
          pending.accessToken,
          option.id,
        );
        store.save(
          "instagram",
          {
            accessToken: pending.accessToken,
            accountId: profile.account.id,
            clientBusinessId: pending.clientBusinessId,
            systemUserId: pending.systemUserId,
          },
          {
            account: profile.account,
            tokenExpiresAt: pending.tokenExpiresAt,
          },
        );
        await store.drain();
        await store.clearChoice("instagram");
        const remaining = await store.listChoices();
        return c.json({
          ok: true,
          message: `Connected as ${profile.account.name}.`,
          connection: toPublic(store, "instagram", remaining),
        });
      }

      const option = pending.options.find((item) => item.id === id);
      if (!option) {
        return c.json(
          { ok: false, message: "Choose a Page from the list." },
          400,
        );
      }
      const appConfig = metaAppConfig();
      if (!appConfig) {
        throw new SettingsError("Facebook sign-in is not available yet.");
      }
      const verified = await verifyFacebookPage({
        appId: appConfig.appId,
        appSecret: appConfig.appSecret,
        pageAccessToken: option.accessToken,
        pageId: option.id,
        metaUserId: pending.metaUserId,
      });
      store.save("facebook", verified.credentials, {
        account: verified.account,
        tokenExpiresAt: verified.tokenExpiresAt,
      });
      await store.drain();
      await store.clearChoice("facebook");
      const remaining = await store.listChoices();
      return c.json({
        ok: true,
        message: `Connected as ${verified.account.name}.`,
        connection: toPublic(store, "facebook", remaining),
      });
    } catch (error) {
      return c.json(
        {
          ok: false,
          message: errorMessage(error),
          connection: toPublic(store, platform, choices),
        },
        400,
      );
    }
  });

  app.post("/api/connections/:platform/test", async (c) => {
    const platform = readPlatform(c.req.param("platform"));
    if (!platform) {
      return c.json({ ok: false, message: "Unknown platform." }, 404);
    }
    const choices = await store.listChoices();
    if (PLATFORM_FIELDS[platform].length > 0) {
      try {
        const body: unknown = await parseJsonBody(c.req);
        saveConnection(store, platform, body);
      } catch (error) {
        return c.json(
          {
            ok: false,
            message: errorMessage(error),
            connection: toPublic(store, platform, choices),
          },
          400,
        );
      }
    }
    try {
      const account = await getClient(platform).test(store);
      return c.json({
        ok: true,
        message: `Connected as ${account.name}.`,
        connection: toPublic(store, platform, choices),
      });
    } catch (error) {
      return c.json({
        ok: false,
        message: errorMessage(error),
        connection: toPublic(store, platform, choices),
      });
    }
  });

  app.delete("/api/connections/:platform", async (c) => {
    const platform = readPlatform(c.req.param("platform"));
    if (!platform) {
      return c.json({ ok: false, message: "Unknown platform." }, 404);
    }
    try {
      const remove = async () => {
        store.delete(platform);
        await store.drain();
      };
      if (platform === "tiktok" || platform === "youtube") {
        await store.withLock(`${platform}-refresh`, remove);
      } else {
        await remove();
        await store.clearChoice(platform);
      }
      const choices = await store.listChoices();
      const message =
        platform === "instagram" || platform === "facebook"
          ? "Disconnected here. The app stays listed in your Meta settings until you remove it there."
          : "Disconnected.";
      return c.json({
        ok: true,
        message,
        connection: toPublic(store, platform, choices),
      });
    } catch (error) {
      return c.json({ ok: false, message: errorMessage(error) }, 500);
    }
  });

  app.get("/oauth/:provider/start", async (c) => {
    const provider = readOAuthProvider(c.req.param("provider"));
    if (!provider) {
      return c.redirect(errorRedirect("oauth", "Unknown sign-in provider."));
    }
    try {
      const origin = requestOrigin(c.req.url, c.req.raw.headers);
      const redirectUri = oauthRedirect(origin, provider);
      const state = randomBytes(16).toString("base64url");
      const verifier = pkce();
      const destination = authorizeUrl(
        store,
        provider,
        redirectUri,
        state,
        verifier.challenge,
      );
      await store.saveOAuth(state, {
        provider,
        verifier: verifier.verifier,
        redirectUri,
        createdAt: Date.now(),
      });
      return c.redirect(destination);
    } catch (error) {
      return c.redirect(errorRedirect(provider, errorMessage(error)));
    }
  });

  app.get("/oauth/:provider/callback", async (c) => {
    const provider = readOAuthProvider(c.req.param("provider"));
    if (!provider) {
      return c.redirect(errorRedirect("oauth", "Unknown sign-in provider."));
    }
    const oauthError = c.req.query("error");
    if (oauthError) {
      return c.redirect(
        errorRedirect(provider, c.req.query("error_description") ?? oauthError),
      );
    }
    const state = c.req.query("state");
    const code = c.req.query("code");
    const pending = state ? await store.takeOAuth(state) : null;
    if (!pending || pending.provider !== provider) {
      return c.redirect(errorRedirect(provider, "Sign-in expired. Try again."));
    }
    if (!code) {
      return c.redirect(
        errorRedirect(provider, "The platform did not return a code."),
      );
    }
    try {
      const outcome = await storeExchangedCode(store, provider, code, pending);
      if (outcome.status === "choose") {
        const skipped =
          outcome.skippedCount && outcome.skippedCount > 0
            ? `&skipped=${outcome.skippedCount}`
            : "";
        return c.redirect(`/?choose=${provider}${skipped}`);
      }
      if (provider === "tiktok" || provider === "youtube") {
        await getClient(provider).test(store);
      }
      return c.redirect(`/?connected=${provider}`);
    } catch (error) {
      return c.redirect(errorRedirect(provider, errorMessage(error)));
    }
  });

  return app;
}

function readPlatform(value: string): PlatformId | null {
  return isPlatformId(value) ? value : null;
}

function readOAuthProvider(value: string): PlatformId | null {
  return isPlatformId(value) ? value : null;
}

async function parseJsonBody(req: { json(): Promise<unknown> }): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new SettingsError("Request body must be valid JSON.");
  }
}

function authorizeUrl(
  store: CredentialStore,
  provider: PlatformId,
  redirectUri: string,
  state: string,
  challenge: string,
): string {
  if (provider === "instagram") {
    const config = metaInstagramConfig();
    if (!config) {
      throw new SettingsError("Instagram sign-in is not available yet.");
    }
    return instagramAuthorizeUrl({
      appId: config.appId,
      configId: config.configId,
      redirectUri,
      state,
    });
  }
  if (provider === "facebook") {
    const config = metaFacebookConfig();
    if (!config) {
      throw new SettingsError("Facebook sign-in is not available yet.");
    }
    return facebookAuthorizeUrl({
      appId: config.appId,
      configId: config.configId,
      redirectUri,
      state,
    });
  }
  if (provider === "tiktok") {
    const connection = store.get("tiktok");
    if (!connection) {
      throw new SettingsError("Save the client key and secret first.");
    }
    const url = new URL("https://www.tiktok.com/v2/auth/authorize/");
    url.searchParams.set("client_key", connection.credentials.clientKey);
    url.searchParams.set("scope", "user.info.basic,user.info.stats,video.list");
    url.searchParams.set("response_type", "code");
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  }
  const connection = store.get("youtube");
  if (!connection) {
    throw new SettingsError("Save the client id and secret first.");
  }
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", connection.credentials.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set(
    "scope",
    "https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/yt-analytics.readonly",
  );
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

async function storeExchangedCode(
  store: CredentialStore,
  provider: PlatformId,
  code: string,
  pending: { verifier: string; redirectUri: string },
): Promise<{ status: "connected" } | { status: "choose"; skippedCount?: number }> {
  if (provider === "instagram") {
    const config = metaInstagramConfig();
    if (!config) {
      throw new SettingsError("Instagram sign-in is not available yet.");
    }
    const result = await completeInstagramSignIn({
      appId: config.appId,
      appSecret: config.appSecret,
      code,
      redirectUri: pending.redirectUri,
    });
    if (result.status === "choose") {
      await store.saveChoice({
        platform: "instagram",
        nonce: randomBytes(16).toString("base64url"),
        expiresAt: Date.now() + CHOICE_TTL_MS,
        accessToken: result.accessToken,
        clientBusinessId: result.clientBusinessId,
        systemUserId: result.systemUserId,
        tokenExpiresAt: result.tokenExpiresAt,
        options: result.options,
      });
      return { status: "choose" };
    }
    store.save("instagram", result.credentials, {
      account: result.account,
      tokenExpiresAt: result.tokenExpiresAt,
    });
    await store.drain();
    await store.clearChoice("instagram");
    return { status: "connected" };
  }

  if (provider === "facebook") {
    const config = metaFacebookConfig();
    if (!config) {
      throw new SettingsError("Facebook sign-in is not available yet.");
    }
    const result = await completeFacebookSignIn({
      appId: config.appId,
      appSecret: config.appSecret,
      code,
      redirectUri: pending.redirectUri,
    });
    if (result.status === "choose") {
      await store.saveChoice({
        platform: "facebook",
        nonce: randomBytes(16).toString("base64url"),
        expiresAt: Date.now() + CHOICE_TTL_MS,
        metaUserId: result.metaUserId,
        options: result.options,
      });
      return { status: "choose", skippedCount: result.skippedCount };
    }
    store.save("facebook", result.credentials, {
      account: result.account,
      tokenExpiresAt: result.tokenExpiresAt,
    });
    await store.drain();
    await store.clearChoice("facebook");
    return { status: "connected" };
  }

  if (provider === "tiktok") {
    const existing = store.get("tiktok");
    if (!existing) {
      throw new SettingsError("Save the client key and secret first.");
    }
    const exchanged = await exchangeTikTokCode({
      clientKey: existing.credentials.clientKey,
      clientSecret: existing.credentials.clientSecret,
      code,
      redirectUri: pending.redirectUri,
      codeVerifier: pending.verifier,
    });
    store.save(
      "tiktok",
      {
        ...existing.credentials,
        accessToken: exchanged.accessToken,
        refreshToken: exchanged.refreshToken,
        openId: exchanged.openId ?? null,
      },
      { account: null, tokenExpiresAt: exchanged.expiresAt },
    );
    return { status: "connected" };
  }

  const existing = store.get("youtube");
  if (!existing) {
    throw new SettingsError("Save the client id and secret first.");
  }
  const exchanged = await exchangeYouTubeCode({
    clientId: existing.credentials.clientId,
    clientSecret: existing.credentials.clientSecret,
    code,
    redirectUri: pending.redirectUri,
    codeVerifier: pending.verifier,
  });
  const refreshToken =
    exchanged.refreshToken ?? existing.credentials.refreshToken;
  if (!refreshToken) {
    throw new SettingsError(
      "Google did not return a refresh token. Remove the app's access and sign in again.",
    );
  }
  store.save(
    "youtube",
    {
      ...existing.credentials,
      refreshToken,
      accessToken: exchanged.accessToken,
    },
    { account: null, tokenExpiresAt: exchanged.expiresAt },
  );
  return { status: "connected" };
}

function readNotice(
  query: Record<string, string | undefined>,
  choices: OAuthChoice[],
): PageNotice | null {
  if (query.error && query.message) {
    return { tone: "error", text: query.message };
  }
  if (query.disconnected && isPlatformId(query.disconnected)) {
    const platform = query.disconnected;
    const extra =
      platform === "instagram" || platform === "facebook"
        ? " The app stays listed in your Meta settings until you remove it there."
        : "";
    return {
      tone: "ok",
      text: `${platformLabel(platform)} was disconnected here.${extra}`,
    };
  }
  if (query.connected && isPlatformId(query.connected)) {
    const extra = query.message ? ` ${query.message}` : "";
    return {
      tone: "ok",
      text: `${platformLabel(query.connected)} is signed in.${extra}`,
    };
  }
  const activeChoice =
    choices.find((entry) => entry.platform === query.choose) ?? choices[0];
  if (activeChoice) {
    const skipped = Number(query.skipped);
    const skippedNote =
      activeChoice.platform === "facebook" &&
      Number.isInteger(skipped) &&
      skipped > 0
        ? ` (${skipped} Page${skipped === 1 ? " was" : "s were"} skipped because insights access was not granted.)`
        : "";
    return {
      tone: "ok",
      text:
        activeChoice.platform === "instagram"
          ? "Choose the Instagram account to measure."
          : `Choose the Facebook Page to measure.${skippedNote}`,
    };
  }
  return null;
}

function errorRedirect(provider: string, message: string): string {
  return `/?error=${encodeURIComponent(provider)}&message=${encodeURIComponent(message)}`;
}

function oauthRedirect(origin: string, provider: PlatformId): string {
  if (provider === "instagram" || provider === "facebook") {
    assertMetaOrigin(origin);
  } else {
    assertAllowedOrigin(origin);
  }
  return `${origin}/oauth/${provider}/callback`;
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function errorMessage(error: unknown): string {
  if (error instanceof SettingsError) return error.message;
  if (error instanceof PlatformApiError) {
    const message = error.message.endsWith(".")
      ? error.message
      : `${error.message}.`;
    return `${message} ${error.action}`;
  }
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}

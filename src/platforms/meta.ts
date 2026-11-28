import { createHmac, timingSafeEqual } from "node:crypto";
import { asNumber, isRecord, readString } from "../util.js";
import { mapMetaError, PlatformApiError } from "./errors.js";
import { formBody, requestJson } from "./http.js";

export const META_GRAPH_VERSION = "v27.0";
export const META_GRAPH = `https://graph.facebook.com/${META_GRAPH_VERSION}`;

export type MetaAppConfig = {
  appId: string;
  appSecret: string;
};

export type MetaLoginConfig = MetaAppConfig & {
  configId: string;
};

export type MetaGranularScope = {
  scope: string;
  targetIds: string[] | null;
};

export type MetaTokenDebug = {
  userId: string | null;
  expiresAt: string | null;
  scopes: string[];
  granularScopes: MetaGranularScope[];
};

export type MetaSignedRequest = {
  userId: string;
  issuedAt: number | null;
  encodedPayload: string;
};

export type SignedRequestResult =
  | { ok: true; value: MetaSignedRequest }
  | { ok: false; reason: "malformed" | "bad_signature" | "bad_payload" };

const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/;

export function metaAppSecret(): string | null {
  const secret = process.env.META_APP_SECRET?.trim() ?? "";
  return secret.length > 0 ? secret : null;
}

export function metaAppConfig(): MetaAppConfig | null {
  const appId = process.env.META_APP_ID?.trim() ?? "";
  const appSecret = metaAppSecret();
  if (!appId || !appSecret) return null;
  return { appId, appSecret };
}

export function metaInstagramConfig(): MetaLoginConfig | null {
  const app = metaAppConfig();
  const configId = process.env.META_INSTAGRAM_CONFIG_ID?.trim() ?? "";
  if (!app || !configId) return null;
  return { ...app, configId };
}

export function metaFacebookConfig(): MetaLoginConfig | null {
  const app = metaAppConfig();
  const configId = process.env.META_FACEBOOK_CONFIG_ID?.trim() ?? "";
  if (!app || !configId) return null;
  return { ...app, configId };
}

export function appSecretProof(token: string, appSecret: string): string {
  return createHmac("sha256", appSecret).update(token).digest("hex");
}

export function metaAuthorizeUrl(args: {
  appId: string;
  configId: string;
  redirectUri: string;
  state: string;
  prompt?: string;
}): string {
  const url = new URL(
    `https://www.facebook.com/${META_GRAPH_VERSION}/dialog/oauth`,
  );
  url.searchParams.set("client_id", args.appId);
  url.searchParams.set("config_id", args.configId);
  url.searchParams.set("redirect_uri", args.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", args.state);
  if (args.prompt) url.searchParams.set("prompt", args.prompt);
  return url.toString();
}

export async function exchangeMetaOAuthCode(args: {
  appId: string;
  appSecret: string;
  code: string;
  redirectUri?: string;
}): Promise<{ accessToken: string; expiresAt: string | null }> {
  const fields: Record<string, string> = {
    client_id: args.appId,
    client_secret: args.appSecret,
    code: args.code,
  };
  if (args.redirectUri) fields.redirect_uri = args.redirectUri;
  return postOAuthAccessToken(fields);
}

export async function exchangeLongLivedUserToken(args: {
  appId: string;
  appSecret: string;
  shortLivedToken: string;
}): Promise<{ accessToken: string; expiresAt: string | null }> {
  return postOAuthAccessToken({
    grant_type: "fb_exchange_token",
    client_id: args.appId,
    client_secret: args.appSecret,
    fb_exchange_token: args.shortLivedToken,
  });
}

async function postOAuthAccessToken(
  fields: Record<string, string>,
): Promise<{ accessToken: string; expiresAt: string | null }> {
  const { status, body } = await requestJson(
    `${META_GRAPH}/oauth/access_token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody(fields),
    },
  );
  if (status >= 400 || !isRecord(body) || typeof body.access_token !== "string") {
    throw mapMetaError(body, status || 400);
  }
  const expiresIn = asNumber(body.expires_in);
  return {
    accessToken: body.access_token,
    expiresAt:
      expiresIn && expiresIn > 0
        ? new Date(Date.now() + expiresIn * 1000).toISOString()
        : null,
  };
}

export async function debugMetaToken(args: {
  appId: string;
  appSecret: string;
  inputToken: string;
  requiredScopes?: readonly string[];
}): Promise<MetaTokenDebug> {
  const url = new URL(`${META_GRAPH}/debug_token`);
  url.searchParams.set("input_token", args.inputToken);
  const { status, body } = await requestJson(url.toString(), {
    headers: {
      Authorization: `Bearer ${args.appId}|${args.appSecret}`,
    },
  });
  if (status >= 400 || (isRecord(body) && isRecord(body.error))) {
    throw mapMetaError(body, status || 400);
  }
  const data = isRecord(body) && isRecord(body.data) ? body.data : null;
  if (!data || data.is_valid !== true) {
    throw new PlatformApiError(
      "token_invalid",
      "Meta returned an invalid access token.",
      "Open the settings page and sign in again.",
      status || 401,
    );
  }
  const scopes = Array.isArray(data.scopes)
    ? data.scopes.filter((item): item is string => typeof item === "string")
    : [];
  const required = args.requiredScopes ?? [];
  const missing = required.filter((scope) => !scopes.includes(scope));
  if (missing.length > 0) {
    throw new PlatformApiError(
      "permission_denied",
      `Meta sign-in did not grant required permissions: ${missing.join(", ")}.`,
      "Check the Meta Login for Business configuration permissions, then sign in again.",
      403,
    );
  }
  const rawExpiresAt = asNumber(data.expires_at);
  const expiresAt =
    rawExpiresAt && rawExpiresAt > 0
      ? new Date(rawExpiresAt * 1000).toISOString()
      : null;
  const granularScopes = parseGranularScopes(data.granular_scopes);
  return {
    userId: readString(data, "user_id"),
    expiresAt,
    scopes,
    granularScopes,
  };
}

function parseGranularScopes(value: unknown): MetaGranularScope[] {
  if (!Array.isArray(value)) return [];
  const result: MetaGranularScope[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.scope !== "string") continue;
    const targets = Array.isArray(entry.target_ids)
      ? entry.target_ids.filter(
          (item): item is string => typeof item === "string" && item.length > 0,
        )
      : null;
    result.push({ scope: entry.scope, targetIds: targets });
  }
  return result;
}

export function verifyMetaSignedRequest(
  input: unknown,
  appSecret: string,
): SignedRequestResult {
  if (typeof input !== "string" || input.length > 4096) {
    return { ok: false, reason: "malformed" };
  }
  const parts = input.split(".");
  const [encodedSignature, encodedPayload] = parts;
  if (parts.length !== 2 || !encodedSignature || !encodedPayload) {
    return { ok: false, reason: "malformed" };
  }
  if (
    !BASE64URL.test(encodedSignature) ||
    !BASE64URL.test(encodedPayload)
  ) {
    return { ok: false, reason: "malformed" };
  }
  const signature = Buffer.from(encodedSignature, "base64url");
  const expected = createHmac("sha256", appSecret)
    .update(encodedPayload)
    .digest();
  if (
    signature.length !== expected.length ||
    !timingSafeEqual(signature, expected)
  ) {
    return { ok: false, reason: "bad_signature" };
  }
  let payload: unknown;
  try {
    payload = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    );
  } catch {
    return { ok: false, reason: "bad_payload" };
  }
  if (!isRecord(payload)) return { ok: false, reason: "bad_payload" };
  const algorithm = payload.algorithm;
  const userId = payload.user_id;
  if (
    typeof algorithm !== "string" ||
    algorithm.toUpperCase() !== "HMAC-SHA256"
  ) {
    return { ok: false, reason: "bad_payload" };
  }
  if (typeof userId !== "string" || !/^\d{1,32}$/.test(userId)) {
    return { ok: false, reason: "bad_payload" };
  }
  const issuedAt =
    typeof payload.issued_at === "number" && Number.isFinite(payload.issued_at)
      ? payload.issued_at
      : null;
  return { ok: true, value: { userId, issuedAt, encodedPayload } };
}

export function deletionConfirmationCode(
  encodedPayload: string,
  appSecret: string,
): string {
  return createHmac("sha256", appSecret)
    .update(`deletion:${encodedPayload}`)
    .digest()
    .subarray(0, 16)
    .toString("hex");
}

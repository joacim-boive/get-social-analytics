import type { PlatformId } from "../report/types.js";
import type { CredentialStore } from "../store.js";
import { isRecord, readString } from "../util.js";

export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsError";
  }
}

export function saveConnection(
  store: CredentialStore,
  platform: PlatformId,
  body: unknown,
): void {
  if (platform === "instagram") {
    throw new SettingsError("Use Sign in to connect Instagram.");
  }
  if (platform === "facebook") {
    throw new SettingsError("Use Sign in to connect Facebook.");
  }
  if (!isRecord(body)) throw new SettingsError("The form was empty.");
  if (platform === "tiktok") {
    saveTikTok(store, body);
    return;
  }
  saveYouTube(store, body);
}

function saveTikTok(
  store: CredentialStore,
  body: Record<string, unknown>,
): void {
  const existing = store.get("tiktok");
  const clientKey = publicField(
    body,
    "clientKey",
    existing?.credentials.clientKey ?? null,
    "Client key",
  );
  const clientSecret = secretField(
    body,
    "clientSecret",
    existing?.credentials.clientSecret ?? null,
    "Client secret",
  );
  const accessToken = optionalSecret(
    body,
    "accessToken",
    existing?.credentials.accessToken ?? null,
  );
  const refreshToken = optionalSecret(
    body,
    "refreshToken",
    existing?.credentials.refreshToken ?? null,
  );
  const replaced = accessToken.replaced || refreshToken.replaced;
  store.save(
    "tiktok",
    {
      clientKey: clientKey.value,
      clientSecret: clientSecret.value,
      accessToken: accessToken.value,
      refreshToken: refreshToken.value,
      openId: replaced ? null : (existing?.credentials.openId ?? null),
    },
    replaced ? { account: null, tokenExpiresAt: null } : {},
  );
}

function saveYouTube(
  store: CredentialStore,
  body: Record<string, unknown>,
): void {
  const existing = store.get("youtube");
  const clientId = publicField(
    body,
    "clientId",
    existing?.credentials.clientId ?? null,
    "Client id",
  );
  const clientSecret = secretField(
    body,
    "clientSecret",
    existing?.credentials.clientSecret ?? null,
    "Client secret",
  );
  const refreshToken = optionalSecret(
    body,
    "refreshToken",
    existing?.credentials.refreshToken ?? null,
  );
  store.save(
    "youtube",
    {
      clientId: clientId.value,
      clientSecret: clientSecret.value,
      refreshToken: refreshToken.value,
      accessToken: refreshToken.replaced
        ? null
        : (existing?.credentials.accessToken ?? null),
    },
    refreshToken.replaced ? { account: null, tokenExpiresAt: null } : {},
  );
}

function secretField(
  body: Record<string, unknown>,
  key: string,
  existing: string | null,
  label: string,
): { value: string; replaced: boolean } {
  const incoming = readString(body, key);
  if (!incoming || incoming.startsWith("••••")) {
    if (!existing) throw new SettingsError(`${label} is required.`);
    return { value: existing, replaced: false };
  }
  return { value: incoming, replaced: true };
}

function optionalSecret(
  body: Record<string, unknown>,
  key: string,
  existing: string | null,
): { value: string | null; replaced: boolean } {
  const incoming = readString(body, key);
  if (!incoming || incoming.startsWith("••••")) {
    return { value: existing, replaced: false };
  }
  return { value: incoming, replaced: true };
}

function publicField(
  body: Record<string, unknown>,
  key: string,
  existing: string | null,
  label: string,
): { value: string; replaced: boolean } {
  const incoming = readString(body, key);
  if (!incoming) {
    if (!existing) throw new SettingsError(`${label} is required.`);
    return { value: existing, replaced: false };
  }
  return { value: incoming, replaced: incoming !== existing };
}

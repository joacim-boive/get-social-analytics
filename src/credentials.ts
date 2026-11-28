import type { AccountProfile, PlatformId } from "./report/types.js";
import { isRecord, readString } from "./util.js";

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

export type TikTokCredentials = {
  clientKey: string;
  clientSecret: string;
  accessToken: string | null;
  refreshToken: string | null;
  openId: string | null;
};

export type YouTubeCredentials = {
  clientId: string;
  clientSecret: string;
  refreshToken: string | null;
  accessToken: string | null;
};

export type CredentialMap = {
  instagram: InstagramCredentials;
  facebook: FacebookCredentials;
  tiktok: TikTokCredentials;
  youtube: YouTubeCredentials;
};

export type StoredConnection<K extends PlatformId = PlatformId> = {
  platform: K;
  credentials: CredentialMap[K];
  account: AccountProfile | null;
  tokenExpiresAt: string | null;
  updatedAt: string;
};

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
  options: Array<{ id: string; username: string }>;
};

export type FacebookChoice = ChoiceBase & {
  platform: "facebook";
  metaUserId: string;
  options: Array<{ id: string; name: string; accessToken: string }>;
};

export type OAuthChoice = InstagramChoice | FacebookChoice;

export type MetaKeys = {
  metaUserId: string | null;
  metaBusinessId: string | null;
};

export function metaKeys<K extends PlatformId>(
  platform: K,
  credentials: CredentialMap[K],
): MetaKeys {
  if (platform === "facebook") {
    const facebook = credentials as FacebookCredentials;
    return { metaUserId: facebook.metaUserId, metaBusinessId: null };
  }
  if (platform === "instagram") {
    const instagram = credentials as InstagramCredentials;
    return { metaUserId: null, metaBusinessId: instagram.clientBusinessId };
  }
  return { metaUserId: null, metaBusinessId: null };
}

export function parseCredentials<K extends PlatformId>(
  platform: K,
  value: unknown,
): CredentialMap[K] {
  if (platform === "instagram") {
    return parseInstagram(value) as CredentialMap[K];
  }
  if (platform === "facebook") {
    return parseFacebook(value) as CredentialMap[K];
  }
  if (platform === "tiktok") return parseTikTok(value) as CredentialMap[K];
  return parseYouTube(value) as CredentialMap[K];
}

export function parseCredentialsOrNull<K extends PlatformId>(
  platform: K,
  value: unknown,
): CredentialMap[K] | null {
  try {
    return parseCredentials(platform, value);
  } catch (error) {
    if (platform === "instagram" || platform === "facebook") return null;
    throw error;
  }
}

export function parseOAuthChoice(value: unknown): OAuthChoice | null {
  if (!isRecord(value)) return null;
  const platform = readString(value, "platform");
  const nonce = readString(value, "nonce");
  const expiresAt =
    typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt)
      ? value.expiresAt
      : null;
  if (!nonce || expiresAt === null) return null;

  if (platform === "instagram") {
    const accessToken = readString(value, "accessToken");
    const clientBusinessId = readString(value, "clientBusinessId");
    const systemUserId = readString(value, "systemUserId");
    const tokenExpiresAt = readString(value, "tokenExpiresAt");
    if (!accessToken || !clientBusinessId || !systemUserId) return null;
    if (!Array.isArray(value.options)) return null;
    const options = value.options.flatMap((entry) => {
      if (!isRecord(entry)) return [];
      const id = readString(entry, "id");
      const username = readString(entry, "username");
      return id && username ? [{ id, username }] : [];
    });
    if (options.length === 0) return null;
    return {
      platform: "instagram",
      nonce,
      expiresAt,
      accessToken,
      clientBusinessId,
      systemUserId,
      tokenExpiresAt,
      options,
    };
  }

  if (platform === "facebook") {
    const metaUserId = readString(value, "metaUserId");
    if (!metaUserId || !Array.isArray(value.options)) return null;
    const options = value.options.flatMap((entry) => {
      if (!isRecord(entry)) return [];
      const id = readString(entry, "id");
      const name = readString(entry, "name");
      const accessToken = readString(entry, "accessToken");
      return id && name && accessToken ? [{ id, name, accessToken }] : [];
    });
    if (options.length === 0) return null;
    return {
      platform: "facebook",
      nonce,
      expiresAt,
      metaUserId,
      options,
    };
  }

  return null;
}

function parseInstagram(value: unknown): InstagramCredentials {
  const record = expectRecord(value, "Instagram");
  const accessToken = readString(record, "accessToken");
  const accountId = readString(record, "accountId");
  const clientBusinessId = readString(record, "clientBusinessId");
  const systemUserId = readString(record, "systemUserId");
  if (!accessToken || !accountId || !clientBusinessId || !systemUserId) {
    throw new Error("Instagram credentials are incomplete.");
  }
  return { accessToken, accountId, clientBusinessId, systemUserId };
}

function parseFacebook(value: unknown): FacebookCredentials {
  const record = expectRecord(value, "Facebook");
  const pageAccessToken = readString(record, "pageAccessToken");
  const pageId = readString(record, "pageId");
  const metaUserId = readString(record, "metaUserId");
  if (!pageAccessToken || !pageId || !metaUserId) {
    throw new Error("Facebook credentials are incomplete.");
  }
  return { pageAccessToken, pageId, metaUserId };
}

function parseTikTok(value: unknown): TikTokCredentials {
  const record = expectRecord(value, "TikTok");
  const clientKey = readString(record, "clientKey");
  const clientSecret = readString(record, "clientSecret");
  const accessToken = readString(record, "accessToken");
  const refreshToken = readString(record, "refreshToken");
  if (!clientKey || !clientSecret) {
    throw new Error("TikTok credentials are incomplete.");
  }
  return {
    clientKey,
    clientSecret,
    accessToken,
    refreshToken,
    openId: readString(record, "openId"),
  };
}

function parseYouTube(value: unknown): YouTubeCredentials {
  const record = expectRecord(value, "YouTube");
  const clientId = readString(record, "clientId");
  const clientSecret = readString(record, "clientSecret");
  if (!clientId || !clientSecret) {
    throw new Error("YouTube credentials are incomplete.");
  }
  return {
    clientId,
    clientSecret,
    refreshToken: readString(record, "refreshToken"),
    accessToken: readString(record, "accessToken"),
  };
}

function expectRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} credentials are unreadable.`);
  return value;
}

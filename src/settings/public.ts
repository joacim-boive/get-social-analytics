import type { CredentialMap, OAuthChoice } from "../credentials.js";
import type { AccountProfile, PlatformId } from "../report/types.js";
import { PLATFORM_IDS } from "../report/types.js";
import type { CredentialStore } from "../store.js";
import { isRecord, readString } from "../util.js";
import { PLATFORM_FIELDS } from "./fields.js";

export type PublicField = {
  set: boolean;
  last4: string | null;
  publicValue: string | null;
};

export type PublicChoice = {
  id: string;
  name: string;
  current: boolean;
};

export type PublicConnection = {
  platform: PlatformId;
  configured: boolean;
  hasStoredRow: boolean;
  account: AccountProfile | null;
  tokenExpiresAt: string | null;
  fields: Record<string, PublicField>;
  choices: PublicChoice[];
  choiceNonce: string | null;
};

export function listPublic(
  store: CredentialStore,
  choices: OAuthChoice[] = [],
): PublicConnection[] {
  return PLATFORM_IDS.map((platform) => toPublic(store, platform, choices));
}

export function toPublic(
  store: CredentialStore,
  platform: PlatformId,
  choices: OAuthChoice[] = [],
): PublicConnection {
  const connection = store.get(platform);
  const fields: Record<string, PublicField> = {};
  for (const field of PLATFORM_FIELDS[platform]) {
    const value = connection
      ? credentialField(connection.credentials, field.name)
      : null;
    if (!field.secret) {
      fields[field.name] = {
        set: value !== null,
        last4: null,
        publicValue: value,
      };
      continue;
    }
    fields[field.name] = {
      set: value !== null,
      last4: value ? value.slice(-4) : null,
      publicValue: null,
    };
  }
  const activeChoice = choices.find((entry) => entry.platform === platform);
  const currentId = connection?.account?.id ?? null;
  return {
    platform,
    configured: connection !== null,
    hasStoredRow: store.has(platform),
    account: connection?.account ?? null,
    tokenExpiresAt: connection?.tokenExpiresAt ?? null,
    fields,
    choices: formatChoices(activeChoice, currentId),
    choiceNonce: activeChoice?.nonce ?? null,
  };
}

function formatChoices(
  choice: OAuthChoice | undefined,
  currentId: string | null,
): PublicChoice[] {
  if (!choice) return [];
  if (choice.platform === "instagram") {
    return choice.options.map((option) => ({
      id: option.id,
      name: `@${option.username.replace(/^@/, "")}`,
      current: currentId === option.id,
    }));
  }
  return choice.options.map((option) => ({
    id: option.id,
    name: option.name,
    current: currentId === option.id,
  }));
}

function credentialField(
  credentials: CredentialMap[PlatformId],
  name: string,
): string | null {
  if (!isRecord(credentials)) return null;
  return readString(credentials, name);
}

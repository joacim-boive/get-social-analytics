import type { CredentialStore } from "../store.js";
import type { AccountProfile, PlatformId } from "../report/types.js";
import { platformLabel } from "../report/types.js";
import { PLATFORM_FIELDS } from "../settings/fields.js";
import { PlatformApiError } from "./errors.js";

export function rememberAccount<K extends PlatformId>(
  store: CredentialStore,
  platform: K,
  account: AccountProfile,
  tokenExpiresAt?: string | null,
): void {
  const current = store.get(platform);
  if (!current) return;
  if (tokenExpiresAt === undefined) {
    store.updateAccount(platform, account);
    return;
  }
  store.save(platform, current.credentials, { account, tokenExpiresAt });
}

export function requireConnection<K extends PlatformId>(
  store: CredentialStore,
  platform: K,
) {
  const connection = store.get(platform);
  if (!connection) {
    const action =
      PLATFORM_FIELDS[platform].length === 0
        ? "Open the settings page and use Sign in."
        : "Open the settings page and add credentials for this platform.";
    throw new PlatformApiError(
      "not_configured",
      `${platformLabel(platform)} is not connected.`,
      action,
    );
  }
  return connection;
}

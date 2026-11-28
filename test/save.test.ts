import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { saveConnection, SettingsError } from "../src/settings/save.js";
import { openStore, type CredentialStore } from "../src/store.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("connection saves", () => {
  it("rejects pasted token saves for Instagram and Facebook", () => {
    const store = tempStore();
    expect(() =>
      saveConnection(store, "instagram", { accessToken: "igaatoken1234" }),
    ).toThrow(SettingsError);
    expect(() =>
      saveConnection(store, "facebook", { pageAccessToken: "page-token-1234" }),
    ).toThrow(SettingsError);
    store.close();
  });

  it("keeps stored TikTok secrets and clears account and expiry when a token is replaced", () => {
    const store = tempStore();
    store.save(
      "tiktok",
      {
        clientKey: "client-key",
        clientSecret: "client-secret",
        accessToken: "access-token-1234",
        refreshToken: "refresh-token-1234",
        openId: "open-id",
      },
      {
        account: { id: "open-id", name: "Creator", handle: "creator" },
        tokenExpiresAt: "2026-12-01T00:00:00.000Z",
      },
    );
    saveConnection(store, "tiktok", {
      clientKey: "",
      clientSecret: "",
      accessToken: "",
      refreshToken: "",
    });
    expect(store.get("tiktok")?.credentials).toMatchObject({
      clientKey: "client-key",
      clientSecret: "client-secret",
      accessToken: "access-token-1234",
      refreshToken: "refresh-token-1234",
      openId: "open-id",
    });
    expect(store.get("tiktok")?.account?.id).toBe("open-id");
    expect(store.get("tiktok")?.tokenExpiresAt).toBe(
      "2026-12-01T00:00:00.000Z",
    );

    saveConnection(store, "tiktok", {
      clientKey: "",
      clientSecret: "",
      accessToken: "new-access-token",
      refreshToken: "",
    });
    expect(store.get("tiktok")?.account).toBeNull();
    expect(store.get("tiktok")?.tokenExpiresAt).toBeNull();
    expect(store.get("tiktok")?.credentials.openId).toBeNull();
    store.close();
  });

  it("clears YouTube account, access token, and expiry when refresh token is replaced", () => {
    const store = tempStore();
    store.save(
      "youtube",
      {
        clientId: "yt-id",
        clientSecret: "yt-secret",
        refreshToken: "refresh-old",
        accessToken: "access-old",
      },
      {
        account: { id: "ch-1", name: "Channel", handle: "@ch1" },
        tokenExpiresAt: "2026-12-01T00:00:00.000Z",
      },
    );
    saveConnection(store, "youtube", {
      clientId: "",
      clientSecret: "",
      refreshToken: "refresh-new",
    });
    expect(store.get("youtube")?.account).toBeNull();
    expect(store.get("youtube")?.tokenExpiresAt).toBeNull();
    expect(store.get("youtube")?.credentials.accessToken).toBeNull();
    store.close();
  });
});

function tempStore(): CredentialStore {
  const directory = mkdtempSync(path.join(tmpdir(), "social-analytics-"));
  directories.push(directory);
  return openStore(path.join(directory, "analytics.sqlite"));
}

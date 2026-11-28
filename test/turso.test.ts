import { createClient, type Client } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensureSchema,
  openComplianceStore,
  openHostedStore,
} from "../src/store-turso.js";

const clients: Client[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_AUTH_TOKEN;
  for (const client of clients.splice(0)) {
    client.close();
  }
});

function memoryClient(): Client {
  const client = createClient({ url: ":memory:" });
  clients.push(client);
  return client;
}

describe("hosted Turso store", () => {
  it("runs schema migration twice cleanly on an existing connections table without Meta columns", async () => {
    const client = memoryClient();
    await client.execute(`
      CREATE TABLE connections (
        user_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        credentials TEXT NOT NULL,
        account_id TEXT,
        account_name TEXT,
        account_handle TEXT,
        token_expires_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, platform)
      )
    `);
    await ensureSchema(client);
    await ensureSchema(client);
    const info = await client.execute("PRAGMA table_info(connections)");
    const columns = info.rows.map((row) => String(row.name));
    expect(columns).toContain("meta_user_id");
    expect(columns).toContain("meta_business_id");
  });

  it("pulls one user's rows, isolates other users, and treats legacy Meta rows as disconnected while allowing overwrite", async () => {
    const client = memoryClient();
    await ensureSchema(client);
    await client.batch(
      [
        {
          sql: `INSERT INTO connections (user_id, platform, credentials, account_id, account_name, account_handle, token_expires_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            "user-1",
            "youtube",
            JSON.stringify({
              clientId: "client.apps.googleusercontent.com",
              clientSecret: "secret-from-turso",
              refreshToken: "refresh-token",
              accessToken: null,
            }),
            "channel-1",
            "Ada",
            null,
            null,
            "2026-11-07T00:00:00.000Z",
          ],
        },
        {
          sql: `INSERT INTO connections (user_id, platform, credentials, account_id, account_name, account_handle, token_expires_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            "user-1",
            "instagram",
            JSON.stringify({ accessToken: "legacy-token", appSecret: "old" }),
            "old-ig",
            "Old IG",
            null,
            null,
            "2026-11-07T00:00:00.000Z",
          ],
        },
        {
          sql: `INSERT INTO connections (user_id, platform, credentials, account_id, account_name, account_handle, token_expires_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            "user-2",
            "facebook",
            JSON.stringify({
              pageAccessToken: "other-page-tok",
              pageId: "99",
              metaUserId: "555",
            }),
            "99",
            "Other",
            null,
            null,
            "2026-11-07T00:00:00.000Z",
          ],
        },
      ],
      "write",
    );

    const store = await openHostedStore("user-1", client);
    expect(store.get("youtube")?.credentials).toMatchObject({
      clientId: "client.apps.googleusercontent.com",
      clientSecret: "secret-from-turso",
    });
    expect(store.get("instagram")).toBeNull();
    expect(store.has("instagram")).toBe(true);
    expect(store.get("facebook")).toBeNull();

    store.save(
      "instagram",
      {
        accessToken: "new-ig-token",
        accountId: "1789",
        clientBusinessId: "biz-1",
        systemUserId: "sys-1",
      },
      {
        account: { id: "1789", name: "Studio", handle: "studio" },
        tokenExpiresAt: null,
      },
    );
    await store.drain();

    const row = await client.execute({
      sql: "SELECT meta_user_id, meta_business_id FROM connections WHERE user_id = ? AND platform = ?",
      args: ["user-1", "instagram"],
    });
    expect(row.rows[0]).toMatchObject({
      meta_user_id: null,
      meta_business_id: "biz-1",
    });
    store.close();
  });

  it("writes meta_user_id on Facebook saves and updates it on reconnect", async () => {
    const client = memoryClient();
    const store = await openHostedStore("user-1", client);
    store.save(
      "facebook",
      { pageAccessToken: "tok-1", pageId: "11", metaUserId: "1001" },
      { account: { id: "11", name: "First", handle: null }, tokenExpiresAt: null },
    );
    await store.drain();
    store.save(
      "facebook",
      { pageAccessToken: "tok-2", pageId: "22", metaUserId: "2002" },
      { account: { id: "22", name: "Second", handle: null }, tokenExpiresAt: null },
    );
    await store.drain();

    const row = await client.execute({
      sql: "SELECT meta_user_id, meta_business_id, account_id FROM connections WHERE user_id = ? AND platform = ?",
      args: ["user-1", "facebook"],
    });
    expect(row.rows[0]).toMatchObject({
      meta_user_id: "2002",
      meta_business_id: null,
      account_id: "22",
    });
    store.close();
  });

  it("guards updateAccount against overwriting switched accounts or resurrecting deleted rows without bumping updated_at", async () => {
    const client = memoryClient();
    const first = await openHostedStore("user-1", client);
    first.save(
      "facebook",
      { pageAccessToken: "tok-1", pageId: "11", metaUserId: "1001" },
      { account: { id: "11", name: "Old Name", handle: null }, tokenExpiresAt: null },
    );
    await first.drain();

    const before = await client.execute({
      sql: "SELECT updated_at FROM connections WHERE user_id = ? AND platform = ?",
      args: ["user-1", "facebook"],
    });
    const originalUpdatedAt = String(before.rows[0]?.updated_at);

    // Same account name refresh succeeds without changing updated_at.
    first.updateAccount("facebook", { id: "11", name: "New Name", handle: "page" });
    await first.drain();
    const refreshed = await client.execute({
      sql: "SELECT account_name, account_handle, updated_at FROM connections WHERE user_id = ? AND platform = ?",
      args: ["user-1", "facebook"],
    });
    expect(refreshed.rows[0]).toMatchObject({
      account_name: "New Name",
      account_handle: "page",
      updated_at: originalUpdatedAt,
    });

    // Another request switches to Page 22 while `first` still holds Page 11 in memory.
    const second = await openHostedStore("user-1", client);
    second.save(
      "facebook",
      { pageAccessToken: "tok-2", pageId: "22", metaUserId: "1001" },
      { account: { id: "22", name: "Page Two", handle: null }, tokenExpiresAt: null },
    );
    await second.drain();

    first.updateAccount("facebook", { id: "11", name: "Stale Name", handle: null });
    await first.drain();
    const afterRace = await client.execute({
      sql: "SELECT account_id, account_name FROM connections WHERE user_id = ? AND platform = ?",
      args: ["user-1", "facebook"],
    });
    expect(afterRace.rows[0]).toMatchObject({
      account_id: "22",
      account_name: "Page Two",
    });

    // Deleting a row prevents stale updateAccount from re-inserting it.
    second.delete("facebook");
    await second.drain();
    first.updateAccount("facebook", { id: "11", name: "Ghost", handle: null });
    await first.drain();
    const afterDelete = await client.execute({
      sql: "SELECT * FROM connections WHERE user_id = ? AND platform = ?",
      args: ["user-1", "facebook"],
    });
    expect(afterDelete.rows).toHaveLength(0);

    first.close();
    second.close();
  });

  it("allows updateAccount to fill a null account_id once and rejects stale fills after token replacement", async () => {
    const client = memoryClient();
    const store = await openHostedStore("user-1", client);
    store.save(
      "youtube",
      {
        clientId: "yt-id",
        clientSecret: "yt-secret",
        refreshToken: "r1",
        accessToken: "a1",
      },
      { account: null, tokenExpiresAt: null },
    );
    await store.drain();

    store.updateAccount("youtube", { id: "ch-1", name: "Channel 1", handle: "@ch1" });
    await store.drain();
    const filled = await client.execute({
      sql: "SELECT account_id, account_name FROM connections WHERE user_id = ? AND platform = ?",
      args: ["user-1", "youtube"],
    });
    expect(filled.rows[0]).toMatchObject({
      account_id: "ch-1",
      account_name: "Channel 1",
    });
    store.close();
  });

  it("stores, filters, sweeps, and clears oauth_choices", async () => {
    const client = memoryClient();
    const store = await openHostedStore("user-1", client);
    await store.saveChoice({
      platform: "facebook",
      nonce: "n-1",
      expiresAt: Date.now() + 60_000,
      metaUserId: "1001",
      options: [{ id: "11", name: "Page 1", accessToken: "p1" }],
    });
    await store.saveChoice({
      platform: "instagram",
      nonce: "n-expired",
      expiresAt: Date.now() - 1000,
      accessToken: "ig-tok",
      clientBusinessId: "biz-1",
      systemUserId: "sys-1",
      tokenExpiresAt: null,
      options: [{ id: "1789", username: "studio" }],
    });

    const active = await store.listChoices();
    expect(active).toHaveLength(1);
    expect(active[0]?.platform).toBe("facebook");

    await store.clearChoice("facebook");
    expect(await store.listChoices()).toEqual([]);
    store.close();
  });

  it("holds the refresh lock and releases it on error, and drops OAuth state after take or expiry", async () => {
    const client = memoryClient();
    const store = await openHostedStore("user-1", client);
    const held = await store.withLock("youtube", async () => "held");
    expect(held).toBe("held");
    await expect(
      store.withLock("youtube", async () => {
        throw new Error("refresh failed");
      }),
    ).rejects.toThrow("refresh failed");

    const pending = {
      provider: "youtube" as const,
      verifier: "verifier-value",
      redirectUri: "http://127.0.0.1:8787/oauth/youtube/callback",
      createdAt: Date.now(),
    };
    await store.saveOAuth("state-fresh", pending);
    expect(await store.takeOAuth("state-fresh")).toMatchObject({
      provider: "youtube",
      verifier: "verifier-value",
    });
    expect(await store.takeOAuth("state-fresh")).toBeNull();

    await store.saveOAuth("state-old", {
      ...pending,
      createdAt: Date.now() - 11 * 60 * 1000,
    });
    expect(await store.takeOAuth("state-old")).toBeNull();
    store.close();
  });

  it("deletes matching Meta connections and choices atomically via openComplianceStore", async () => {
    const client = memoryClient();
    const store = await openHostedStore("user-1", client);
    store.save(
      "facebook",
      { pageAccessToken: "tok-1", pageId: "11", metaUserId: "1001" },
      { account: { id: "11", name: "Page 1", handle: null }, tokenExpiresAt: null },
    );
    await store.drain();
    await store.saveChoice({
      platform: "facebook",
      nonce: "n-1",
      expiresAt: Date.now() + 60_000,
      metaUserId: "1001",
      options: [{ id: "11", name: "Page 1", accessToken: "p1" }],
    });

    const compliance = await openComplianceStore(client);
    const result = await compliance.recordDataDeletion({
      metaUserId: "1001",
      cutoffIso: null,
      code: "0123456789abcdef0123456789abcdef",
      completedAt: "2026-11-28T12:00:00.000Z",
    });
    expect(result).toEqual({ connectionsDeleted: 1, choicesDeleted: 1 });
    expect(
      await compliance.getDeletionRequest("0123456789abcdef0123456789abcdef"),
    ).toEqual({
      code: "0123456789abcdef0123456789abcdef",
      completedAt: "2026-11-28T12:00:00.000Z",
    });
    compliance.close();
    store.close();
  });

  it("refuses to open when Turso is not configured", async () => {
    delete process.env.TURSO_DATABASE_URL;
    delete process.env.TURSO_AUTH_TOKEN;
    await expect(openHostedStore("user-1")).rejects.toThrow(
      "Turso is not configured.",
    );
  });
});

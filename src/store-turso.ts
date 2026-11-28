import { createClient, type Client } from "@libsql/client";
import { randomBytes } from "node:crypto";
import {
  metaKeys,
  parseOAuthChoice,
  type MetaKeys,
  type OAuthChoice,
} from "./credentials.js";
import { isPlatformId, type AccountProfile, type PlatformId } from "./report/types.js";
import {
  openStore,
  type CredentialStore,
  type PersistedConnection,
  type StoredOAuth,
} from "./store.js";
import { delay, isRecord } from "./util.js";

const oauthTtlMs = 10 * 60 * 1000;
const lockTtlMs = 60_000;

const schemaReadyByClient = new WeakMap<Client, Promise<void>>();

export type DeletionRecord = {
  code: string;
  completedAt: string;
};

export type MetaComplianceStore = {
  deauthorizeByMetaUserId(
    metaUserId: string,
    cutoffIso: string | null,
  ): Promise<{ connectionsDeleted: number; choicesDeleted: number }>;
  recordDataDeletion(args: {
    metaUserId: string;
    cutoffIso: string | null;
    code: string;
    completedAt: string;
  }): Promise<{ connectionsDeleted: number; choicesDeleted: number }>;
  getDeletionRequest(code: string): Promise<DeletionRecord | null>;
  close(): void;
};

export async function openHostedStore(
  userId: string,
  injectedClient?: Client,
): Promise<CredentialStore> {
  const owned = !injectedClient;
  const remote = injectedClient ?? createTursoClient();
  await ensureSchema(remote);
  const local = openStore(":memory:");
  await pull(remote, userId, local);
  let chain = Promise.resolve();
  const queue = (job: () => Promise<void>) => {
    chain = chain.then(job);
  };

  return {
    get: (platform) => local.get(platform),
    has: (platform) => local.has(platform),
    save(platform, credentials, details) {
      const saved = local.save(platform, credentials, details);
      const row = local.exportRows().find((entry) => entry.platform === platform);
      const keys = metaKeys(platform, credentials);
      if (row) queue(() => upsertConnection(remote, userId, row, keys));
      return saved;
    },
    delete(platform) {
      local.delete(platform);
      queue(() => deleteConnection(remote, userId, platform));
    },
    updateAccount(platform, account) {
      const current = local.get(platform);
      if (!current) return;
      if (
        current.account?.id === account.id &&
        current.account.name === account.name &&
        current.account.handle === account.handle
      ) {
        return;
      }
      const previousUpdatedAt = current.updatedAt;
      local.updateAccount(platform, account);
      queue(() =>
        updateRemoteAccount(remote, userId, platform, account, previousUpdatedAt),
      );
    },
    async withLock(name, fn) {
      await chain;
      const owner = await acquireLock(remote, userId, name);
      try {
        await pull(remote, userId, local);
        const result = await fn();
        await chain;
        return result;
      } finally {
        await releaseLock(remote, userId, name, owner);
      }
    },
    async saveOAuth(state, pending) {
      const now = Date.now();
      await remote.execute({
        sql: `INSERT INTO oauth_pending (state, user_id, provider, verifier, redirect_uri, created_at)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(state) DO UPDATE SET
                user_id = excluded.user_id,
                provider = excluded.provider,
                verifier = excluded.verifier,
                redirect_uri = excluded.redirect_uri,
                created_at = excluded.created_at`,
        args: [
          state,
          userId,
          pending.provider,
          pending.verifier,
          pending.redirectUri,
          pending.createdAt,
        ],
      });
      await remote.batch(
        [
          {
            sql: "DELETE FROM oauth_pending WHERE created_at < ?",
            args: [now - oauthTtlMs],
          },
          {
            sql: "DELETE FROM oauth_choices WHERE expires_at <= ?",
            args: [now],
          },
        ],
        "write",
      );
    },
    async takeOAuth(state) {
      const result = await remote.execute({
        sql: "SELECT provider, verifier, redirect_uri, created_at FROM oauth_pending WHERE state = ? AND user_id = ?",
        args: [state, userId],
      });
      await remote.execute({
        sql: "DELETE FROM oauth_pending WHERE state = ? AND user_id = ?",
        args: [state, userId],
      });
      const row = result.rows[0];
      return readOAuth(row);
    },
    async saveChoice(choice) {
      const now = Date.now();
      await remote.batch(
        [
          {
            sql: "DELETE FROM oauth_choices WHERE expires_at <= ?",
            args: [now],
          },
          {
            sql: `INSERT INTO oauth_choices (user_id, platform, payload, meta_user_id, meta_business_id, expires_at)
                  VALUES (?, ?, ?, ?, ?, ?)
                  ON CONFLICT(user_id, platform) DO UPDATE SET
                    payload = excluded.payload,
                    meta_user_id = excluded.meta_user_id,
                    meta_business_id = excluded.meta_business_id,
                    expires_at = excluded.expires_at`,
            args: [
              userId,
              choice.platform,
              JSON.stringify(choice),
              choice.platform === "facebook" ? choice.metaUserId : null,
              choice.platform === "instagram" ? choice.clientBusinessId : null,
              choice.expiresAt,
            ],
          },
        ],
        "write",
      );
    },
    async listChoices() {
      const result = await remote.execute({
        sql: "SELECT payload FROM oauth_choices WHERE user_id = ? AND expires_at > ?",
        args: [userId, Date.now()],
      });
      const choices: OAuthChoice[] = [];
      for (const row of result.rows) {
        const record = asRecord(row);
        const raw = record ? text(record, "payload") : null;
        if (!raw) continue;
        try {
          const parsed = parseOAuthChoice(JSON.parse(raw));
          if (parsed) choices.push(parsed);
        } catch {
          continue;
        }
      }
      return choices;
    },
    async clearChoice(platform) {
      await remote.execute({
        sql: "DELETE FROM oauth_choices WHERE user_id = ? AND platform = ?",
        args: [userId, platform],
      });
    },
    drain: () => chain,
    close() {
      local.close();
      if (owned) remote.close();
    },
  };
}

export async function openComplianceStore(
  injectedClient?: Client,
): Promise<MetaComplianceStore> {
  const owned = !injectedClient;
  const remote = injectedClient ?? createTursoClient();
  await ensureSchema(remote);

  return {
    async deauthorizeByMetaUserId(metaUserId, cutoffIso) {
      const results = await remote.batch(
        [
          {
            sql: `DELETE FROM connections
                  WHERE platform IN ('instagram', 'facebook')
                    AND meta_user_id = ?
                    AND (? IS NULL OR updated_at <= ?)`,
            args: [metaUserId, cutoffIso, cutoffIso],
          },
          {
            sql: `DELETE FROM oauth_choices
                  WHERE platform IN ('instagram', 'facebook')
                    AND meta_user_id = ?`,
            args: [metaUserId],
          },
        ],
        "write",
      );
      return {
        connectionsDeleted: results[0]?.rowsAffected ?? 0,
        choicesDeleted: results[1]?.rowsAffected ?? 0,
      };
    },
    async recordDataDeletion(args) {
      const results = await remote.batch(
        [
          {
            sql: `DELETE FROM connections
                  WHERE platform IN ('instagram', 'facebook')
                    AND meta_user_id = ?
                    AND (? IS NULL OR updated_at <= ?)`,
            args: [args.metaUserId, args.cutoffIso, args.cutoffIso],
          },
          {
            sql: `DELETE FROM oauth_choices
                  WHERE platform IN ('instagram', 'facebook')
                    AND meta_user_id = ?`,
            args: [args.metaUserId],
          },
          {
            sql: `INSERT INTO meta_deletion_requests (code, completed_at)
                  VALUES (?, ?)
                  ON CONFLICT(code) DO NOTHING`,
            args: [args.code, args.completedAt],
          },
        ],
        "write",
      );
      return {
        connectionsDeleted: results[0]?.rowsAffected ?? 0,
        choicesDeleted: results[1]?.rowsAffected ?? 0,
      };
    },
    async getDeletionRequest(code) {
      const result = await remote.execute({
        sql: "SELECT code, completed_at FROM meta_deletion_requests WHERE code = ?",
        args: [code],
      });
      const record = asRecord(result.rows[0]);
      if (!record) return null;
      const foundCode = text(record, "code");
      const completedAt = text(record, "completed_at");
      if (!foundCode || !completedAt) return null;
      return { code: foundCode, completedAt };
    },
    close() {
      if (owned) remote.close();
    },
  };
}

export async function ensureSchema(client: Client): Promise<void> {
  const existing = schemaReadyByClient.get(client);
  if (existing) return existing;
  const run = migrateSchema(client).catch((error: unknown) => {
    schemaReadyByClient.delete(client);
    throw error;
  });
  schemaReadyByClient.set(client, run);
  return run;
}

async function migrateSchema(client: Client): Promise<void> {
  await client.batch(
    [
      `CREATE TABLE IF NOT EXISTS connections (
        user_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        credentials TEXT NOT NULL,
        account_id TEXT,
        account_name TEXT,
        account_handle TEXT,
        token_expires_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, platform)
      )`,
      `CREATE TABLE IF NOT EXISTS oauth_pending (
        state TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        verifier TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS refresh_locks (
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        owner TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, name)
      )`,
      `CREATE TABLE IF NOT EXISTS oauth_choices (
        user_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        payload TEXT NOT NULL,
        meta_user_id TEXT,
        meta_business_id TEXT,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, platform)
      )`,
      `CREATE TABLE IF NOT EXISTS meta_deletion_requests (
        code TEXT PRIMARY KEY,
        completed_at TEXT NOT NULL
      )`,
    ],
    "write",
  );

  const info = await client.execute("PRAGMA table_info(connections)");
  const existingColumns = new Set<string>();
  for (const row of info.rows) {
    const record = asRecord(row);
    const name = record ? text(record, "name") : null;
    if (name) existingColumns.add(name);
  }
  const missingColumns = [
    ["meta_user_id", "TEXT"],
    ["meta_business_id", "TEXT"],
  ] as const;
  for (const [column, definition] of missingColumns) {
    if (existingColumns.has(column)) continue;
    try {
      await client.execute(
        `ALTER TABLE connections ADD COLUMN ${column} ${definition}`,
      );
    } catch (error) {
      if (!isDuplicateColumnError(error)) throw error;
    }
  }
  await client.execute(
    "CREATE INDEX IF NOT EXISTS idx_connections_meta_user_id ON connections (meta_user_id)",
  );
}

function isDuplicateColumnError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return message.includes("duplicate column name");
}

function createTursoClient(): Client {
  const url = process.env.TURSO_DATABASE_URL;
  const authToken = process.env.TURSO_AUTH_TOKEN;
  if (!url || !authToken) throw new Error("Turso is not configured.");
  return createClient({ url, authToken });
}

async function pull(
  client: Client,
  userId: string,
  local: ReturnType<typeof openStore>,
): Promise<void> {
  const result = await client.execute({
    sql: `SELECT platform, credentials, account_id, account_name, account_handle, token_expires_at, updated_at
          FROM connections WHERE user_id = ?`,
    args: [userId],
  });
  const rows: PersistedConnection[] = [];
  for (const row of result.rows) {
    const parsed = readConnection(row);
    if (parsed) rows.push(parsed);
  }
  local.importRows(rows);
}

async function upsertConnection(
  client: Client,
  userId: string,
  row: PersistedConnection,
  keys: MetaKeys,
): Promise<void> {
  await client.execute({
    sql: `INSERT INTO connections (
            user_id, platform, credentials, account_id, account_name, account_handle,
            token_expires_at, updated_at, meta_user_id, meta_business_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(user_id, platform) DO UPDATE SET
            credentials = excluded.credentials,
            account_id = excluded.account_id,
            account_name = excluded.account_name,
            account_handle = excluded.account_handle,
            token_expires_at = excluded.token_expires_at,
            updated_at = excluded.updated_at,
            meta_user_id = excluded.meta_user_id,
            meta_business_id = excluded.meta_business_id`,
    args: [
      userId,
      row.platform,
      row.credentials,
      row.accountId,
      row.accountName,
      row.accountHandle,
      row.tokenExpiresAt,
      row.updatedAt,
      keys.metaUserId,
      keys.metaBusinessId,
    ],
  });
}

async function deleteConnection(
  client: Client,
  userId: string,
  platform: PlatformId,
): Promise<void> {
  await client.execute({
    sql: "DELETE FROM connections WHERE user_id = ? AND platform = ?",
    args: [userId, platform],
  });
}

async function updateRemoteAccount(
  client: Client,
  userId: string,
  platform: PlatformId,
  account: AccountProfile,
  previousUpdatedAt: string,
): Promise<void> {
  await client.execute({
    sql: `UPDATE connections
          SET account_id = ?, account_name = ?, account_handle = ?
          WHERE user_id = ? AND platform = ?
            AND (account_id = ? OR (account_id IS NULL AND updated_at = ?))`,
    args: [
      account.id,
      account.name,
      account.handle,
      userId,
      platform,
      account.id,
      previousUpdatedAt,
    ],
  });
}

async function acquireLock(
  client: Client,
  userId: string,
  name: string,
): Promise<string> {
  const owner = randomBytes(16).toString("hex");
  const started = Date.now();
  while (Date.now() - started < 15_000) {
    try {
      await client.batch(
        [
          {
            sql: "DELETE FROM refresh_locks WHERE user_id = ? AND name = ? AND expires_at < ?",
            args: [userId, name, Date.now()],
          },
          {
            sql: "INSERT INTO refresh_locks (user_id, name, owner, expires_at) VALUES (?, ?, ?, ?)",
            args: [userId, name, owner, Date.now() + lockTtlMs],
          },
        ],
        "write",
      );
      return owner;
    } catch {
      await delay(40);
    }
  }
  throw new Error(`Timed out waiting for ${name}.`);
}

async function releaseLock(
  client: Client,
  userId: string,
  name: string,
  owner: string,
): Promise<void> {
  await client.execute({
    sql: "DELETE FROM refresh_locks WHERE user_id = ? AND name = ? AND owner = ?",
    args: [userId, name, owner],
  });
}

function readConnection(row: unknown): PersistedConnection | null {
  const record = asRecord(row);
  if (!record) return null;
  const platform = text(record, "platform");
  const credentials = text(record, "credentials");
  const updatedAt = text(record, "updated_at");
  if (!platform || !isPlatformId(platform) || !credentials || !updatedAt) {
    return null;
  }
  return {
    platform,
    credentials,
    accountId: text(record, "account_id"),
    accountName: text(record, "account_name"),
    accountHandle: text(record, "account_handle"),
    tokenExpiresAt: text(record, "token_expires_at"),
    updatedAt,
  };
}

function readOAuth(row: unknown): StoredOAuth | null {
  const record = asRecord(row);
  if (!record) return null;
  const provider = text(record, "provider");
  const verifier = text(record, "verifier");
  const redirectUri = text(record, "redirect_uri");
  const createdAt = numberValue(record.created_at);
  if (
    !provider ||
    !isPlatformId(provider) ||
    !verifier ||
    !redirectUri ||
    createdAt === null
  ) {
    return null;
  }
  if (Date.now() - createdAt > oauthTtlMs) return null;
  return { provider, verifier, redirectUri, createdAt };
}

function asRecord(row: unknown): Record<string, unknown> | null {
  return isRecord(row) ? row : null;
}

function text(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (typeof value === "string" && value.length > 0) return value;
  return null;
}

function numberValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  return null;
}

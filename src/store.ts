import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import {
  parseCredentialsOrNull,
  parseOAuthChoice,
  type CredentialMap,
  type OAuthChoice,
  type StoredConnection,
} from "./credentials.js";
import { isPlatformId, type AccountProfile, type PlatformId } from "./report/types.js";
import { delay, isNodeError, isRecord } from "./util.js";

type ConnectionRow = {
  platform: string;
  credentials: string;
  account_id: string | null;
  account_name: string | null;
  account_handle: string | null;
  token_expires_at: string | null;
  updated_at: string;
};

export type StoredOAuth = {
  provider: PlatformId;
  verifier: string;
  redirectUri: string;
  createdAt: number;
};

export type PersistedConnection = {
  platform: PlatformId;
  credentials: string;
  accountId: string | null;
  accountName: string | null;
  accountHandle: string | null;
  tokenExpiresAt: string | null;
  updatedAt: string;
};

export type CredentialStore = {
  get<K extends PlatformId>(platform: K): StoredConnection<K> | null;
  has(platform: PlatformId): boolean;
  save<K extends PlatformId>(
    platform: K,
    credentials: CredentialMap[K],
    details?: { account?: AccountProfile | null; tokenExpiresAt?: string | null },
  ): StoredConnection<K>;
  delete(platform: PlatformId): void;
  updateAccount(platform: PlatformId, account: AccountProfile): void;
  withLock<T>(name: string, fn: () => Promise<T>): Promise<T>;
  saveOAuth(state: string, pending: StoredOAuth): Promise<void>;
  takeOAuth(state: string): Promise<StoredOAuth | null>;
  saveChoice(choice: OAuthChoice): Promise<void>;
  listChoices(): Promise<OAuthChoice[]>;
  clearChoice(platform: OAuthChoice["platform"]): Promise<void>;
  drain(): Promise<void>;
  close(): void;
};

export type SqliteStore = CredentialStore & {
  exportRows(): PersistedConnection[];
  importRows(rows: PersistedConnection[]): void;
};

const DEFAULT_PATH = fileURLToPath(new URL("../data/analytics.sqlite", import.meta.url));

export function openStore(dbPath = DEFAULT_PATH): SqliteStore {
  const memory = dbPath === ":memory:";
  const directory = memory ? "" : path.dirname(dbPath);
  if (!memory) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
  }
  const db = new Database(dbPath);
  if (!memory) {
    db.pragma("journal_mode = WAL");
    db.pragma("busy_timeout = 5000");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS connections (
      platform TEXT PRIMARY KEY,
      credentials TEXT NOT NULL,
      account_id TEXT,
      account_name TEXT,
      account_handle TEXT,
      token_expires_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_pending (
      state TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      verifier TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_choices (
      platform TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      meta_user_id TEXT,
      meta_business_id TEXT,
      expires_at INTEGER NOT NULL
    );
  `);
  if (!memory) tighten(dbPath);

  const selectOne = db.prepare("SELECT * FROM connections WHERE platform = ?");
  const selectExists = db.prepare("SELECT 1 FROM connections WHERE platform = ?");
  const selectAll = db.prepare("SELECT * FROM connections");
  const deleteOne = db.prepare("DELETE FROM connections WHERE platform = ?");
  const deleteAll = db.prepare("DELETE FROM connections");
  const updateAccountStmt = db.prepare(`
    UPDATE connections
    SET account_id = @account_id,
        account_name = @account_name,
        account_handle = @account_handle
    WHERE platform = @platform
      AND (account_id = @account_id OR (account_id IS NULL AND updated_at = @updated_at))
  `);
  const deleteOAuth = db.prepare("DELETE FROM oauth_pending WHERE created_at < ?");
  const insertOAuth = db.prepare(`
    INSERT INTO oauth_pending (state, provider, verifier, redirect_uri, created_at)
    VALUES (@state, @provider, @verifier, @redirect_uri, @created_at)
    ON CONFLICT(state) DO UPDATE SET
      provider = excluded.provider,
      verifier = excluded.verifier,
      redirect_uri = excluded.redirect_uri,
      created_at = excluded.created_at
  `);
  const selectOAuth = db.prepare("SELECT * FROM oauth_pending WHERE state = ?");
  const removeOAuth = db.prepare("DELETE FROM oauth_pending WHERE state = ?");
  const upsertChoice = db.prepare(`
    INSERT INTO oauth_choices (platform, payload, meta_user_id, meta_business_id, expires_at)
    VALUES (@platform, @payload, @meta_user_id, @meta_business_id, @expires_at)
    ON CONFLICT(platform) DO UPDATE SET
      payload = excluded.payload,
      meta_user_id = excluded.meta_user_id,
      meta_business_id = excluded.meta_business_id,
      expires_at = excluded.expires_at
  `);
  const deleteExpiredChoices = db.prepare("DELETE FROM oauth_choices WHERE expires_at <= ?");
  const selectActiveChoices = db.prepare("SELECT payload FROM oauth_choices WHERE expires_at > ?");
  const deleteChoice = db.prepare("DELETE FROM oauth_choices WHERE platform = ?");
  const upsert = db.prepare(`
    INSERT INTO connections (platform, credentials, account_id, account_name, account_handle, token_expires_at, updated_at)
    VALUES (@platform, @credentials, @account_id, @account_name, @account_handle, @token_expires_at, @updated_at)
    ON CONFLICT(platform) DO UPDATE SET
      credentials = excluded.credentials,
      account_id = excluded.account_id,
      account_name = excluded.account_name,
      account_handle = excluded.account_handle,
      token_expires_at = excluded.token_expires_at,
      updated_at = excluded.updated_at
  `);

  return {
    get(platform) {
      const row = selectOne.get(platform);
      if (!row) return null;
      return readRowOrNull(platform, row);
    },
    has(platform) {
      return selectExists.get(platform) !== undefined;
    },
    save(platform, credentials, details) {
      const existing = selectOne.get(platform);
      const previous = existing ? readRowOrNull(platform, existing) : null;
      const account =
        details && "account" in details ? (details.account ?? null) : (previous?.account ?? null);
      const tokenExpiresAt =
        details && "tokenExpiresAt" in details
          ? (details.tokenExpiresAt ?? null)
          : (previous?.tokenExpiresAt ?? null);
      const updatedAt = new Date().toISOString();
      upsert.run({
        platform,
        credentials: JSON.stringify(credentials),
        account_id: account?.id ?? null,
        account_name: account?.name ?? null,
        account_handle: account?.handle ?? null,
        token_expires_at: tokenExpiresAt,
        updated_at: updatedAt,
      });
      if (!memory) tighten(dbPath);
      const saved = selectOne.get(platform);
      const parsed = saved ? readRowOrNull(platform, saved) : null;
      if (!parsed) throw new Error(`Failed to save ${platform} credentials.`);
      return parsed;
    },
    delete(platform) {
      deleteOne.run(platform);
      if (!memory) tighten(dbPath);
    },
    updateAccount(platform, account) {
      const row = selectOne.get(platform);
      const current = row ? readRowOrNull(platform, row) : null;
      if (!current) return;
      if (
        current.account?.id === account.id &&
        current.account.name === account.name &&
        current.account.handle === account.handle
      ) {
        return;
      }
      updateAccountStmt.run({
        platform,
        account_id: account.id,
        account_name: account.name,
        account_handle: account.handle,
        updated_at: current.updatedAt,
      });
      if (!memory) tighten(dbPath);
    },
    withLock(name, fn) {
      if (memory) return fn();
      return withFileLock(directory, name, fn);
    },
    async saveOAuth(state, pending) {
      const now = Date.now();
      deleteOAuth.run(now - 10 * 60 * 1000);
      deleteExpiredChoices.run(now);
      insertOAuth.run({
        state,
        provider: pending.provider,
        verifier: pending.verifier,
        redirect_uri: pending.redirectUri,
        created_at: pending.createdAt,
      });
    },
    async takeOAuth(state) {
      deleteOAuth.run(Date.now() - 10 * 60 * 1000);
      const row = selectOAuth.get(state);
      removeOAuth.run(state);
      if (!isOAuthRow(row)) return null;
      if (Date.now() - row.created_at > 10 * 60 * 1000) return null;
      if (!isPlatformId(row.provider)) return null;
      const provider = row.provider;
      return {
        provider,
        verifier: row.verifier,
        redirectUri: row.redirect_uri,
        createdAt: row.created_at,
      };
    },
    async saveChoice(choice) {
      deleteExpiredChoices.run(Date.now());
      upsertChoice.run({
        platform: choice.platform,
        payload: JSON.stringify(choice),
        meta_user_id: choice.platform === "facebook" ? choice.metaUserId : null,
        meta_business_id:
          choice.platform === "instagram" ? choice.clientBusinessId : null,
        expires_at: choice.expiresAt,
      });
      if (!memory) tighten(dbPath);
    },
    async listChoices() {
      const rows = selectActiveChoices.all(Date.now());
      const choices: OAuthChoice[] = [];
      for (const row of rows) {
        if (!isRecord(row) || typeof row.payload !== "string") continue;
        try {
          const parsed = parseOAuthChoice(JSON.parse(row.payload));
          if (parsed) choices.push(parsed);
        } catch {
          continue;
        }
      }
      return choices;
    },
    async clearChoice(platform) {
      deleteChoice.run(platform);
      if (!memory) tighten(dbPath);
    },
    async drain() {},
    exportRows() {
      return selectAll.all().flatMap((row) => {
        if (!isConnectionRow(row)) return [];
        const platform = row.platform;
        if (!isPlatformId(platform)) return [];
        return [
          {
            platform,
            credentials: row.credentials,
            accountId: row.account_id,
            accountName: row.account_name,
            accountHandle: row.account_handle,
            tokenExpiresAt: row.token_expires_at,
            updatedAt: row.updated_at,
          },
        ];
      });
    },
    importRows(rows) {
      deleteAll.run();
      for (const row of rows) {
        upsert.run({
          platform: row.platform,
          credentials: row.credentials,
          account_id: row.accountId,
          account_name: row.accountName,
          account_handle: row.accountHandle,
          token_expires_at: row.tokenExpiresAt,
          updated_at: row.updatedAt,
        });
      }
    },
    close() {
      db.close();
    },
  };
}

function readRowOrNull<K extends PlatformId>(
  platform: K,
  row: unknown,
): StoredConnection<K> | null {
  if (!isConnectionRow(row)) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(row.credentials);
  } catch {
    if (platform === "instagram" || platform === "facebook") return null;
    throw new Error("Credential row is unreadable.");
  }
  const credentials = parseCredentialsOrNull(platform, parsedJson);
  if (!credentials) return null;
  return {
    platform,
    credentials,
    account: row.account_id
      ? {
          id: row.account_id,
          name: row.account_name ?? row.account_id,
          handle: row.account_handle,
        }
      : null,
    tokenExpiresAt: row.token_expires_at,
    updatedAt: row.updated_at,
  };
}

type OAuthRow = {
  provider: string;
  verifier: string;
  redirect_uri: string;
  created_at: number;
};

function isOAuthRow(value: unknown): value is OAuthRow {
  if (!isRecord(value)) return false;
  return (
    typeof value.provider === "string" &&
    typeof value.verifier === "string" &&
    typeof value.redirect_uri === "string" &&
    typeof value.created_at === "number"
  );
}

function isConnectionRow(value: unknown): value is ConnectionRow {
  if (!isRecord(value)) return false;
  return (
    typeof value.platform === "string" &&
    typeof value.credentials === "string" &&
    typeof value.updated_at === "string"
  );
}

function tighten(dbPath: string): void {
  chmodSync(dbPath, 0o600);
  for (const suffix of ["-wal", "-shm"]) {
    const extra = `${dbPath}${suffix}`;
    if (existsSync(extra)) chmodSync(extra, 0o600);
  }
}

async function withFileLock<T>(
  directory: string,
  name: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lockPath = path.join(directory, `${name}.lock`);
  const started = Date.now();
  while (true) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(String(process.pid));
        return await fn();
      } finally {
        await handle.close();
        await unlink(lockPath).catch(() => undefined);
      }
    } catch (error) {
      if (!isNodeError(error) || error.code !== "EEXIST") throw error;
      await clearStaleLock(lockPath);
      if (Date.now() - started > 15_000) {
        throw new Error(`Timed out waiting for ${name}.`);
      }
      await delay(40);
    }
  }
}

async function clearStaleLock(lockPath: string): Promise<void> {
  try {
    const handle = await open(lockPath, "r");
    const text = await handle.readFile("utf8");
    await handle.close();
    const pid = Number(text);
    if (!Number.isInteger(pid) || pid <= 0 || !processAlive(pid)) {
      await unlink(lockPath).catch(() => undefined);
    }
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return;
    await unlink(lockPath).catch(() => undefined);
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

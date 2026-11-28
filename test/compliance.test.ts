import { createClient, type Client } from "@libsql/client";
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createComplianceApp } from "../src/compliance/routes.js";
import { openComplianceStore, openHostedStore } from "../src/store-turso.js";

const clients: Client[] = [];

afterEach(() => {
  delete process.env.META_APP_SECRET;
  delete process.env.APP_ORIGIN;
  for (const client of clients.splice(0)) {
    client.close();
  }
});

function memoryDb(): Client {
  const client = createClient({ url: ":memory:" });
  clients.push(client);
  return client;
}

function makeSignedRequest(payload: Record<string, unknown>, secret: string): string {
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const encodedSignature = createHmac("sha256", secret)
    .update(encodedPayload)
    .digest("base64url");
  return `${encodedSignature}.${encodedPayload}`;
}

function formPost(path: string, body: string): Request {
  return new Request(`https://analytics.example.com${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
}

describe("Meta compliance routes", () => {
  it("returns 503 when META_APP_SECRET is missing or whitespace, and does not open the DB", async () => {
    const openStore = vi.fn();
    const app = createComplianceApp(openStore);

    process.env.META_APP_SECRET = "   ";
    const response = await app.fetch(
      formPost("/webhooks/meta/deauthorize", "signed_request=abc.def"),
    );
    expect(response.status).toBe(503);
    expect(openStore).not.toHaveBeenCalled();
  });

  it("rejects non-POST methods on webhook endpoints with 405", async () => {
    const app = createComplianceApp(vi.fn());
    const deauthGet = await app.request(
      "https://analytics.example.com/webhooks/meta/deauthorize",
    );
    expect(deauthGet.status).toBe(405);
    expect(deauthGet.headers.get("allow")).toBe("POST");

    const delGet = await app.request(
      "https://analytics.example.com/webhooks/meta/data-deletion",
    );
    expect(delGet.status).toBe(405);
    expect(delGet.headers.get("allow")).toBe("POST");
  });

  it("rejects invalid signed_request before touching the database", async () => {
    process.env.META_APP_SECRET = "real-secret";
    const openStore = vi.fn();
    const app = createComplianceApp(openStore);

    const forged = makeSignedRequest(
      { algorithm: "HMAC-SHA256", user_id: "1001", issued_at: 1_700_000_000 },
      "wrong-secret",
    );
    const response = await app.fetch(
      formPost(
        "/webhooks/meta/data-deletion",
        `signed_request=${encodeURIComponent(forged)}`,
      ),
    );
    expect(response.status).toBe(400);
    expect(openStore).not.toHaveBeenCalled();
  });

  it("deauthorizes matching Facebook rows and pending choices without removing newer reconnects", async () => {
    process.env.META_APP_SECRET = "meta-secret";
    const db = memoryDb();
    const userStore = await openHostedStore("clerk-user-1", db);
    userStore.save("facebook", {
      pageAccessToken: "page-tok-1",
      pageId: "11",
      metaUserId: "1001",
    });
    await userStore.drain();
    await userStore.saveChoice({
      platform: "facebook",
      nonce: "n1",
      expiresAt: Date.now() + 60_000,
      metaUserId: "1001",
      options: [{ id: "11", name: "Page", accessToken: "p1" }],
    });
    userStore.close();

    const app = createComplianceApp(() => openComplianceStore(db));
    const signed = makeSignedRequest(
      {
        algorithm: "HMAC-SHA256",
        user_id: "1001",
        issued_at: Math.floor(Date.now() / 1000),
      },
      "meta-secret",
    );
    const response = await app.fetch(
      formPost(
        "/webhooks/meta/deauthorize",
        `signed_request=${encodeURIComponent(signed)}`,
      ),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });

    const reopened = await openHostedStore("clerk-user-1", db);
    expect(reopened.get("facebook")).toBeNull();
    expect(await reopened.listChoices()).toEqual([]);
    reopened.close();
  });

  it("records data deletion idempotently and renders a zero-PII status page with security headers", async () => {
    process.env.META_APP_SECRET = "meta-secret";
    process.env.APP_ORIGIN = "https://analytics.example.com";
    const db = memoryDb();

    const userStore = await openHostedStore("clerk-user-2", db);
    userStore.save(
      "facebook",
      { pageAccessToken: "page-tok-2", pageId: "22", metaUserId: "2002" },
      { account: { id: "22", name: "Private Brand Page", handle: "private" } },
    );
    await userStore.drain();
    userStore.close();

    const app = createComplianceApp(() => openComplianceStore(db));
    const signed = makeSignedRequest(
      {
        algorithm: "HMAC-SHA256",
        user_id: "2002",
        issued_at: Math.floor(Date.now() / 1000),
      },
      "meta-secret",
    );
    const first = await app.fetch(
      formPost(
        "/webhooks/meta/data-deletion",
        `signed_request=${encodeURIComponent(signed)}`,
      ),
    );
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.confirmation_code).toMatch(/^[0-9a-f]{32}$/);
    expect(firstBody.url).toBe(
      `https://analytics.example.com/meta/deletion/${firstBody.confirmation_code}`,
    );

    const replay = await app.fetch(
      formPost(
        "/webhooks/meta/data-deletion",
        `signed_request=${encodeURIComponent(signed)}`,
      ),
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(firstBody);

    const status = await app.request(firstBody.url);
    expect(status.status).toBe(200);
    expect(status.headers.get("cache-control")).toBe("no-store");
    expect(status.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(status.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await status.text();
    expect(html).toContain(firstBody.confirmation_code);
    expect(html).toContain("Completed");
    expect(html).toContain("Business Integration System User");
    expect(html).not.toContain("2002");
    expect(html).not.toContain("clerk-user-2");
    expect(html).not.toContain("Private Brand Page");

    const unknown = await app.request(
      "https://analytics.example.com/meta/deletion/00000000000000000000000000000000",
    );
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("cache-control")).toBe("no-store");
    expect(unknown.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    const invalidFormat = await app.request(
      "https://analytics.example.com/meta/deletion/not-a-hex-code",
    );
    expect(invalidFormat.status).toBe(404);
  });
});

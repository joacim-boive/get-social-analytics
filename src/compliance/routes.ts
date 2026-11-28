import { Hono, type Context } from "hono";
import {
  deletionConfirmationCode,
  verifyMetaSignedRequest,
  type MetaSignedRequest,
} from "../platforms/meta.js";
import { productionOrigin } from "../settings/origin.js";
import {
  openComplianceStore,
  type MetaComplianceStore,
} from "../store-turso.js";
import { escapeHtml } from "../util.js";

const REPLAY_LEEWAY_MS = 5 * 60 * 1000;
const CODE_PATTERN = /^[0-9a-f]{32}$/;

const STATUS_HEADERS = {
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
} as const;

export type ComplianceStoreFactory = () => Promise<MetaComplianceStore>;

export function createComplianceApp(
  openStore: ComplianceStoreFactory = () => openComplianceStore(),
): Hono {
  const app = new Hono();

  app.post("/webhooks/meta/deauthorize", async (c) => {
    const verified = await readVerifiedWebhook(c);
    if (verified instanceof Response) return verified;
    const cutoffIso = replayCutoffIso(verified.payload.issuedAt);
    const store = await openStore();
    try {
      const removed = await store.deauthorizeByMetaUserId(
        verified.payload.userId,
        cutoffIso,
      );
      console.info(
        `Meta deauthorize processed: removed ${removed.connectionsDeleted} connections, ${removed.choicesDeleted} pending choices`,
      );
      return c.json({ ok: true });
    } finally {
      store.close();
    }
  });

  app.all("/webhooks/meta/deauthorize", (c) =>
    c.json({ error: "Method not allowed." }, 405, { Allow: "POST" }),
  );

  app.post("/webhooks/meta/data-deletion", async (c) => {
    const verified = await readVerifiedWebhook(c);
    if (verified instanceof Response) return verified;
    const cutoffIso = replayCutoffIso(verified.payload.issuedAt);
    const code = deletionConfirmationCode(
      verified.payload.encodedPayload,
      verified.secret,
    );
    const completedAt = new Date().toISOString();
    const store = await openStore();
    try {
      const removed = await store.recordDataDeletion({
        metaUserId: verified.payload.userId,
        cutoffIso,
        code,
        completedAt,
      });
      console.info(
        `Meta data deletion processed: removed ${removed.connectionsDeleted} connections, ${removed.choicesDeleted} pending choices`,
      );
      return c.json({
        url: `${productionOrigin()}/meta/deletion/${code}`,
        confirmation_code: code,
      });
    } finally {
      store.close();
    }
  });

  app.all("/webhooks/meta/data-deletion", (c) =>
    c.json({ error: "Method not allowed." }, 405, { Allow: "POST" }),
  );

  app.get("/meta/deletion/:code", async (c) => {
    const code = c.req.param("code");
    if (!CODE_PATTERN.test(code)) {
      return c.html(renderNotFoundPage(), 404, STATUS_HEADERS);
    }
    const store = await openStore();
    try {
      const record = await store.getDeletionRequest(code);
      if (!record) {
        return c.html(renderNotFoundPage(), 404, STATUS_HEADERS);
      }
      return c.html(
        renderCompletedPage(record.code, record.completedAt),
        200,
        STATUS_HEADERS,
      );
    } finally {
      store.close();
    }
  });

  app.all("/meta/deletion/:code", (c) =>
    c.json({ error: "Method not allowed." }, 405, { Allow: "GET" }),
  );

  return app;
}

async function readVerifiedWebhook(
  c: Context,
): Promise<{ payload: MetaSignedRequest; secret: string } | Response> {
  const secret = process.env.META_APP_SECRET?.trim() ?? "";
  if (!secret) {
    return c.json(
      { error: "Meta compliance endpoint is not configured." },
      503,
    );
  }
  let rawSignedRequest: unknown;
  try {
    const body = await c.req.parseBody();
    rawSignedRequest = body.signed_request;
  } catch {
    return c.json({ error: "Invalid request body." }, 400);
  }
  if (typeof rawSignedRequest !== "string" || !rawSignedRequest.trim()) {
    return c.json({ error: "Missing signed_request." }, 400);
  }
  const verified = verifyMetaSignedRequest(rawSignedRequest.trim(), secret);
  if (!verified.ok) {
    return c.json({ error: "Invalid signed_request." }, 400);
  }
  return { payload: verified.value, secret };
}

function replayCutoffIso(issuedAt: number | null): string | null {
  if (issuedAt === null) return null;
  return new Date(issuedAt * 1000 + REPLAY_LEEWAY_MS).toISOString();
}

function renderCompletedPage(code: string, completedAt: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Meta data deletion status</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 640px; margin: 48px auto; padding: 0 20px; line-height: 1.5; color: #1c1712; background: #faf7f2; }
    code { font-family: ui-monospace, monospace; font-size: 0.95em; background: #eee6d8; padding: 2px 6px; border-radius: 4px; }
  </style>
</head>
<body>
  <h1>Data deletion completed</h1>
  <p><strong>Status:</strong> Completed</p>
  <p><strong>Confirmation code:</strong> <code>${escapeHtml(code)}</code></p>
  <p><strong>Recorded at:</strong> <code>${escapeHtml(completedAt)}</code></p>
  <p>Stored Facebook Page credentials and pending sign-in state tied to this Facebook user have been removed from this service.</p>
  <p>If you also connected an Instagram account through a Business Integration System User, disconnect Instagram from the settings page or remove this app in Meta Business Settings &rarr; Integrations &rarr; Connected apps.</p>
</body>
</html>`;
}

function renderNotFoundPage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Meta data deletion status</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 640px; margin: 48px auto; padding: 0 20px; line-height: 1.5; color: #1c1712; background: #faf7f2; }
  </style>
</head>
<body>
  <h1>Deletion request not found</h1>
  <p>No data deletion request matches this confirmation code.</p>
</body>
</html>`;
}

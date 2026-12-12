import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createHub } from "../src/server.js";
import { parseConfig } from "../src/config.js";
import { hashPassword, makeTotpSecret, encryptTotpSecret, SESSION_COOKIE } from "../src/auth.js";
import { verifyCredential } from "../src/routes.js";
import type { AddressInfo } from "node:net";

const databaseUrl = process.env.TEST_DATABASE_URL;
const pool = databaseUrl ? new Pool({ connectionString: databaseUrl }) : undefined;

const testConfig = databaseUrl
  ? parseConfig({
      NODE_ENV: "test",
      HUB_HOST: "localhost",
      PORT: "0",
      METRICS_PORT: "0",
      DATABASE_URL: databaseUrl,
      SESSION_SECRET: "test-session-secret-32-bytes-long!!",
      TOTP_ENC_KEY: "test-totp-encryption-key-32-bytes!!",
      INTERNAL_TOKEN: "test-internal-token",
      LIVEKIT_API_KEY: "test-livekit-key",
      LIVEKIT_API_SECRET: "test-livekit-secret",
    })
  : undefined;

async function baseUrl(hub: Awaited<ReturnType<typeof createHub>>): Promise<string> {
  const address = hub.server.server.address();
  if (!address || typeof address === "string") throw new Error("Hub did not bind a TCP port");
  return `http://127.0.0.1:${(address as AddressInfo).port}`;
}

async function seedOperators(pool: Pool): Promise<{
  adminTotp: string;
  operatorTotp: string;
  viewerTotp: string;
}> {
  const adminPw = await hashPassword("AdminPass1!");
  const operPw = await hashPassword("OperPass1!");
  const viewPw = await hashPassword("ViewPass1!");
  const adminTotp = makeTotpSecret();
  const operTotp = makeTotpSecret();
  const viewTotp = makeTotpSecret();
  await pool.query(
    `INSERT INTO operators (id, email, password_hash, totp_secret_enc, role)
     VALUES ($1,$2,$3,$4,'admin'),($5,$6,$7,$8,'operator'),($9,$10,$11,$12,'viewer')
     ON CONFLICT (email) DO UPDATE
     SET password_hash = EXCLUDED.password_hash, totp_secret_enc = EXCLUDED.totp_secret_enc`,
    [
      "11111111-1111-1111-1111-111111111111", "admin@example.com", adminPw,
      await encryptTotpSecret(adminTotp),
      "22222222-2222-2222-2222-222222222222", "operator@example.com", operPw,
      await encryptTotpSecret(operTotp),
      "33333333-3333-3333-3333-333333333333", "viewer@example.com", viewPw,
      await encryptTotpSecret(viewTotp),
    ],
  );
  return { adminTotp, operatorTotp: operTotp, viewerTotp: viewTotp };
}

async function login(
  fetch: typeof globalThis.fetch,
  base: string,
  email: string,
  password: string,
  totpSecret: string,
): Promise<{ cookies: string; csrfToken: string }> {
  const { generateSync } = await import("otplib");
  const currentCode = generateSync({ secret: totpSecret });
  const res = await fetch(`${base}/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, code: currentCode }),
  });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`login ${res.status}: ${text}`);
  expect(res.status).toBe(200);
  const body = JSON.parse(text) as { csrfToken: string };
  const headers = res.headers as { getSetCookie?: () => string[] };
  const setCookie: string[] =
    typeof headers.getSetCookie === "function" ? headers.getSetCookie.call(headers) : [];
  const parts: string[] = [];
  for (const c of setCookie) {
    const part = c.split(";")[0] ?? "";
    if (part.startsWith(`${SESSION_COOKIE}=`) || part.startsWith(`${SESSION_COOKIE}.sig=`)) {
      parts.push(part);
    }
  }
  return { cookies: parts.join("; "), csrfToken: body.csrfToken };
}

describe("auth integration", () => {
  describe.skipIf(!databaseUrl || !pool || !testConfig)("real Postgres endpoints", () => {
    let hub: Awaited<ReturnType<typeof createHub>>;
    let base: string;
    let cookies = "";
    let csrfToken = "";
    let agentId = "";
    let adminTotp = "";
    let viewerTotp = "";

    beforeAll(async () => {
      if (!pool || !testConfig) errorMissing();
      // auth helpers read TOTP_ENC_KEY from process.env; mirror config into env for tests.
      process.env.TOTP_ENC_KEY = testConfig.TOTP_ENC_KEY;
      process.env.SESSION_SECRET = testConfig.SESSION_SECRET;
      hub = createHub(testConfig);
      await hub.start({ host: "127.0.0.1", port: 0, metricsPort: 0 });
      base = await baseUrl(hub);
      // Clean test data from prior runs now that migrations have run; operators are upserted below.
      // Keep cleanup scoped to this test file. Agent deletion cascades to credentials.
      // A global credential delete can race with other integration test files.
      await pool.query("DELETE FROM agents WHERE name LIKE 'agent-%'");
      const seeds = await seedOperators(pool);
      adminTotp = seeds.adminTotp;
      viewerTotp = seeds.viewerTotp;
    });

    afterAll(async () => {
      await hub?.stop();
      await pool?.end();
    });

    it("login sets session cookie and returns csrf token", async () => {
      const result = await login(globalThis.fetch, base, "admin@example.com", "AdminPass1!", adminTotp);
      cookies = result.cookies;
      csrfToken = result.csrfToken;
      expect(csrfToken).toBeTruthy();
    });
    it("/me returns operator and csrf token", async () => {
      const res = await globalThis.fetch(`${base}/v1/me`, { headers: { Cookie: cookies } });
      expect(res.status).toBe(200);
      const body = await res.json() as { operator: { email: string; role: string } };
      expect(body.operator.email).toBe("admin@example.com");
      expect(body.operator.role).toBe("admin");
      const audit = await pool?.query(
        "SELECT actor_id FROM audit_log WHERE action = 'login' AND target = $1 ORDER BY ts DESC LIMIT 1",
        ["admin@example.com"],
      );
      expect(audit?.rows[0]?.actor_id).toBe("11111111-1111-1111-1111-111111111111");
    });

    it("POST /agents happy path (admin)", async () => {
      const res = await globalThis.fetch(`${base}/v1/agents`, {
        method: "POST",
        headers: {
          Cookie: cookies,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ name: "agent-a", kind: "opencode", lane: "A", host_label: "host-1" }),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { id: string; name: string };
      agentId = body.id;
      expect(body.name).toBe("agent-a");
    });

    it("GET /agents lists agents (viewer+)", async () => {
      const res = await globalThis.fetch(`${base}/v1/agents`, { headers: { Cookie: cookies } });
      expect(res.status).toBe(200);
      const body = await res.json() as { agents: unknown[] };
      expect(Array.isArray(body.agents)).toBe(true);
    });

    it("POST /agents without CSRF returns 403", async () => {
      const res = await globalThis.fetch(`${base}/v1/agents`, {
        method: "POST",
        headers: { Cookie: cookies, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "agent-b", kind: "opencode", lane: "B", host_label: "host-2" }),
      });
      expect(res.status).toBe(403);
    });

    it("PATCH /agents happy path (admin)", async () => {
      const res = await globalThis.fetch(`${base}/v1/agents/${agentId}`, {
        method: "PATCH",
        headers: {
          Cookie: cookies,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ disabled: true }),
      });
      expect(res.status).toBe(200);
    });

    it("PATCH /agents returns 409 for a duplicate name", async () => {
      const create = await globalThis.fetch(`${base}/v1/agents`, {
        method: "POST",
        headers: {
          Cookie: cookies,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ name: "agent-duplicate", kind: "opencode", lane: "B", host_label: "host-duplicate" }),
      });
      expect(create.status).toBe(200);
      const res = await globalThis.fetch(`${base}/v1/agents/${agentId}`, {
        method: "PATCH",
        headers: {
          Cookie: cookies,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ name: "agent-duplicate" }),
      });
      expect(res.status).toBe(409);
    });

    it("POST /agents/:id/credentials returns token once (admin)", async () => {
      const res = await globalThis.fetch(`${base}/v1/agents/${agentId}/credentials`, {
        method: "POST",
        headers: {
          Cookie: cookies,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ kind: "connector" }),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { token: string; id: string };
      expect(body.token).toMatch(/^ahc_[A-Za-z0-9_-]+$/);
      expect(body.id).toBeTruthy();
    });

    it("POST /agents/:id/credentials returns 404 for unknown agent", async () => {
      const res = await globalThis.fetch(`${base}/v1/agents/11111111-1111-4111-8111-111111111111/credentials`, {
        method: "POST",
        headers: {
          Cookie: cookies,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ kind: "connector" }),
      });
      expect(res.status).toBe(404);
    });

    it("DELETE /credentials/:id revokes (admin)", async () => {
      const create = await globalThis.fetch(`${base}/v1/agents/${agentId}/credentials`, {
        method: "POST",
        headers: {
          Cookie: cookies,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ kind: "mcp" }),
      });
      const created = await create.json() as { id: string };
      const res = await globalThis.fetch(`${base}/v1/credentials/${created.id}`, {
        method: "DELETE",
        headers: {
          Cookie: cookies,
          "X-CSRF-Token": csrfToken,
        },
      });
      expect(res.status).toBe(200);
    });

    it("credential token works before revocation and fails afterward (admin)", async () => {
      if (!pool) errorMissing();
      const create = await globalThis.fetch(`${base}/v1/agents/${agentId}/credentials`, {
        method: "POST",
        headers: {
          Cookie: cookies,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ kind: "connector" }),
      });
      expect(create.status).toBe(200);
      const created = await create.json() as { id: string; token: string };
      const before = await verifyCredential(pool, created.token);
      expect(before).toMatchObject({ agentId, kind: "connector" });
      const row = await pool.query("SELECT token_hash FROM credentials WHERE id = $1", [created.id]);
      expect(row.rows[0].token_hash).not.toBe(created.token);
      const revoked = await globalThis.fetch(`${base}/v1/credentials/${created.id}`, {
        method: "DELETE",
        headers: {
          Cookie: cookies,
          "X-CSRF-Token": csrfToken,
        },
      });
      expect(revoked.status).toBe(200);
      const after = await verifyCredential(pool, created.token);
      expect(after).toBeNull();
    });

    it("viewer cannot POST /agents (403)", async () => {
      const result = await login(globalThis.fetch, base, "viewer@example.com", "ViewPass1!", viewerTotp);
      const res = await globalThis.fetch(`${base}/v1/agents`, {
        method: "POST",
        headers: {
          Cookie: result.cookies,
          "Content-Type": "application/json",
          "X-CSRF-Token": result.csrfToken,
        },
        body: JSON.stringify({ name: "agent-c", kind: "opencode", lane: "C", host_label: "host-3" }),
      });
      expect(res.status).toBe(403);
    });

    it("unauthenticated /me returns 401", async () => {
      const res = await globalThis.fetch(`${base}/v1/me`);
      expect(res.status).toBe(401);
    });

    it("wrong password triggers lockout after 5 failures", async () => {
      for (let i = 0; i < 5; i += 1) {
        await globalThis.fetch(`${base}/v1/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "admin@example.com", password: "wrong", code: "000000" }),
        });
      }
      const res = await globalThis.fetch(`${base}/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "admin@example.com", password: "wrong", code: "000000" }),
      });
      expect(res.status).toBe(429);
    });
  });
});

function errorMissing(): never {
  throw new Error("TEST_DATABASE_URL is required for integration tests");
}

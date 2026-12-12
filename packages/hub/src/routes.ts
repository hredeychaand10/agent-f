import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { Pool, type QueryResult } from "pg";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  verifyPassword,
  verifyTotp,
  decryptTotpSecret,
  makeSessionId,
  makeCsrfToken,
  SESSION_COOKIE,
  SESSION_IDLE_MS,
  SessionStore,
  LockoutStore,
} from "./auth.js";
import { auditLog } from "./audit.js";
import { registerWebSocketRoutes } from "./websockets.js";
import type { DashboardBroadcaster } from "./dashboard.js";
import type { EventPipeline } from "./event-pipeline.js";
import type { PresenceTracker } from "./presence.js";
import type { CommandTracker } from "./commands.js";
import type WebSocket from "ws";
import type { Command, CommandResult } from "../../shared/src/schemas.js";

declare module "fastify" {
  interface FastifyRequest {
    operator?: { id: string; email: string; role: string; csrfToken: string };
    agentId?: string;
  }
}

type Role = "admin" | "operator" | "viewer";

export interface CommandSocketRegistry {
  connectorSockets: Map<string, WebSocket>;
  onCommandResult: (agentId: string, result: CommandResult) => void;
}

function problem(type: string, title: string, status: number, detail?: string) {
  const body: Record<string, unknown> = { type, title, status };
  if (detail !== undefined) body.detail = detail;
  return body;
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

function requireRole(allowed: Role[]) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void | unknown> => {
    const op = request.operator;
    if (!op) return reply.code(401).send(problem("unauthenticated", "Not signed in", 401));
    if (!allowed.includes(op.role as Role)) {
      return reply.code(403).send(problem("forbidden", "Insufficient role", 403));
    }
  };
}

function requireCsrf(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  return (async () => {
    const token = headerString(request.headers["x-csrf-token"]);
    const op = request.operator;
    if (!op || !token || token !== op.csrfToken) {
      reply.code(403).send(problem("csrf", "Invalid or missing CSRF token", 403));
      return;
    }
  })();
}

export function registerRoutes(
  server: FastifyInstance,
  pool: Pool,
  sessionStore: SessionStore,
  lockoutStore: LockoutStore,
  eventPipeline: EventPipeline,
  dashboard: DashboardBroadcaster,
  presence: PresenceTracker,
  commandTracker: CommandTracker,
  sockets: CommandSocketRegistry,
): void {
  // ------------------------------------------------------------------ auth
  server.post<{ Body: { email?: unknown; password?: unknown; code?: unknown } }>(
    "/auth/login",
    async (request, reply) => {
      const { email, password, code } = request.body;
      if (typeof email !== "string" || typeof password !== "string" || typeof code !== "string") {
        reply.code(400).send(problem("invalid_request", "email, password and code are required", 400));
        return;
      }

      const clientIp = request.ip;
      if (lockoutStore.isLocked(email) || lockoutStore.isLocked(clientIp)) {
        reply.code(429).send(problem("locked", "Too many failed logins. Try again later.", 429));
        return;
      }

      const result = await pool.query(
        "SELECT id, email, password_hash, totp_secret_enc, role, disabled_at FROM operators WHERE email = $1",
        [email],
      );
      const operator = result.rows[0];
      if (!operator) {
        lockoutStore.recordFailure(email);
        lockoutStore.recordFailure(clientIp);
        await auditLog(pool, "system", "login_failed", email, { reason: "unknown_operator" });
        reply.code(401).send(problem("invalid_credentials", "Invalid email, password or code", 401));
        return;
      }
      if (operator.disabled_at) {
        await auditLog(pool, "operator", "login_failed", email, {
          reason: "disabled",
          operator_id: operator.id,
        }, operator.id);
        reply.code(403).send(problem("disabled", "Operator is disabled", 403));
        return;
      }

      let passwordOk = false;
      try {
        passwordOk = await verifyPassword(operator.password_hash, password);
      } catch {
        passwordOk = false;
      }
      if (!passwordOk) {
        lockoutStore.recordFailure(email);
        lockoutStore.recordFailure(clientIp);
        await auditLog(pool, "operator", "login_failed", email, {
          reason: "wrong_password",
          operator_id: operator.id,
        }, operator.id);
        reply.code(401).send(problem("invalid_credentials", "Invalid email, password or code", 401));
        return;
      }

      let totpOk = false;
      try {
        const secret = await decryptTotpSecret(operator.totp_secret_enc);
        totpOk = verifyTotp(code, secret);
      } catch {
        totpOk = false;
      }
      if (!totpOk) {
        lockoutStore.recordFailure(email);
        lockoutStore.recordFailure(clientIp);
        await auditLog(pool, "operator", "login_failed", email, {
          reason: "wrong_totp",
          operator_id: operator.id,
        }, operator.id);
        reply.code(401).send(problem("invalid_credentials", "Invalid email, password or code", 401));
        return;
      }

      lockoutStore.clear(email);
      lockoutStore.clear(clientIp);
      await auditLog(pool, "operator", "login", operator.email, {}, operator.id);

      const sessionId = makeSessionId();
      const csrfToken = makeCsrfToken();
      const sessionHash = sessionStore.create(sessionId, operator.id, csrfToken);

      reply.setCookie(SESSION_COOKIE, sessionHash, {
        path: "/",
        httpOnly: true,
        secure: true,
        sameSite: "strict",
        signed: true,
        maxAge: Math.floor(SESSION_IDLE_MS / 1000),
      });

      reply.send({
        operator: { id: operator.id, email: operator.email, role: operator.role },
        csrfToken,
      });
    },
  );

  server.post("/auth/logout", async (request, reply) => {
    const cookieValue = (request as unknown as { cookies?: Record<string, string> }).cookies?.[SESSION_COOKIE];
    if (cookieValue) {
      const signed = (request as unknown as { unsignCookie: (value: string) => { valid: boolean; value?: string } | false }).unsignCookie(cookieValue);
      if (signed && signed.valid && typeof signed.value === "string") {
        sessionStore.delete(signed.value);
      }
    }
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    reply.send({ ok: true });
  });

  server.get("/me", async (request, reply) => {
    const op = request.operator;
    if (!op) {
      reply.code(401).send(problem("unauthenticated", "Not signed in", 401));
      return;
    }
    reply.send({ operator: { id: op.id, email: op.email, role: op.role }, csrfToken: op.csrfToken });
  });

  // ------------------------------------------------------- session middleware
  server.addHook("preHandler", async (request, reply) => {
    const cookieValue = (request as unknown as { cookies?: Record<string, string> }).cookies?.[SESSION_COOKIE];
    if (!cookieValue) return;
    const signed = (request as unknown as { unsignCookie: (value: string) => { valid: boolean; value?: string } | false }).unsignCookie(cookieValue);
    if (!signed || !signed.valid || typeof signed.value !== "string") return;
    const record = sessionStore.get(signed.value);
    if (!record || sessionStore.isExpired(record)) {
      sessionStore.delete(signed.value);
      return;
    }
    const result = await pool.query(
      "SELECT id, email, role FROM operators WHERE id = $1 AND disabled_at IS NULL",
      [record.operatorId],
    );
    const operator = result.rows[0];
    if (!operator) {
      sessionStore.delete(signed.value);
      return;
    }
    sessionStore.touch(signed.value);
    // Renew the idle cookie on each valid request so active operators stay
    // signed in (absolute 12 h limit still enforced server-side).
    reply.setCookie(SESSION_COOKIE, signed.value, {
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      signed: true,
      maxAge: Math.floor(SESSION_IDLE_MS / 1000),
    });
    request.operator = {
      id: operator.id,
      email: operator.email,
      role: operator.role,
      csrfToken: record.csrfToken,
    };
  });

  // -------------------------------------------------------- agents (viewer+)
  server.get(
    "/agents",
    { preHandler: [requireRole(["admin", "operator", "viewer"])] },
    async (_request, reply) => {
      const result = await pool.query(
        `SELECT agent.id, agent.name, agent.kind, agent.lane, agent.host_label,
                agent.state, agent.last_seen_at, agent.disabled_at,
                task.id AS current_task_id, task.prompt AS current_task_title,
                task.state AS current_task_state, task.cost_usd::float8 AS current_task_cost_usd
         FROM agents AS agent
         LEFT JOIN LATERAL (
           SELECT id, prompt, state, cost_usd
           FROM tasks
           WHERE agent_id = agent.id AND state IN ('queued', 'running')
           ORDER BY created_at DESC
           LIMIT 1
         ) AS task ON true
         ORDER BY agent.name`,
      );
      reply.send({ agents: result.rows });
    },
  );

  server.post<{ Body: { name?: unknown; kind?: unknown; lane?: unknown; host_label?: unknown; workspace_path?: unknown } }>(
    "/agents",
    { preHandler: [requireRole(["admin"]), requireCsrf] },
    async (request, reply) => {
      const { name, kind, lane, host_label, workspace_path } = request.body;
      const schema = z.object({
        name: z.string().min(1),
        kind: z.enum(["claude_code", "opencode", "mcp_generic"]),
        lane: z.enum(["A", "B", "C"]),
        host_label: z.string().min(1),
        workspace_path: z.string().optional(),
      });
      let parsed: z.infer<typeof schema>;
      try {
        parsed = schema.parse({ name, kind, lane, host_label, workspace_path });
      } catch {
        reply.code(400).send(problem("invalid_request", "Invalid agent fields", 400));
        return;
      }
      try {
        const result = await pool.query(
          `INSERT INTO agents (name, kind, lane, host_label, workspace_path)
           VALUES ($1,$2,$3,$4,$5) RETURNING id, name, kind, state`,
          [parsed.name, parsed.kind, parsed.lane, parsed.host_label, parsed.workspace_path ?? null],
        );
        await auditLog(pool, "operator", "agent_create", result.rows[0].id, {
          name: parsed.name,
          kind: parsed.kind,
        }, request.operator!.id);
        reply.send(result.rows[0]);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("unique")) {
          reply.code(409).send(problem("agent_exists", "Agent name already exists", 409));
          return;
        }
        throw err;
      }
    },
  );

  server.patch<{ Params: { id: string }; Body: { name?: unknown; disabled?: unknown } }>(
    "/agents/:id",
    { preHandler: [requireRole(["admin"]), requireCsrf] },
    async (request, reply) => {
      const { id } = request.params;
      const { name, disabled } = request.body;
      const patchSchema = z.object({
        name: z.string().min(1).optional(),
        disabled: z.boolean().optional(),
      });
      let parsed: z.infer<typeof patchSchema>;
      try {
        parsed = patchSchema.parse({ name, disabled });
      } catch {
        reply.code(400).send(problem("invalid_request", "name must be non-empty and disabled must be boolean", 400));
        return;
      }
      const sets: string[] = [];
      const values: unknown[] = [];
      if (parsed.name !== undefined) {
        sets.push(`name = $${values.push(parsed.name)}`);
      }
      if (parsed.disabled !== undefined) {
        sets.push(`disabled_at = $${values.push(parsed.disabled ? new Date() : null)}`);
      }
      if (sets.length === 0) {
        reply.code(400).send(problem("invalid_request", "Nothing to update", 400));
        return;
      }
      values.push(id);
      let result: QueryResult<{ id: string; name: string; disabled_at: string | null }>;
      try {
        result = await pool.query(
          `UPDATE agents SET ${sets.join(", ")} WHERE id = $${values.length} RETURNING id, name, disabled_at`,
          values,
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("unique") || message.includes("duplicate key")) {
          reply.code(409).send(problem("agent_exists", "Agent name already exists", 409));
          return;
        }
        throw err;
      }
      if (result.rowCount === 0) {
        reply.code(404).send(problem("not_found", "Agent not found", 404));
        return;
      }
      await auditLog(pool, "operator", "agent_update", id, {
        name,
        disabled,
      }, request.operator!.id);
      reply.send(result.rows[0]);
    },
  );

  server.delete<{ Params: { id: string } }>(
    "/agents/:id",
    { preHandler: [requireRole(["admin"]), requireCsrf] },
    async (request, reply) => {
      const { id } = request.params;
      const result = await pool.query("DELETE FROM agents WHERE id = $1 RETURNING id", [id]);
      if (result.rowCount === 0) {
        reply.code(404).send(problem("not_found", "Agent not found", 404));
        return;
      }
      await auditLog(pool, "operator", "agent_delete", id, {}, request.operator!.id);
      reply.send({ ok: true });
    },
  );

  // ---------------------------------------------------- credentials (admin)
  server.get<{ Params: { agentId: string } }>(
    "/agents/:agentId/credentials",
    { preHandler: [requireRole(["admin"])] },
    async (request, reply) => {
      const result = await pool.query(
        `SELECT id, kind, created_at, expires_at, revoked_at, last_used_at
         FROM credentials WHERE agent_id = $1 ORDER BY created_at DESC`,
        [request.params.agentId],
      );
      reply.send({ credentials: result.rows });
    },
  );

  server.post<{ Params: { agentId: string }; Body: { kind?: unknown } }>(
    "/agents/:agentId/credentials",
    { preHandler: [requireRole(["admin"]), requireCsrf] },
    async (request, reply) => {
      const { agentId } = request.params;
      const { kind } = request.body;
      const schema = z.object({ kind: z.enum(["connector", "mcp"]) });
      let parsed: z.infer<typeof schema>;
      try {
        parsed = schema.parse({ kind });
      } catch {
        reply.code(400).send(problem("invalid_request", "kind must be 'connector' or 'mcp'", 400));
        return;
      }
      const prefix = parsed.kind === "connector" ? "ahc_" : "ahm_";
      const token = prefix + randomBytes(32).toString("base64url");
      const tokenHash = createHash("sha256").update(token).digest("hex");
      const agent = await pool.query("SELECT id FROM agents WHERE id = $1", [agentId]);
      if (agent.rowCount === 0) {
        reply.code(404).send(problem("not_found", "Agent not found", 404));
        return;
      }
      const expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
      const result = await pool.query(
        `INSERT INTO credentials (id, agent_id, kind, token_hash, expires_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4)
         RETURNING id`,
        [agentId, parsed.kind, tokenHash, expiresAt],
      );
      await auditLog(pool, "operator", "credential_create", result.rows[0].id, {
        agent_id: agentId,
        kind: parsed.kind,
      }, request.operator!.id);
      reply.send({ id: result.rows[0].id, token }); // token shown once
    },
  );

  server.delete<{ Params: { id: string } }>(
    "/credentials/:id",
    { preHandler: [requireRole(["admin"]), requireCsrf] },
    async (request, reply) => {
      const { id } = request.params;
      const result = await pool.query(
        "UPDATE credentials SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING id",
        [id],
      );
      if (result.rowCount === 0) {
        reply.code(404).send(problem("not_found", "Credential not found or already revoked", 404));
        return;
      }
      await auditLog(pool, "operator", "credential_revoke", id, {}, request.operator!.id);
      reply.send({ ok: true });
    },
  );

  server.get(
    "/policies",
    { preHandler: [requireRole(["admin"])] },
    async (_request, reply) => {
      const result = await pool.query(
        `SELECT id, agent_id, tool_pattern, decision, priority, created_at
         FROM policies ORDER BY priority, tool_pattern, agent_id NULLS FIRST`,
      );
      reply.send({ policies: result.rows });
    },
  );

  server.put<{ Body: { policies?: unknown } }>(
    "/policies",
    { preHandler: [requireRole(["admin"]), requireCsrf] },
    async (request, reply) => {
      const schema = z.object({
        policies: z.array(z.object({
          agent_id: z.string().uuid().nullable().optional(),
          tool_pattern: z.string().min(1).max(255),
          decision: z.enum(["allow", "ask", "deny"]),
          priority: z.number().int().min(0).max(10_000),
        })).max(1_000),
      });
      const parsed = schema.safeParse(request.body);
      if (!parsed.success) {
        reply.code(400).send(problem("invalid_request", "Invalid policy list", 400));
        return;
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("DELETE FROM policies");
        for (const policy of parsed.data.policies) {
          await client.query(
            `INSERT INTO policies (agent_id, tool_pattern, decision, priority)
             VALUES ($1, $2, $3, $4)`,
            [policy.agent_id ?? null, policy.tool_pattern, policy.decision, policy.priority],
          );
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      await auditLog(pool, "operator", "policies_replace", undefined, {
        count: parsed.data.policies.length,
      }, request.operator!.id);
      reply.send({ ok: true });
    },
  );

  server.get<{
    Querystring: { actor?: string; action?: string; from?: string; to?: string; limit?: string; offset?: string };
  }>(
    "/audit",
    { preHandler: [requireRole(["admin"])] },
    async (request, reply) => {
      const querySchema = z.object({
        actor: z.enum(["operator", "agent", "system"]).optional(),
        action: z.string().max(128).optional(),
        from: z.string().datetime().optional(),
        to: z.string().datetime().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
        offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
      });
      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success) {
        reply.code(400).send(problem("invalid_request", "Invalid audit filters", 400));
        return;
      }
      const filters: string[] = [];
      const values: unknown[] = [];
      if (parsed.data.actor) filters.push(`actor_kind = $${values.push(parsed.data.actor)}`);
      if (parsed.data.action) filters.push(`action = $${values.push(parsed.data.action)}`);
      if (parsed.data.from) filters.push(`ts >= $${values.push(parsed.data.from)}`);
      if (parsed.data.to) filters.push(`ts <= $${values.push(parsed.data.to)}`);
      const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";
      const count = await pool.query<{ total: string }>(
        `SELECT count(*)::text AS total FROM audit_log ${where}`,
        values,
      );
      const rows = await pool.query(
        `SELECT id, ts, actor_kind, actor_id, action, target, detail
         FROM audit_log ${where} ORDER BY ts DESC, id DESC
         LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, parsed.data.limit, parsed.data.offset],
      );
      reply.send({
        entries: rows.rows,
        total: Number(count.rows[0]?.total ?? 0),
        limit: parsed.data.limit,
        offset: parsed.data.offset,
      });
    },
  );

  // ---------------------------------------------------------------- commands
  async function requireAgent(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<{ id: string; state: string } | null> {
    const { id } = request.params as { id: string };
    const result = await pool.query<{ id: string; state: string }>("SELECT id, state FROM agents WHERE id = $1", [
      id,
    ]);
    const agent = result.rows[0];
    if (!agent) {
      reply.code(404).send(problem("not_found", "Agent not found", 404));
      return null;
    }
    if (agent.state === "offline") {
      reply.code(409).send(problem("agent_offline", "Agent is offline", 409));
      return null;
    }
    return agent;
  }

  async function hasRunningTask(agentId: string): Promise<boolean> {
    const result = await pool.query<{ id: string }>(
      "SELECT id FROM tasks WHERE agent_id = $1 AND state = 'running' LIMIT 1",
      [agentId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  function commandFor(agentId: string, operatorId: string, type: Command["type"], payload: Record<string, unknown>): Command {
    return {
      schemaVersion: 1,
      commandId: randomUUID(),
      agentId,
      type,
      issuedAt: new Date().toISOString(),
      issuedBy: operatorId,
      payload,
    };
  }

  server.post<{ Params: { id: string }; Body: { prompt?: unknown } }>(
    "/agents/:id/tasks",
    { preHandler: [requireRole(["operator", "admin"]), requireCsrf] },
    async (request, reply) => {
      const agent = await requireAgent(request, reply);
      if (!agent) return;
      const { id: agentId } = agent;
      const { prompt } = request.body;
      if (typeof prompt !== "string" || prompt.length === 0) {
        reply.code(400).send(problem("invalid_request", "prompt is required", 400));
        return;
      }
      if (await hasRunningTask(agentId)) {
        reply.code(409).send(problem("agent_busy", "Agent already has a running task", 409));
        return;
      }
      const operatorId = request.operator!.id;
      const taskResult = await pool.query<{ id: string }>(
        `INSERT INTO tasks (agent_id, prompt, created_by)
         VALUES ($1, $2, $3) RETURNING id`,
        [agentId, prompt, operatorId],
      );
      const taskId = taskResult.rows[0]!.id;
      const command = commandFor(agentId, operatorId, "start_task", { taskId, prompt });
      try {
        await commandTracker.send(agentId, command, taskId);
        await auditLog(pool, "operator", "command", taskId, {
          command_id: command.commandId,
          type: command.type,
          agent_id: agentId,
          operator_id: operatorId,
        });
        reply.code(202).send({ id: taskId, state: "queued" });
      } catch (error) {
        await pool.query("UPDATE tasks SET state = 'failed', finished_at = now(), summary = $2 WHERE id = $1", [
          taskId,
          error instanceof Error ? error.message : String(error),
        ]);
        await auditLog(pool, "operator", "command", taskId, {
          command_id: command.commandId,
          type: command.type,
          agent_id: agentId,
          operator_id: operatorId,
          error: error instanceof Error ? error.message : String(error),
        });
        reply.code(504).send(problem("command_timeout", "Command result not received in time", 504));
      }
    },
  );

  server.post<{ Params: { id: string }; Body: { text?: unknown; via?: unknown } }>(
    "/agents/:id/messages",
    { preHandler: [requireRole(["operator", "admin"]), requireCsrf] },
    async (request, reply) => {
      const agent = await requireAgent(request, reply);
      if (!agent) return;
      const { id: agentId } = agent;
      if (!(await hasRunningTask(agentId))) {
        reply.code(409).send(problem("agent_busy", "Agent has no running task to message", 409));
        return;
      }
      const { text, via } = request.body;
      if (typeof text !== "string" || text.length === 0) {
        reply.code(400).send(problem("invalid_request", "text is required", 400));
        return;
      }
      if (typeof via !== "string" || !["text", "voice"].includes(via)) {
        reply.code(400).send(problem("invalid_request", "via must be 'text' or 'voice'", 400));
        return;
      }
      const operatorId = request.operator!.id;
      await pool.query(
        `INSERT INTO messages (agent_id, direction, via, body, operator_id)
         VALUES ($1, 'operator_to_agent', $2, $3, $4)`,
        [agentId, via, text, operatorId],
      );
      const command = commandFor(agentId, operatorId, "send_message", { text, via });
      try {
        await commandTracker.send(agentId, command);
        await auditLog(pool, "operator", "command", agentId, {
          command_id: command.commandId,
          type: command.type,
          agent_id: agentId,
          operator_id: operatorId,
        });
        reply.code(202).send({ ok: true });
      } catch (error) {
        await auditLog(pool, "operator", "command", agentId, {
          command_id: command.commandId,
          type: command.type,
          agent_id: agentId,
          operator_id: operatorId,
          error: error instanceof Error ? error.message : String(error),
        });
        reply.code(504).send(problem("command_timeout", "Command result not received in time", 504));
      }
    },
  );

  server.post<{ Params: { id: string } }>(
    "/agents/:id/interrupt",
    { preHandler: [requireRole(["operator", "admin"]), requireCsrf] },
    async (request, reply) => {
      const agent = await requireAgent(request, reply);
      if (!agent) return;
      const { id: agentId } = agent;
      const taskResult = await pool.query<{ id: string; state: string }>(
        "SELECT id, state FROM tasks WHERE agent_id = $1 AND state IN ('queued','running') ORDER BY created_at DESC LIMIT 1",
        [agentId],
      );
      const task = taskResult.rows[0];
      if (!task) {
        reply.code(409).send(problem("no_task", "Agent has no task to interrupt", 409));
        return;
      }
      const operatorId = request.operator!.id;
      const command = commandFor(agentId, operatorId, "interrupt", { taskId: task.id });
      try {
        await commandTracker.send(agentId, command, task.id);
        if (task.state === "queued") {
          await pool.query(
            "UPDATE tasks SET state = 'cancelled', finished_at = now() WHERE id = $1 AND state = 'queued'",
            [task.id],
          );
        }
        await auditLog(pool, "operator", "command", task.id, {
          command_id: command.commandId,
          type: command.type,
          agent_id: agentId,
          operator_id: operatorId,
        });
        reply.code(202).send({ id: task.id, state: task.state === "queued" ? "cancelled" : "interrupting" });
      } catch (error) {
        await auditLog(pool, "operator", "command", task.id, {
          command_id: command.commandId,
          type: command.type,
          agent_id: agentId,
          operator_id: operatorId,
          error: error instanceof Error ? error.message : String(error),
        });
        reply.code(504).send(problem("command_timeout", "Command result not received in time", 504));
      }
    },
  );

  registerWebSocketRoutes(
    server,
    pool,
    eventPipeline,
    dashboard,
    presence,
    requireRole(["admin", "operator", "viewer"]),
    sockets.connectorSockets,
    sockets.onCommandResult,
  );
}

// ---------------------------------------------------------------------------
// Bearer credential verification (12.2 step 4): ahc_/ahm_ prefix, SHA-256 hash
// ---------------------------------------------------------------------------

export async function verifyCredential(
  pool: Pool,
  token: string,
): Promise<{ agentId: string; kind: string } | null> {
  const prefix = token.slice(0, 4);
  if (prefix !== "ahc_" && prefix !== "ahm_") return null;
  const kind = prefix === "ahc_" ? "connector" : "mcp";
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const result = await pool.query(
    `SELECT id, agent_id, kind, revoked_at, expires_at FROM credentials
     WHERE token_hash = $1 AND kind = $2`,
    [tokenHash, kind],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (row.revoked_at !== null) return null;
  if (new Date(row.expires_at) <= new Date()) return null;
  return { agentId: row.agent_id, kind: row.kind };
}

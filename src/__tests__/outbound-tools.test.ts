import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAllTools } from "../tools.js";
import { client, hasApiKey, hasGrantKey, GopigeonError, OUT25 } from "../client.js";

// =============================================================================
// 0.7.0 (OUT-30) — outbound email tools on a grant key.
//
// Same shape as queue-tools.test.ts: global.fetch is stubbed, env vars are
// stubbed with vi.stubEnv, and each tool's callback is driven directly through
// the SDK's _registeredTools map. Response bodies follow
// backend/src/outbound.lisp.
// =============================================================================

type MockedFetch = ReturnType<typeof vi.fn>;

const GK = "gk_" + "ab".repeat(32);
const BASE = "http://localhost:8090";

const OUTBOUND_TOOLS = [
  "send_message",
  "get_message",
  "list_messages",
  "get_thread",
  "upsert_contact",
  "list_templates",
  "get_template",
] as const;

// Arguments that pass each tool's own checks, so a call reaches the key check.
const MINIMAL_ARGS: Record<(typeof OUTBOUND_TOOLS)[number], Record<string, unknown>> = {
  send_message: { to: "pat@example.test", subject: "Hi", text: "Hello" },
  get_message: { message_id: "msg_1" },
  list_messages: {},
  get_thread: { contact_id: "con_1" },
  upsert_contact: { email: "pat@example.test" },
  list_templates: {},
  get_template: { template: "booking-confirmation" },
};

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function getToolHandler(server: McpServer, name: string): (args: any) => Promise<any> {
  const tools =
    (server as any)._registeredTools ?? (server as any).registeredTools ?? {};
  const t = tools[name];
  if (!t) throw new Error(`tool ${name} not registered`);
  return t.callback ?? t.handler ?? t;
}

function getToolDescription(server: McpServer, name: string): string {
  const tools =
    (server as any)._registeredTools ?? (server as any).registeredTools ?? {};
  return String(tools[name]?.description ?? "");
}

function message(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "msg_abc",
    status: "queued",
    reason: null,
    channel: "email",
    sender_id: "snd_1",
    contact_id: "con_1",
    from: '"Example Spa" <noreply@mail.example.test>',
    to: "pat@example.test",
    reply_to: null,
    template_id: null,
    actor: "grant:grt_1",
    approved_by: null,
    provider_message_id: null,
    metadata: null,
    created_at: "2026-12-27T10:00:00Z",
    updated_at: "2026-12-27T10:00:00Z",
    ...overrides,
  };
}

function contact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "con_1",
    name: "Pat",
    external_ref: null,
    is_internal: false,
    addresses: [
      { channel: "email", address: "pat@example.test", suppressed: false, suppressed_reason: null },
    ],
    created_at: "2026-12-27T09:00:00Z",
    ...overrides,
  };
}

describe("Gopigeon MCP outbound tools (OUT-30)", () => {
  let server: McpServer;
  let fetchMock: MockedFetch;

  beforeEach(() => {
    vi.stubEnv("GOPIGEON_API_BASE", BASE);
    vi.stubEnv("GOPIGEON_BASE_URL", "");
    vi.stubEnv("GOPIGEON_API_KEY", "");
    vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "");
    vi.stubEnv("GOPIGEON_GRANT_KEY", "");
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    server = new McpServer({ name: "gopigeon-test", version: "0.0.0" });
    registerAllTools(server);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  // -------------------------------------------------------------------------
  // The credential: GOPIGEON_GRANT_KEY and nothing else.
  // -------------------------------------------------------------------------
  describe("grant key", () => {
    it("hasGrantKey() reads GOPIGEON_GRANT_KEY only, independent of the other keys", () => {
      vi.stubEnv("GOPIGEON_API_KEY", "forms-key");
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "queue-key");
      expect(hasGrantKey()).toBe(false);

      vi.stubEnv("GOPIGEON_API_KEY", "");
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "");
      vi.stubEnv("GOPIGEON_GRANT_KEY", GK);
      expect(hasGrantKey()).toBe(true);
      expect(hasApiKey()).toBe(false);
    });

    it.each(OUTBOUND_TOOLS)(
      "%s without the key says how to get one and makes no request",
      async (name) => {
        const result = await getToolHandler(server, name)(MINIMAL_ARGS[name]);
        expect(result.isError).toBe(true);
        const text = result.content[0].text;
        expect(text).toContain("GOPIGEON_GRANT_KEY");
        expect(text).toContain("signed-in person");
        expect(text).toContain("Outbound, Grants");
        expect(text).toContain("shown once");
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it.each(OUTBOUND_TOOLS)(
      "%s never falls back to GOPIGEON_API_KEY",
      async (name) => {
        vi.stubEnv("GOPIGEON_API_KEY", "forms-key");
        vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "queue-key");
        const result = await getToolHandler(server, name)(MINIMAL_ARGS[name]);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("GOPIGEON_GRANT_KEY");
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it("a value that is not a grant key (no gk_ prefix) is refused before any request", async () => {
      vi.stubEnv("GOPIGEON_GRANT_KEY", "0123456789abcdef");
      const result = await getToolHandler(server, "list_templates")({});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("gk_");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("every outbound call carries the grant key, even when GOPIGEON_API_KEY is also set", async () => {
      vi.stubEnv("GOPIGEON_GRANT_KEY", GK);
      vi.stubEnv("GOPIGEON_API_KEY", "forms-key");
      fetchMock.mockImplementation(async () =>
        makeJsonResponse(200, { templates: [], messages: [], contacts: [], id: "x" }),
      );
      for (const name of OUTBOUND_TOOLS) {
        await getToolHandler(server, name)({ ...MINIMAL_ARGS[name], dry_run: undefined });
      }
      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(OUTBOUND_TOOLS.length);
      for (const call of fetchMock.mock.calls) {
        expect(call[1].headers["Authorization"]).toBe(`Bearer ${GK}`);
        expect(String(call[0])).toMatch(/\/api\/(messages|contacts|templates)(\/|\?|$)/);
      }
    });

    it("the grant key is never sent to a non-outbound route", async () => {
      vi.stubEnv("GOPIGEON_GRANT_KEY", GK);
      vi.stubEnv("GOPIGEON_API_KEY", "forms-key");
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "qk_test");
      fetchMock.mockImplementation(async (url: string) => {
        if (url.endsWith("/api/forms")) return makeJsonResponse(200, { forms: [] });
        if (url.includes("/pull")) {
          return makeJsonResponse(200, { messages: [], next_cursor: 0, has_more: false, next_url: "" });
        }
        return makeJsonResponse(201, {
          queue_id: "q_x",
          queue_api_key: "qk_y",
          consumers: ["me"],
          allowed_origins: "*",
          publish_url: "",
          pull_url: "",
        });
      });
      await getToolHandler(server, "list_endpoints")({});
      await getToolHandler(server, "create_queue")({ consumers: ["me"] });
      await getToolHandler(server, "pull_queue")({ queue_id: "q_x", consumer_id: "me" });
      await getToolHandler(server, "inspect_endpoint")({ endpoint_id: "f_abc" });
      expect(fetchMock).toHaveBeenCalledTimes(4);
      for (const call of fetchMock.mock.calls) {
        expect(JSON.stringify(call[1].headers)).not.toContain(GK);
      }
    });

    it("refuses outright when the grant key was also put in GOPIGEON_API_KEY", async () => {
      // A misconfiguration: the forms tools would otherwise carry the grant
      // key to /api/forms.
      vi.stubEnv("GOPIGEON_GRANT_KEY", GK);
      vi.stubEnv("GOPIGEON_API_KEY", GK);
      const result = await getToolHandler(server, "list_endpoints")({});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("grant key");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("client methods throw GopigeonError(0) without the key", async () => {
      await expect(client.listTemplates()).rejects.toBeInstanceOf(GopigeonError);
      await expect(client.listTemplates()).rejects.toMatchObject({
        status: 0,
        message: "GOPIGEON_GRANT_KEY not set",
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // send_message
  // -------------------------------------------------------------------------
  describe("send_message", () => {
    beforeEach(() => {
      vi.stubEnv("GOPIGEON_GRANT_KEY", GK);
    });

    it("description warns: real person, cannot be recalled, may wait for approval, dry_run first", () => {
      const desc = getToolDescription(server, "send_message");
      expect(desc).toMatch(/real person/i);
      expect(desc).toMatch(/cannot be recalled/i);
      expect(desc).toMatch(/wait for a person's approval/i);
      expect(desc).toMatch(/dry_run: true/);
      expect(desc).toMatch(/recommended/i);
      expect(desc).toContain("GOPIGEON_GRANT_KEY");
      for (const reason of [
        "not_granted",
        "sender_unverified",
        "invalid_recipient",
        "missing_variable",
        "channel_unavailable",
        "paused",
        "cap_reached",
        "opted_out",
        "no_consent",
        "rate_limited",
      ]) {
        expect(desc).toContain(reason);
      }
    });

    it("POSTs /api/messages with the template body, Bearer grant key and Idempotency-Key", async () => {
      const body = message({ template_id: "tpl_1" });
      fetchMock.mockResolvedValueOnce(makeJsonResponse(202, body));
      const result = await getToolHandler(server, "send_message")({
        to: "pat@example.test",
        template: "booking-confirmation",
        variables: { first_name: "Pat", seats: 2 },
        sender_id: "snd_1",
        from: "bookings@mail.example.test",
        reply_to: "desk@example.test",
        metadata: { booking_id: "b_123" },
        idempotency_key: "booking-b_123-confirm",
        dry_run: false,
      });
      const callArgs = fetchMock.mock.calls[0];
      expect(callArgs[0]).toBe(`${BASE}/api/messages`);
      expect(callArgs[1].method).toBe("POST");
      expect(callArgs[1].headers["Authorization"]).toBe(`Bearer ${GK}`);
      expect(callArgs[1].headers["Content-Type"]).toBe("application/json");
      expect(callArgs[1].headers["Idempotency-Key"]).toBe("booking-b_123-confirm");
      expect(JSON.parse(callArgs[1].body as string)).toEqual({
        to: "pat@example.test",
        template: "booking-confirmation",
        variables: { first_name: "Pat", seats: 2 },
        sender_id: "snd_1",
        from: "bookings@mail.example.test",
        reply_to: "desk@example.test",
        metadata: { booking_id: "b_123" },
      });
      expect(result.isError).toBeFalsy();
      // The API's answer, status and reason included, is passed through unchanged.
      expect(result.structuredContent).toEqual(body);
      expect(result.content[0].text).toContain("queued");
      expect(result.content[0].text).toContain("cannot be recalled");
    });

    it("sends contact_id with subject, text and html, and no Idempotency-Key when none is given", async () => {
      fetchMock.mockResolvedValueOnce(makeJsonResponse(202, message()));
      await getToolHandler(server, "send_message")({
        contact_id: "con_1",
        subject: "Quick note",
        text: "plain",
        html: "<p>rich</p>",
        dry_run: false,
      });
      const callArgs = fetchMock.mock.calls[0];
      expect(callArgs[0]).toBe(`${BASE}/api/messages`);
      expect(callArgs[1].headers["Idempotency-Key"]).toBeUndefined();
      expect(JSON.parse(callArgs[1].body as string)).toEqual({
        contact_id: "con_1",
        subject: "Quick note",
        text: "plain",
        html: "<p>rich</p>",
      });
    });

    it("serializes the same arguments to the same bytes, whatever order they arrive in", async () => {
      // The backend compares a repeated Idempotency-Key by a hash of the raw body.
      fetchMock.mockImplementation(async () => makeJsonResponse(202, message()));
      const handler = getToolHandler(server, "send_message");
      await handler({ to: "pat@example.test", subject: "S", text: "T", reply_to: "r@example.test" });
      await handler({ reply_to: "r@example.test", text: "T", subject: "S", to: "pat@example.test" });
      expect(fetchMock.mock.calls[0][1].body).toBe(fetchMock.mock.calls[1][1].body);
    });

    it("leaves out empty variables and metadata objects", async () => {
      fetchMock.mockResolvedValueOnce(makeJsonResponse(202, message()));
      await getToolHandler(server, "send_message")({
        to: "pat@example.test",
        subject: "S",
        text: "T",
        variables: {},
        metadata: {},
      });
      expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
        to: "pat@example.test",
        subject: "S",
        text: "T",
      });
    });

    it("dry_run appends ?dry_run=1 and returns the decision and rendered email unchanged", async () => {
      const body = {
        dry_run: true,
        decision: "would_wait_for_approval",
        status: "pending_approval",
        reason: null,
        rendered: {
          from: '"Example Spa" <noreply@mail.example.test>',
          to: "pat@example.test",
          reply_to: null,
          subject: "Quick note",
          text: "written by the agent",
          html: null,
        },
      };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, body));
      const result = await getToolHandler(server, "send_message")({
        to: "pat@example.test",
        subject: "Quick note",
        text: "written by the agent",
        dry_run: true,
      });
      expect(fetchMock.mock.calls[0][0]).toBe(`${BASE}/api/messages?dry_run=1`);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual(body);
      const text = result.content[0].text;
      expect(text).toContain("[dry-run]");
      expect(text).toContain("Nothing was stored or sent");
      expect(text).toContain("would_wait_for_approval");
      expect(text).toContain("approves it");
      expect(text).toContain("Quick note");
    });

    it("a blocked dry run explains the reason without being an error", async () => {
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(200, {
          dry_run: true,
          decision: "blocked",
          status: "blocked",
          reason: "paused",
          rendered: { from: "a", to: "b", reply_to: null, subject: "s", text: "t", html: null },
        }),
      );
      const result = await getToolHandler(server, "send_message")({
        to: "pat@example.test",
        subject: "s",
        text: "t",
        dry_run: true,
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent.reason).toBe("paused");
      expect(result.content[0].text).toContain("Sending is paused");
    });

    it("says plainly when the message waits for a person's approval", async () => {
      const body = message({ status: "pending_approval" });
      fetchMock.mockResolvedValueOnce(makeJsonResponse(202, body));
      const result = await getToolHandler(server, "send_message")({
        to: "pat@example.test",
        subject: "S",
        text: "T",
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent.status).toBe("pending_approval");
      const text = result.content[0].text;
      expect(text).toContain("WAITING FOR A PERSON'S APPROVAL");
      expect(text).toContain("has not been sent");
      expect(text).toContain("Do not send it again");
    });

    it("reports an idempotent replay (200, replayed true) as nothing new sent", async () => {
      const body = message({ status: "sent", replayed: true });
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, body));
      const result = await getToolHandler(server, "send_message")({
        to: "pat@example.test",
        subject: "S",
        text: "T",
        idempotency_key: "k1",
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual(body);
      expect(result.content[0].text).toContain("Nothing new was sent");
    });

    it("422 blocked: an error that keeps the API's status and reason and explains the cap", async () => {
      const body = message({ status: "blocked", reason: "cap_reached" });
      fetchMock.mockResolvedValueOnce(makeJsonResponse(422, body));
      const result = await getToolHandler(server, "send_message")({
        to: "pat@example.test",
        subject: "S",
        text: "T",
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ http_status: 422, ...body });
      expect(result.structuredContent.status).toBe("blocked");
      expect(result.structuredContent.reason).toBe("cap_reached");
      const text = result.content[0].text;
      expect(text).toContain("NOT sent");
      expect(text).toContain("422");
      expect(text).toContain("cap_reached");
      expect(text).toContain("daily sending limit");
    });

    it("422 for a reused idempotency key with other arguments is explained", async () => {
      const body = {
        error: "this Idempotency-Key was already used with a different request body",
        message_id: "msg_first",
      };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(422, body));
      const result = await getToolHandler(server, "send_message")({
        to: "pat@example.test",
        subject: "S",
        text: "other",
        idempotency_key: "k1",
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ http_status: 422, ...body });
      expect(result.content[0].text).toContain("already used with different arguments");
    });

    it("401 not_granted: says the key is unknown, revoked or expired and who can fix it", async () => {
      const body = { error: "grant key is unknown, revoked or expired", reason: "not_granted" };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(401, body));
      const result = await getToolHandler(server, "send_message")({
        to: "pat@example.test",
        subject: "S",
        text: "T",
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ http_status: 401, ...body });
      const text = result.content[0].text;
      expect(text).toContain("HTTP 401");
      expect(text).toContain("reason not_granted");
      expect(text).toContain("grant key is unknown, revoked or expired");
      expect(text).toContain("revoked, or has expired");
      expect(text).toContain("signed-in person");
    });

    it("401 without a reason (the API's answer to a non-grant credential) is still explained", async () => {
      fetchMock.mockResolvedValueOnce(makeJsonResponse(401, { error: "unauthorized" }));
      const result = await getToolHandler(server, "send_message")({
        to: "pat@example.test",
        subject: "S",
        text: "T",
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ http_status: 401, error: "unauthorized" });
      expect(result.content[0].text).toContain("only a grant key");
    });

    it("403 not_granted: says the grant lacks the scope or the sender", async () => {
      const body = { error: "this grant may not send from that sender", reason: "not_granted" };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(403, body));
      const result = await getToolHandler(server, "send_message")({
        to: "pat@example.test",
        subject: "S",
        text: "T",
        sender_id: "snd_other",
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ http_status: 403, ...body });
      const text = result.content[0].text;
      expect(text).toContain("HTTP 403");
      expect(text).toContain("valid but is not allowed");
      expect(text).toContain("scope");
    });

    it.each([
      [409, "sender_unverified", "DNS records are not verified"],
      [400, "invalid_recipient", "cannot be written to"],
      [400, "missing_variable", "get_template"],
      [400, "channel_unavailable", "Only email"],
      [422, "paused", "Sending is paused"],
      [422, "cap_reached", "daily sending limit"],
      [422, "opted_out", "opted out of email"],
      [422, "no_consent", "requires recorded consent"],
      [429, "rate_limited", "Wait about a minute"],
    ])("HTTP %i reason %s is passed through and explained", async (status, reason, words) => {
      const body = { error: `api says ${reason}`, reason };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(status, body));
      const result = await getToolHandler(server, "send_message")({
        to: "pat@example.test",
        subject: "S",
        text: "T",
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ http_status: status, ...body });
      const text = result.content[0].text;
      expect(text).toContain(`HTTP ${status}`);
      expect(text).toContain(`reason ${reason}`);
      expect(text).toContain(`api says ${reason}`);
      expect(text).toContain(words);
    });

    it("missing_variable keeps the API's list of missing names", async () => {
      const body = {
        error: "template variables missing: time",
        reason: "missing_variable",
        missing: ["time"],
      };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(400, body));
      const result = await getToolHandler(server, "send_message")({
        to: "pat@example.test",
        template: "booking-confirmation",
        variables: { first_name: "Pat" },
      });
      expect(result.structuredContent.missing).toEqual(["time"]);
      expect(result.content[0].text).toContain("template variables missing: time");
    });

    it("a reason that arrives as [] or null is not treated as a reason", async () => {
      // The backend's JSON writer prints an empty value as [].
      fetchMock.mockResolvedValueOnce(makeJsonResponse(202, message({ reason: [], metadata: [] })));
      const result = await getToolHandler(server, "send_message")({
        to: "pat@example.test",
        subject: "S",
        text: "T",
      });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).not.toContain("reason");
      expect(result.structuredContent.reason).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // get_message, list_messages, get_thread
  // -------------------------------------------------------------------------
  describe("get_message", () => {
    beforeEach(() => {
      vi.stubEnv("GOPIGEON_GRANT_KEY", GK);
    });

    // The reasons the API and the worker write (backend/src/outbound.lisp,
    // backend/worker-rs/src/outbound). The same lists are in openapi.lisp,
    // llms-txt.lisp, the README and the docs; change them together.
    it("description names every status and every reason a message can carry", () => {
      const desc = getToolDescription(server, "get_message");
      const within = (label: string) => {
        const m = desc.match(new RegExp(`${label} \\(([^)]*)\\)`));
        return (m?.[1] ?? "").split(", ").sort();
      };
      for (const status of [
        "pending_approval",
        "queued",
        "sending",
        "sent",
        "delivered",
        "failed",
        "blocked",
        "canceled",
      ]) {
        expect(desc).toContain(status);
      }
      expect(within("failed")).toEqual(
        [
          "bounced",
          "bounced_temporary",
          "provider_rejected",
          "provider_error",
          "provider_unavailable",
          "send_unconfirmed",
          "sender_unverified",
          "content_unreadable",
        ].sort(),
      );
      expect(within("blocked")).toEqual(["cap_reached", "invalid_recipient", "no_consent", "opted_out", "paused"]);
      expect(within("canceled")).toEqual(["grant_revoked", "paused", "rejected"]);
    });

    it("GETs /api/messages/:id and returns the message with its events", async () => {
      const body = message({
        status: "delivered",
        subject: "Booked",
        text: "Hi Pat",
        html: null,
        events: [
          { type: "queued", reason: null, occurred_at: "2026-12-27T10:00:00Z" },
          { type: "sent", reason: null, occurred_at: "2026-12-27T10:00:02Z" },
          { type: "delivered", reason: null, occurred_at: "2026-12-27T10:00:05Z" },
          { type: "complained", reason: null, occurred_at: "2026-12-27T11:00:00Z" },
        ],
      });
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, body));
      const result = await getToolHandler(server, "get_message")({ message_id: "msg_abc" });
      const callArgs = fetchMock.mock.calls[0];
      expect(callArgs[0]).toBe(`${BASE}/api/messages/msg_abc`);
      expect(callArgs[1].method).toBe("GET");
      expect(callArgs[1].headers["Authorization"]).toBe(`Bearer ${GK}`);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual(body);
      const text = result.content[0].text;
      expect(text).toContain("status delivered");
      expect(text).toContain("queued -> sent -> delivered -> complained");
      // A complaint is not a status; the tool must not let it hide.
      expect(text).toContain("marked this email as spam");
    });

    it("shows status and reason of a failed message unchanged", async () => {
      const body = message({ status: "failed", reason: "bounced", events: [] });
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, body));
      const result = await getToolHandler(server, "get_message")({ message_id: "msg_abc" });
      expect(result.structuredContent.status).toBe("failed");
      expect(result.structuredContent.reason).toBe("bounced");
      expect(result.content[0].text).toContain("status failed, reason bounced");
    });

    it("404 is an error with the API's words", async () => {
      fetchMock.mockResolvedValueOnce(makeJsonResponse(404, { error: "not found" }));
      const result = await getToolHandler(server, "get_message")({ message_id: "msg_nope" });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ http_status: 404, error: "not found" });
      expect(result.content[0].text).toContain("HTTP 404");
    });

    it("403 for a grant without messages:read is explained", async () => {
      const body = {
        error: "this grant does not carry the scope messages:read",
        reason: "not_granted",
      };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(403, body));
      const result = await getToolHandler(server, "get_message")({ message_id: "msg_abc" });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ http_status: 403, ...body });
      expect(result.content[0].text).toContain("messages:read");
      expect(result.content[0].text).toContain("lacks the needed scope");
    });
  });

  describe("list_messages", () => {
    beforeEach(() => {
      vi.stubEnv("GOPIGEON_GRANT_KEY", GK);
    });

    it("GETs /api/messages with no query when nothing is given", async () => {
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, { messages: [] }));
      const result = await getToolHandler(server, "list_messages")({});
      expect(fetchMock.mock.calls[0][0]).toBe(`${BASE}/api/messages`);
      expect(fetchMock.mock.calls[0][1].headers["Authorization"]).toBe(`Bearer ${GK}`);
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe("No messages.");
      expect(result.structuredContent).toEqual({ messages: [] });
    });

    it("passes status, limit and the before cursor, and reports has_more / next_before", async () => {
      const body = {
        messages: [message({ id: "msg_2", status: "failed", reason: "bounced" }), message({ id: "msg_1" })],
        has_more: true,
        next_before: "cursor-abc",
      };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, body));
      const result = await getToolHandler(server, "list_messages")({
        status: "failed",
        limit: 2,
        before: "cursor-prev",
      });
      const url = new URL(fetchMock.mock.calls[0][0]);
      expect(url.pathname).toBe("/api/messages");
      expect(url.searchParams.get("status")).toBe("failed");
      expect(url.searchParams.get("limit")).toBe("2");
      expect(url.searchParams.get(OUT25.listBeforeParam)).toBe("cursor-prev");
      expect(url.searchParams.has("contact_id")).toBe(false);
      expect(result.structuredContent).toEqual(body);
      expect(result.structuredContent.has_more).toBe(true);
      expect(result.structuredContent.next_before).toBe("cursor-abc");
      const text = result.content[0].text;
      expect(text).toContain("msg_2 — failed (bounced)");
      expect(text).toContain("before=cursor-abc");
    });

    it("an API that does not page yet (no has_more) is reported without a paging line", async () => {
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, { messages: [message()] }));
      const result = await getToolHandler(server, "list_messages")({ limit: 50 });
      expect(result.content[0].text).not.toContain("More remain");
      expect(result.structuredContent.has_more).toBeUndefined();
    });

    it("the last page (has_more false, next_before null) has no paging line", async () => {
      const body = { messages: [message()], has_more: false, next_before: null };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, body));
      const result = await getToolHandler(server, "list_messages")({ before: "msg_prev" });
      expect(result.structuredContent).toEqual(body);
      expect(result.content[0].text).not.toContain("More remain");
      expect(result.content[0].text).not.toContain("before=");
    });

    it("a cursor the API does not know is a 400 with the API's words", async () => {
      const body = { error: "before is not a message id on this account" };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(400, body));
      const result = await getToolHandler(server, "list_messages")({ before: "msg_nope" });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ http_status: 400, ...body });
      expect(result.content[0].text).toContain("before is not a message id on this account");
    });

    it("401 is passed through and explained", async () => {
      const body = { error: "grant key is unknown, revoked or expired", reason: "not_granted" };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(401, body));
      const result = await getToolHandler(server, "list_messages")({});
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ http_status: 401, ...body });
      expect(result.content[0].text).toContain("issue a new grant");
    });
  });

  describe("get_thread", () => {
    beforeEach(() => {
      vi.stubEnv("GOPIGEON_GRANT_KEY", GK);
    });

    it("GETs /api/messages?contact_id= and returns the thread", async () => {
      const body = { messages: [message({ id: "msg_2" }), message({ id: "msg_1" })] };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, body));
      const result = await getToolHandler(server, "get_thread")({
        contact_id: "con_1",
        limit: 10,
        before: "c1",
      });
      const url = new URL(fetchMock.mock.calls[0][0]);
      expect(url.pathname).toBe("/api/messages");
      expect(url.searchParams.get("contact_id")).toBe("con_1");
      expect(url.searchParams.get("limit")).toBe("10");
      expect(url.searchParams.get(OUT25.listBeforeParam)).toBe("c1");
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual(body);
      expect(result.content[0].text).toContain("2 message(s)");
    });

    it("an empty thread names the contact", async () => {
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, { messages: [] }));
      const result = await getToolHandler(server, "get_thread")({ contact_id: "con_9" });
      expect(result.content[0].text).toBe("No messages to contact con_9.");
    });
  });

  // -------------------------------------------------------------------------
  // upsert_contact
  // -------------------------------------------------------------------------
  describe("upsert_contact", () => {
    beforeEach(() => {
      vi.stubEnv("GOPIGEON_GRANT_KEY", GK);
    });

    it("needs an email or an external_ref, checked before any request", async () => {
      const result = await getToolHandler(server, "upsert_contact")({ name: "Pat" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("email or an external_ref");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("looks up by email (lowercased), finds nothing, and creates", async () => {
      const created = contact({ id: "con_new", consents: [] });
      fetchMock
        .mockResolvedValueOnce(makeJsonResponse(200, { contacts: [] }))
        .mockResolvedValueOnce(makeJsonResponse(201, created));
      const result = await getToolHandler(server, "upsert_contact")({
        email: " Pat@Example.test ",
        name: "Pat",
        is_internal: false,
        consent: { state: "granted", source: "booking form" },
      });
      const lookup = new URL(fetchMock.mock.calls[0][0]);
      expect(lookup.pathname).toBe("/api/contacts");
      expect(lookup.searchParams.get(OUT25.contactLookupParam.email)).toBe("pat@example.test");
      // An exact lookup answers one contact or none: nothing else is asked for.
      expect([...lookup.searchParams.keys()]).toEqual([OUT25.contactLookupParam.email]);
      expect(fetchMock.mock.calls[0][1].method).toBe("GET");
      const create = fetchMock.mock.calls[1];
      expect(create[0]).toBe(`${BASE}/api/contacts`);
      expect(create[1].method).toBe("POST");
      expect(create[1].headers["Authorization"]).toBe(`Bearer ${GK}`);
      // is_internal: false is sent as false, not dropped.
      expect(JSON.parse(create[1].body as string)).toEqual({
        name: "Pat",
        email: " Pat@Example.test ",
        is_internal: false,
        consent: { state: "granted", source: "booking form" },
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        action: "created",
        http_status: 201,
        contact: created,
      });
      expect(result.content[0].text).toContain("Created contact con_new");
    });

    it("finds the contact by email and patches only what differs", async () => {
      const existing = contact({ name: "Pat", is_internal: false });
      const updated = contact({ name: "Pat Smith", external_ref: "crm-7", is_internal: false });
      fetchMock
        .mockResolvedValueOnce(makeJsonResponse(200, { contacts: [existing] }))
        .mockResolvedValueOnce(makeJsonResponse(200, updated));
      const result = await getToolHandler(server, "upsert_contact")({
        email: "pat@example.test",
        name: "Pat Smith",
        external_ref: "crm-7",
        is_internal: false,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const patch = fetchMock.mock.calls[1];
      expect(patch[0]).toBe(`${BASE}/api/contacts/con_1`);
      expect(patch[1].method).toBe("PATCH");
      // is_internal already false: not rewritten.
      expect(JSON.parse(patch[1].body as string)).toEqual({
        name: "Pat Smith",
        external_ref: "crm-7",
      });
      expect(result.structuredContent).toEqual({
        action: "updated",
        http_status: 200,
        contact: updated,
      });
    });

    it("writes is_internal: false as a real false when it changes", async () => {
      fetchMock
        .mockResolvedValueOnce(makeJsonResponse(200, { contacts: [contact({ is_internal: true })] }))
        .mockResolvedValueOnce(makeJsonResponse(200, contact({ is_internal: false })));
      await getToolHandler(server, "upsert_contact")({
        email: "pat@example.test",
        is_internal: false,
      });
      expect(fetchMock.mock.calls[1][1].body).toBe('{"is_internal":false}');
    });

    it("changes nothing when the contact already matches", async () => {
      const existing = contact({ external_ref: "crm-7" });
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, { contacts: [existing] }));
      const result = await getToolHandler(server, "upsert_contact")({
        email: "pat@example.test",
        name: "Pat",
        external_ref: "crm-7",
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ action: "unchanged", contact: existing });
    });

    it("falls back to external_ref when the email is not found", async () => {
      const existing = contact({
        id: "con_ref",
        external_ref: "crm-7",
        addresses: [],
      });
      fetchMock
        .mockResolvedValueOnce(makeJsonResponse(200, { contacts: [] }))
        .mockResolvedValueOnce(makeJsonResponse(200, { contacts: [existing] }))
        .mockResolvedValueOnce(makeJsonResponse(200, contact({ id: "con_ref", name: "New Name" })));
      const result = await getToolHandler(server, "upsert_contact")({
        email: "pat@example.test",
        external_ref: "crm-7",
        name: "New Name",
      });
      const second = new URL(fetchMock.mock.calls[1][0]);
      expect(second.searchParams.get(OUT25.contactLookupParam.external_ref)).toBe("crm-7");
      expect(fetchMock.mock.calls[2][0]).toBe(`${BASE}/api/contacts/con_ref`);
      expect(JSON.parse(fetchMock.mock.calls[2][1].body as string)).toEqual({ name: "New Name" });
      expect(result.structuredContent.action).toBe("updated");
      // The API cannot add an address to an existing contact; say so.
      expect(result.content[0].text).toContain("no way to add an address");
    });

    it("does not trust a lookup answer that ignores the filter (a backend without OUT-25)", async () => {
      // Without exact lookup the API answers with its newest contacts,
      // whoever they are. None of them is Pat, so Pat is created, not
      // someone else patched.
      const strangers = [
        contact({ id: "con_a", addresses: [{ channel: "email", address: "a@example.test" }] }),
        contact({ id: "con_b", addresses: [{ channel: "email", address: "b@example.test" }] }),
      ];
      const created = contact({ id: "con_new" });
      fetchMock
        .mockResolvedValueOnce(makeJsonResponse(200, { contacts: strangers }))
        .mockResolvedValueOnce(makeJsonResponse(201, created));
      const result = await getToolHandler(server, "upsert_contact")({
        email: "pat@example.test",
        name: "Pat",
      });
      expect(fetchMock.mock.calls[1][0]).toBe(`${BASE}/api/contacts`);
      expect(fetchMock.mock.calls[1][1].method).toBe("POST");
      expect(result.structuredContent.action).toBe("created");
    });

    it("on a 409 that names contact_id, patches that contact", async () => {
      const updated = contact({ id: "con_dup", name: "Pat Smith" });
      fetchMock
        .mockResolvedValueOnce(makeJsonResponse(200, { contacts: [] }))
        .mockResolvedValueOnce(
          makeJsonResponse(409, {
            error: "a contact with this email already exists",
            [OUT25.conflictContactIdField]: "con_dup",
          }),
        )
        .mockResolvedValueOnce(makeJsonResponse(200, updated));
      const result = await getToolHandler(server, "upsert_contact")({
        email: "pat@example.test",
        name: "Pat Smith",
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls[2][0]).toBe(`${BASE}/api/contacts/con_dup`);
      expect(fetchMock.mock.calls[2][1].method).toBe("PATCH");
      expect(JSON.parse(fetchMock.mock.calls[2][1].body as string)).toEqual({ name: "Pat Smith" });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        action: "updated",
        http_status: 200,
        contact: updated,
      });
    });

    it("on a 409 that names contact_id with nothing to write, reads the contact back", async () => {
      const existing = contact({ id: "con_dup", consents: [] });
      fetchMock
        .mockResolvedValueOnce(makeJsonResponse(200, { contacts: [] }))
        .mockResolvedValueOnce(
          makeJsonResponse(409, {
            error: "a contact with this email already exists",
            contact_id: "con_dup",
          }),
        )
        .mockResolvedValueOnce(makeJsonResponse(200, existing));
      const result = await getToolHandler(server, "upsert_contact")({ email: "pat@example.test" });
      expect(fetchMock.mock.calls[2][0]).toBe(`${BASE}/api/contacts/con_dup`);
      expect(fetchMock.mock.calls[2][1].method).toBe("GET");
      expect(result.structuredContent).toEqual({ action: "unchanged", contact: existing });
    });

    it("a 409 that names no contact (today's duplicate external_ref) is a plain error", async () => {
      const body = { error: "a contact with this external_ref already exists" };
      fetchMock
        .mockResolvedValueOnce(makeJsonResponse(200, { contacts: [] }))
        .mockResolvedValueOnce(makeJsonResponse(409, body));
      const result = await getToolHandler(server, "upsert_contact")({ external_ref: "crm-7" });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ http_status: 409, ...body });
      expect(result.content[0].text).toContain("HTTP 409");
      expect(result.content[0].text).toContain("did not say which one");
    });

    it("a patch refused because another contact has the external_ref names that contact and is an error", async () => {
      // OUT-25: the 409 from PATCH carries the other contact's id.
      const body = {
        error: "a contact with this external_ref already exists",
        contact_id: "con_other",
      };
      fetchMock
        .mockResolvedValueOnce(makeJsonResponse(200, { contacts: [contact()] }))
        .mockResolvedValueOnce(makeJsonResponse(409, body));
      const result = await getToolHandler(server, "upsert_contact")({
        email: "pat@example.test",
        external_ref: "crm-taken",
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][1].method).toBe("PATCH");
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ http_status: 409, ...body });
      expect(result.content[0].text).toContain("Another contact (con_other)");
      expect(result.content[0].text).toContain("Nothing changed");
    });

    it("reads the contact shape of the OUT-25 backend (address id and suppressed_at)", async () => {
      const existing = contact({
        addresses: [
          {
            id: "cad_1",
            channel: "email",
            address: "pat@example.test",
            suppressed: false,
            suppressed_at: null,
            suppressed_reason: null,
          },
        ],
      });
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, { contacts: [existing] }));
      const result = await getToolHandler(server, "upsert_contact")({ email: "pat@example.test" });
      expect(result.structuredContent).toEqual({ action: "unchanged", contact: existing });
    });

    it("still creates when the lookup is refused for lack of messages:read", async () => {
      const created = contact({ id: "con_new" });
      fetchMock
        .mockResolvedValueOnce(
          makeJsonResponse(403, {
            error: "this grant does not carry the scope messages:read",
            reason: "not_granted",
          }),
        )
        .mockResolvedValueOnce(makeJsonResponse(201, created));
      const result = await getToolHandler(server, "upsert_contact")({ email: "pat@example.test" });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent.action).toBe("created");
    });

    it("401 on the lookup stops there and is explained", async () => {
      const body = { error: "grant key is unknown, revoked or expired", reason: "not_granted" };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(401, body));
      const result = await getToolHandler(server, "upsert_contact")({ email: "pat@example.test" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ http_status: 401, ...body });
      expect(result.content[0].text).toContain("signed-in person");
    });

    it("an invalid address on create is passed through with its reason", async () => {
      const body = { error: "email is not a valid address", reason: "invalid_recipient" };
      fetchMock
        .mockResolvedValueOnce(makeJsonResponse(200, { contacts: [] }))
        .mockResolvedValueOnce(makeJsonResponse(400, body));
      const result = await getToolHandler(server, "upsert_contact")({ email: "not-an-address" });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ http_status: 400, ...body });
      expect(result.content[0].text).toContain("reason invalid_recipient");
    });
  });

  // -------------------------------------------------------------------------
  // list_templates, get_template
  // -------------------------------------------------------------------------
  describe("templates", () => {
    const template = {
      id: "tpl_1",
      name: "booking-confirmation",
      channel: "email",
      category: "transactional",
      subject: "Booked: {{time}}",
      text: "Hi {{first_name}}, see you {{time}}.",
      html: null,
      variables: ["time", "first_name"],
      version: 2,
      created_at: "2026-12-20T10:00:00Z",
      updated_at: "2026-12-21T10:00:00Z",
    };

    beforeEach(() => {
      vi.stubEnv("GOPIGEON_GRANT_KEY", GK);
    });

    it("list_templates GETs /api/templates and shows each template's variables", async () => {
      const body = {
        templates: [template, { ...template, id: "tpl_2", name: "plain-note", variables: [] }],
      };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, body));
      const result = await getToolHandler(server, "list_templates")({});
      const callArgs = fetchMock.mock.calls[0];
      expect(callArgs[0]).toBe(`${BASE}/api/templates`);
      expect(callArgs[1].method).toBe("GET");
      expect(callArgs[1].headers["Authorization"]).toBe(`Bearer ${GK}`);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual(body);
      const text = result.content[0].text;
      expect(text).toContain("booking-confirmation (tpl_1, transactional, v2) — variables: time, first_name");
      expect(text).toContain("plain-note (tpl_2, transactional, v2) — variables: none");
    });

    it("list_templates with none says who writes them", async () => {
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, { templates: [] }));
      const result = await getToolHandler(server, "list_templates")({});
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("No templates yet");
      expect(result.content[0].text).toContain("signed-in person");
    });

    it("get_template GETs /api/templates/:id-or-name and shows its variables", async () => {
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, template));
      const result = await getToolHandler(server, "get_template")({
        template: "booking-confirmation",
      });
      expect(fetchMock.mock.calls[0][0]).toBe(`${BASE}/api/templates/booking-confirmation`);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual(template);
      expect(result.structuredContent.variables).toEqual(["time", "first_name"]);
      expect(result.content[0].text).toContain("Variables: time, first_name");
    });

    it("get_template 404 is an error", async () => {
      fetchMock.mockResolvedValueOnce(makeJsonResponse(404, { error: "not found" }));
      const result = await getToolHandler(server, "get_template")({ template: "nope" });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ http_status: 404, error: "not found" });
    });

    it("get_template 403 for a grant without messages:send is explained", async () => {
      const body = {
        error: "this grant does not carry the scope messages:send",
        reason: "not_granted",
      };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(403, body));
      const result = await getToolHandler(server, "get_template")({ template: "x" });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ http_status: 403, ...body });
      expect(result.content[0].text).toContain("lacks the needed scope");
    });
  });

  // -------------------------------------------------------------------------
  // What the server must not offer, and the release bookkeeping.
  // -------------------------------------------------------------------------
  describe("scope of the tool surface", () => {
    it("registers the seven outbound tools", () => {
      const tools = (server as any)._registeredTools ?? {};
      for (const name of OUTBOUND_TOOLS) expect(tools[name]).toBeDefined();
    });

    it("has no tool that issues grants, verifies senders, writes templates or approves messages", () => {
      const names = Object.keys((server as any)._registeredTools ?? {});
      for (const name of names) {
        expect(name).not.toMatch(/grant|sender|approve|reject/);
        expect(name).not.toMatch(/^(create|update|upsert|delete|write)_template/);
      }
    });

    it("no call the client can make reaches a grants, senders or approval route, or writes a template", async () => {
      vi.stubEnv("GOPIGEON_GRANT_KEY", GK);
      fetchMock.mockImplementation(async () =>
        makeJsonResponse(200, { templates: [], messages: [], contacts: [], id: "x" }),
      );
      await client.sendMessage({ to: "a@example.test", subject: "s", text: "t" });
      await client.getMessage("msg_1");
      await client.listMessages({});
      await client.findContact("email", "a@example.test");
      await client.getContact("con_1");
      await client.createContact({ email: "a@example.test" });
      await client.updateContact("con_1", { name: "A" });
      await client.listTemplates();
      await client.getTemplate("t");
      for (const [url, init] of fetchMock.mock.calls) {
        const path = new URL(url).pathname;
        expect(path).not.toMatch(/\/api\/(grants|senders|outbound)/);
        expect(path).not.toMatch(/\/(approve|reject)$/);
        if (path.startsWith("/api/templates")) expect(init.method).toBe("GET");
      }
    });

    it("package.json is at 0.7.2", () => {
      const pkg = JSON.parse(
        readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
      ) as { version: string };
      expect(pkg.version).toBe("0.7.2");
    });

    // The MCP Registry reads `mcpName` from the published npm package and
    // refuses a server.json whose name or version does not match it.
    it("server.json matches package.json, and no key is required", () => {
      const pkg = JSON.parse(
        readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
      ) as { name: string; version: string; mcpName: string };
      const server = JSON.parse(
        readFileSync(new URL("../../server.json", import.meta.url), "utf8"),
      ) as {
        name: string;
        description: string;
        version: string;
        packages: {
          registryType: string;
          identifier: string;
          version: string;
          environmentVariables: { name: string; isRequired: boolean; isSecret: boolean }[];
        }[];
      };
      expect(server.name).toBe(pkg.mcpName);
      expect(server.name).toMatch(/^io\.github\.arvaer\//);
      expect(server.version).toBe(pkg.version);
      expect(server.description.length).toBeLessThanOrEqual(100);
      expect(server.packages).toHaveLength(1);
      expect(server.packages[0].registryType).toBe("npm");
      expect(server.packages[0].identifier).toBe(pkg.name);
      expect(server.packages[0].version).toBe(pkg.version);
      expect(server.packages[0].environmentVariables).toEqual([
        expect.objectContaining({ name: "GOPIGEON_API_KEY", isRequired: false, isSecret: true }),
        expect.objectContaining({ name: "GOPIGEON_QUEUE_API_KEY", isRequired: false, isSecret: true }),
        expect.objectContaining({ name: "GOPIGEON_GRANT_KEY", isRequired: false, isSecret: true }),
      ]);
    });

    it("the plugin's .mcp.json forwards the grant key like the other two keys", () => {
      const cfg = JSON.parse(
        readFileSync(new URL("../../plugins/gopigeon/.mcp.json", import.meta.url), "utf8"),
      ) as { mcpServers: { gopigeon: { env: Record<string, string> } } };
      expect(cfg.mcpServers.gopigeon.env).toEqual({
        GOPIGEON_API_KEY: "${GOPIGEON_API_KEY}",
        GOPIGEON_QUEUE_API_KEY: "${GOPIGEON_QUEUE_API_KEY}",
        GOPIGEON_GRANT_KEY: "${GOPIGEON_GRANT_KEY}",
      });
    });

    it("the README names the grant key and warns that 0.x caret pins do not pick 0.7.0 up", () => {
      const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
      expect(readme).toContain("GOPIGEON_GRANT_KEY");
      expect(readme).toContain("send_message");
      expect(readme).toMatch(/\^0\.6\.0/);
      expect(readme).toMatch(/caret/i);
    });
  });
});

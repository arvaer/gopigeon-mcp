import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAllTools } from "../tools.js";
import { hasApiKey, hasQueueApiKey } from "../client.js";

// =============================================================================
// Phase 1 plan 01e — MCP queue-tool tests.
//
// Mirrors the shape of tools.test.ts (existing form-tool tests) verbatim.
// Stubs global.fetch via vitest, env vars via vi.stubEnv. Drives each tool's
// callback directly via the SDK's internal _registeredTools map.
// =============================================================================

type MockedFetch = ReturnType<typeof vi.fn>;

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

describe("Gopigeon MCP queue tools (plan 01e)", () => {
  let server: McpServer;
  let fetchMock: MockedFetch;

  beforeEach(() => {
    // Default: point at localhost via the new GOPIGEON_API_BASE env var so
    // we exercise the preferred reader and not just the back-compat fallback.
    vi.stubEnv("GOPIGEON_API_BASE", "http://localhost:8090");
    vi.stubEnv("GOPIGEON_BASE_URL", "");
    vi.stubEnv("GOPIGEON_API_KEY", "");
    vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "");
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
  // Test 1 — env var split: hasApiKey/hasQueueApiKey are independent.
  // -------------------------------------------------------------------------
  describe("env var split", () => {
    it("hasApiKey() and hasQueueApiKey() are independent readers", () => {
      vi.stubEnv("GOPIGEON_API_KEY", "forms-key");
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "");
      expect(hasApiKey()).toBe(true);
      expect(hasQueueApiKey()).toBe(false);

      vi.stubEnv("GOPIGEON_API_KEY", "");
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "queue-key");
      expect(hasApiKey()).toBe(false);
      expect(hasQueueApiKey()).toBe(true);

      vi.stubEnv("GOPIGEON_API_KEY", "forms-key");
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "queue-key");
      expect(hasApiKey()).toBe(true);
      expect(hasQueueApiKey()).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // Tests 2–4 — base URL resolution.
  // -------------------------------------------------------------------------
  describe("base URL", () => {
    it("uses GOPIGEON_API_BASE when set", async () => {
      vi.stubEnv("GOPIGEON_API_BASE", "http://localhost:9999");
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(201, {
          queue_id: "q_x",
          queue_api_key: "qk_y",
          consumers: ["me"],
          allowed_origins: "*",
          publish_url: "http://localhost:9999/q/q_x/publish",
          pull_url: "http://localhost:9999/q/q_x/pull?cursor=0&consumer_id=me",
        }),
      );
      const handler = getToolHandler(server, "create_queue");
      await handler({ consumers: ["me"] });
      expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:9999/q/create");
    });

    it("falls back to GOPIGEON_BASE_URL when GOPIGEON_API_BASE is unset (back-compat)", async () => {
      vi.stubEnv("GOPIGEON_API_BASE", "");
      vi.stubEnv("GOPIGEON_BASE_URL", "http://legacy:8888");
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(201, {
          queue_id: "q_z",
          queue_api_key: "qk_z",
          consumers: ["me"],
          allowed_origins: "*",
          publish_url: "",
          pull_url: "",
        }),
      );
      const handler = getToolHandler(server, "create_queue");
      await handler({ consumers: ["me"] });
      expect(fetchMock.mock.calls[0][0]).toBe("http://legacy:8888/q/create");
    });

    it("defaults to https://api.gopigeon.dev when neither env var is set", async () => {
      vi.stubEnv("GOPIGEON_API_BASE", "");
      vi.stubEnv("GOPIGEON_BASE_URL", "");
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(201, {
          queue_id: "q_a",
          queue_api_key: "qk_a",
          consumers: ["me"],
          allowed_origins: "*",
          publish_url: "",
          pull_url: "",
        }),
      );
      const handler = getToolHandler(server, "create_queue");
      await handler({ consumers: ["me"] });
      expect(fetchMock.mock.calls[0][0]).toBe(
        "https://api.gopigeon.dev/q/create",
      );
    });
  });

  // -------------------------------------------------------------------------
  // Test 5 — create_queue tool.
  // -------------------------------------------------------------------------
  describe("create_queue", () => {
    it("POSTs /q/create with consumers + optional knobs and returns structured content", async () => {
      const body = {
        queue_id: "q_abc123def456abcd",
        queue_api_key: "qk_abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
        consumers: ["me"],
        allowed_origins: "*",
        publish_url: "http://localhost:8090/q/q_abc123def456abcd/publish",
        pull_url: "http://localhost:8090/q/q_abc123def456abcd/pull?cursor=0&consumer_id=me",
        _help: "Queue created.",
      };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(201, body));
      const handler = getToolHandler(server, "create_queue");
      const result = await handler({
        consumers: ["me"],
        allowed_origins: "*",
        ttl_days: 7,
      });
      const callArgs = fetchMock.mock.calls[0];
      expect(callArgs[0]).toBe("http://localhost:8090/q/create");
      expect(callArgs[1].method).toBe("POST");
      expect(callArgs[1].headers["Content-Type"]).toBe("application/json");
      const sentBody = JSON.parse(callArgs[1].body as string);
      expect(sentBody.consumers).toEqual(["me"]);
      expect(sentBody.allowed_origins).toBe("*");
      expect(sentBody.ttl_days).toBe(7);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual(body);
    });

    it("does NOT require GOPIGEON_API_KEY (anonymous, like /q/create)", async () => {
      vi.stubEnv("GOPIGEON_API_KEY", "");
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "");
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(201, {
          queue_id: "q_anon",
          queue_api_key: "qk_anon",
          consumers: ["me"],
          allowed_origins: "*",
          publish_url: "",
          pull_url: "",
        }),
      );
      const handler = getToolHandler(server, "create_queue");
      const result = await handler({ consumers: ["me"] });
      // Should NOT have the Authorization header.
      const sentHeaders = fetchMock.mock.calls[0][1].headers;
      expect(sentHeaders["Authorization"]).toBeUndefined();
      expect(result.isError).toBeFalsy();
    });

    it("propagates GopigeonError on backend 400", async () => {
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(400, { error: "consumers required" }),
      );
      const handler = getToolHandler(server, "create_queue");
      const result = await handler({ consumers: [] as string[] });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("consumers required");
    });
  });

  // -------------------------------------------------------------------------
  // Test 6 — publish_to_queue tool.
  // -------------------------------------------------------------------------
  describe("publish_to_queue", () => {
    it("requires GOPIGEON_QUEUE_API_KEY", async () => {
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "");
      const handler = getToolHandler(server, "publish_to_queue");
      const result = await handler({
        queue_id: "q_x",
        payload: { hello: "world" },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("GOPIGEON_QUEUE_API_KEY");
    });

    it("POSTs to /q/{id}/publish with Bearer + JSON body and returns 201 result", async () => {
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "qk_test");
      const body = {
        seq: 7,
        id: "qm_0123456789abcdef",
        _help: "Message accepted.",
      };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(201, body));
      const handler = getToolHandler(server, "publish_to_queue");
      const result = await handler({
        queue_id: "q_xyz",
        payload: { hello: "world" },
      });
      const callArgs = fetchMock.mock.calls[0];
      expect(callArgs[0]).toBe("http://localhost:8090/q/q_xyz/publish");
      expect(callArgs[1].method).toBe("POST");
      expect(callArgs[1].headers["Authorization"]).toBe("Bearer qk_test");
      expect(callArgs[1].headers["Content-Type"]).toBe("application/json");
      expect(JSON.parse(callArgs[1].body as string)).toEqual({ hello: "world" });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual(body);
    });

    it("forwards Idempotency-Key header when provided", async () => {
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "qk_test");
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(201, { seq: 1, id: "qm_idem" }),
      );
      const handler = getToolHandler(server, "publish_to_queue");
      await handler({
        queue_id: "q_xyz",
        payload: { hello: "again" },
        idempotency_key: "my-key-123",
      });
      const headers = fetchMock.mock.calls[0][1].headers;
      expect(headers["Idempotency-Key"]).toBe("my-key-123");
    });
  });

  // -------------------------------------------------------------------------
  // Test 7 — pull_queue tool.
  // -------------------------------------------------------------------------
  describe("pull_queue", () => {
    it("requires GOPIGEON_QUEUE_API_KEY", async () => {
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "");
      const handler = getToolHandler(server, "pull_queue");
      const result = await handler({ queue_id: "q_x", consumer_id: "me" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("GOPIGEON_QUEUE_API_KEY");
    });

    it("GETs /q/{id}/pull with cursor + consumer_id + limit query params and Bearer", async () => {
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "qk_test");
      const body = {
        messages: [
          {
            id: "qm_a",
            seq: 1,
            queue_id: "q_xyz",
            received_at: "2026-04-29T15:00:00.000Z",
            schema_version: "1.0.0",
            schema_hash: "sha256:0",
            source: "direct-publish",
            form_id: null,
            payload: { hi: 1 },
          },
        ],
        next_cursor: 1,
        has_more: false,
        next_url: "http://localhost:8090/q/q_xyz/pull?cursor=1&consumer_id=me",
      };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, body));
      const handler = getToolHandler(server, "pull_queue");
      const result = await handler({
        queue_id: "q_xyz",
        consumer_id: "me",
        cursor: 0,
        limit: 5,
      });
      const callArgs = fetchMock.mock.calls[0];
      // URL contains all three query params.
      expect(callArgs[0]).toContain("/q/q_xyz/pull?");
      expect(callArgs[0]).toContain("cursor=0");
      expect(callArgs[0]).toContain("consumer_id=me");
      expect(callArgs[0]).toContain("limit=5");
      expect(callArgs[1].method).toBe("GET");
      expect(callArgs[1].headers["Authorization"]).toBe("Bearer qk_test");
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent.messages).toHaveLength(1);
      expect(result.structuredContent.next_cursor).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // Test 8 — ack_queue tool.
  // -------------------------------------------------------------------------
  describe("ack_queue", () => {
    it("requires GOPIGEON_QUEUE_API_KEY", async () => {
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "");
      const handler = getToolHandler(server, "ack_queue");
      const result = await handler({
        queue_id: "q_x",
        consumer_id: "me",
        cursor: 1,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("GOPIGEON_QUEUE_API_KEY");
    });

    it("POSTs /q/{id}/ack with cursor + consumer_id body and Bearer", async () => {
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "qk_test");
      const body = { ok: true, cursor: 7, tags_acked: 2 };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, body));
      const handler = getToolHandler(server, "ack_queue");
      const result = await handler({
        queue_id: "q_xyz",
        consumer_id: "me",
        cursor: 7,
      });
      const callArgs = fetchMock.mock.calls[0];
      expect(callArgs[0]).toBe("http://localhost:8090/q/q_xyz/ack");
      expect(callArgs[1].method).toBe("POST");
      expect(callArgs[1].headers["Authorization"]).toBe("Bearer qk_test");
      expect(JSON.parse(callArgs[1].body as string)).toEqual({
        cursor: 7,
        consumer_id: "me",
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent.cursor).toBe(7);
    });
  });

  // -------------------------------------------------------------------------
  // Test 9 — subscribe_form_to_queue tool (forms-side auth).
  // -------------------------------------------------------------------------
  describe("subscribe_form_to_queue", () => {
    it("requires GOPIGEON_API_KEY (forms auth, NOT queue auth)", async () => {
      vi.stubEnv("GOPIGEON_API_KEY", "");
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "qk_test"); // even with queue key, no go
      const handler = getToolHandler(server, "subscribe_form_to_queue");
      const result = await handler({
        form_id: "f_abc",
        queue_id: "q_xyz",
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("GOPIGEON_API_KEY");
    });

    it("PUTs /api/forms/{form_id} with {queue_id} body and forms Bearer", async () => {
      vi.stubEnv("GOPIGEON_API_KEY", "forms-key");
      const body = { form_id: "f_abc", queue_id: "q_xyz", mirror_enabled: true };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(200, body));
      const handler = getToolHandler(server, "subscribe_form_to_queue");
      const result = await handler({
        form_id: "f_abc",
        queue_id: "q_xyz",
      });
      const callArgs = fetchMock.mock.calls[0];
      expect(callArgs[0]).toBe("http://localhost:8090/api/forms/f_abc");
      expect(callArgs[1].method).toBe("PUT");
      expect(callArgs[1].headers["Authorization"]).toBe("Bearer forms-key");
      expect(JSON.parse(callArgs[1].body as string)).toEqual({
        queue_id: "q_xyz",
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual(body);
    });
  });
});

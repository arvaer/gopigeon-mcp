import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAllTools } from "../tools.js";

// We test the tool callback signatures by constructing a real McpServer
// and poking at the tools it registered. We mock global.fetch to stand in
// for the Gopigeon backend.

type MockedFetch = ReturnType<typeof vi.fn>;

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function getToolHandler(server: McpServer, name: string): (args: any) => Promise<any> {
  // The SDK stores tools in an internal _registeredTools map. We access it
  // for test purposes only — brittle, but acceptable given this is a unit test.
  const tools = (server as any)._registeredTools ?? (server as any).registeredTools ?? {};
  const t = tools[name];
  if (!t) throw new Error(`tool ${name} not registered`);
  return t.callback ?? t.handler ?? t;
}

describe("Gopigeon MCP tools", () => {
  let server: McpServer;
  let fetchMock: MockedFetch;

  beforeEach(() => {
    vi.stubEnv("GOPIGEON_BASE_URL", "http://localhost:8090");
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    server = new McpServer({ name: "gopigeon-test", version: "0.0.0" });
    registerAllTools(server);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe("create_endpoint", () => {
    it("POSTs /new and returns structured content", async () => {
      const body = {
        endpoint_url: "http://localhost:8090/f/f_test123test123ab",
        form_id: "f_test123test123ab",
        unclaimed: true,
        claim_note: "First submission will...",
      };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(201, body));

      const handler = getToolHandler(server, "create_endpoint");
      const result = await handler({ recipient: "user@valid-domain.test" });

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:8090/new",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            "Content-Type": "application/x-www-form-urlencoded",
          }),
          body: "recipient=user%40valid-domain.test",
        }),
      );
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual(body);
    });

    it("returns isError on 400 from backend", async () => {
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(400, { error: "recipient must be a valid email address" }),
      );
      const handler = getToolHandler(server, "create_endpoint");
      const result = await handler({ recipient: "notanemail@x.y" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("recipient must be a valid email");
    });
  });

  describe("list_endpoints", () => {
    it("returns isError when GOPIGEON_API_KEY is not set", async () => {
      vi.stubEnv("GOPIGEON_API_KEY", "");
      const handler = getToolHandler(server, "list_endpoints");
      const result = await handler({});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("GOPIGEON_API_KEY");
    });

    it("sends Authorization: Bearer and returns structured content when key present", async () => {
      vi.stubEnv("GOPIGEON_API_KEY", "testkey123");
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(200, { forms: [{ id: "f_a", name: "x", user_id: "u_1" }] }),
      );
      const handler = getToolHandler(server, "list_endpoints");
      const result = await handler({});
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:8090/api/forms",
        expect.objectContaining({
          method: "GET",
          headers: expect.objectContaining({
            Authorization: "Bearer testkey123",
          }),
        }),
      );
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent.forms).toHaveLength(1);
    });
  });

  describe("get_submissions", () => {
    it("returns isError when GOPIGEON_API_KEY is not set", async () => {
      vi.stubEnv("GOPIGEON_API_KEY", "");
      const handler = getToolHandler(server, "get_submissions");
      const result = await handler({ form_id: "f_abc" });
      expect(result.isError).toBe(true);
    });

    it("passes page and per_page as query params", async () => {
      vi.stubEnv("GOPIGEON_API_KEY", "k");
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(200, {
          submissions: [],
          pagination: { page: 2, per_page: 5, total: 0, total_pages: 0 },
        }),
      );
      const handler = getToolHandler(server, "get_submissions");
      await handler({ form_id: "f_abc", page: 2, per_page: 5 });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:8090/api/forms/f_abc/submissions?page=2&per_page=5",
        expect.any(Object),
      );
    });
  });

  describe("create_endpoint dry_run (Phase 18 MCP-01)", () => {
    it("appends ?dry_run=1 when dry_run: true is passed", async () => {
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(201, {
          endpoint_url: "http://localhost:8090/f/f_test",
          form_id: "f_test",
          unclaimed: true,
          claim_note: "dry-run preview",
        }),
      );
      const handler = getToolHandler(server, "create_endpoint");
      await handler({ recipient: "user@valid-domain.test", dry_run: true });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:8090/new?dry_run=1",
        expect.objectContaining({ method: "POST" }),
      );
    });

    it("structuredContent.dry_run === true on dry-run path (CR-01 machine-readable signal)", async () => {
      const backendPreview = {
        endpoint_url: "http://localhost:8090/f/f_preview",
        form_id: "f_preview",
        unclaimed: true,
        claim_note: "dry-run preview",
      };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(201, backendPreview));
      const handler = getToolHandler(server, "create_endpoint");
      const result = await handler({ recipient: "user@valid-domain.test", dry_run: true });
      // Agents must be able to detect dry-run via structuredContent — the top-level
      // dry_run: true flag is the machine-readable signal (CR-01 fix).
      expect(result.structuredContent.dry_run).toBe(true);
      expect(result.structuredContent.preview).toEqual(backendPreview);
      // The human-readable text must NOT say "no actual endpoint created" without
      // also signalling the ephemeral nature of form_id.
      expect(result.content[0].text).toContain("dry-run");
    });

    it("omits ?dry_run=1 when dry_run is absent (Pitfall 8.1 v0.2.0 backward-compat)", async () => {
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(201, {
          endpoint_url: "http://localhost:8090/f/f_test",
          form_id: "f_test",
          unclaimed: true,
          claim_note: "ok",
        }),
      );
      const handler = getToolHandler(server, "create_endpoint");
      await handler({ recipient: "user@valid-domain.test" });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:8090/new",
        expect.objectContaining({ method: "POST" }),
      );
      // Explicit negative assertion: URL must not contain ?dry_run=1
      const calledUrl = fetchMock.mock.calls[0][0] as string;
      expect(calledUrl).not.toContain("dry_run");
    });

    it("omits ?dry_run=1 when dry_run: false is explicitly passed", async () => {
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(201, {
          endpoint_url: "http://localhost:8090/f/f_test",
          form_id: "f_test",
          unclaimed: true,
          claim_note: "ok",
        }),
      );
      const handler = getToolHandler(server, "create_endpoint");
      await handler({ recipient: "user@valid-domain.test", dry_run: false });
      const calledUrl = fetchMock.mock.calls[0][0] as string;
      expect(calledUrl).not.toContain("dry_run");
    });
  });

  describe("publish_to_queue dry_run (Phase 18 MCP-02)", () => {
    it("appends ?dry_run=1 when dry_run: true is passed", async () => {
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "qk-test");
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(200, { seq: 0, id: "msg_preview", dry_run: true }),
      );
      const handler = getToolHandler(server, "publish_to_queue");
      await handler({
        queue_id: "q_test123",
        payload: { hello: "world" },
        dry_run: true,
      });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:8090/q/q_test123/publish?dry_run=1",
        expect.objectContaining({ method: "POST" }),
      );
    });

    it("omits ?dry_run=1 when dry_run absent (Pitfall 8.1 v0.2.0 backward-compat)", async () => {
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "qk-test");
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(201, { seq: 1, id: "msg_real" }),
      );
      const handler = getToolHandler(server, "publish_to_queue");
      await handler({ queue_id: "q_test123", payload: { hello: "world" } });
      const calledUrl = fetchMock.mock.calls[0][0] as string;
      expect(calledUrl).toBe("http://localhost:8090/q/q_test123/publish");
      expect(calledUrl).not.toContain("dry_run");
    });

    it("preserves Idempotency-Key header when dry_run: true (composability)", async () => {
      vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "qk-test");
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(200, { seq: 0, id: "msg_preview", dry_run: true }),
      );
      const handler = getToolHandler(server, "publish_to_queue");
      await handler({
        queue_id: "q_test123",
        payload: { hello: "world" },
        idempotency_key: "idem-abc-123",
        dry_run: true,
      });
      const calledUrl = fetchMock.mock.calls[0][0] as string;
      expect(calledUrl).toBe("http://localhost:8090/q/q_test123/publish?dry_run=1");
      const calledOpts = fetchMock.mock.calls[0][1] as any;
      expect(calledOpts.headers["Idempotency-Key"]).toBe("idem-abc-123");
    });
  });

  describe("inspect_endpoint (Phase 18 MCP-03)", () => {
    it("dispatches f_* IDs to GET /f/:id/status", async () => {
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(200, { exists: true, claimed: false, active: true }),
      );
      const handler = getToolHandler(server, "inspect_endpoint");
      const result = await handler({ endpoint_id: "f_test123test123ab" });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:8090/f/f_test123test123ab/status",
        expect.objectContaining({ method: "GET" }),
      );
      // No auth header — probe is anonymous.
      const calledOpts = fetchMock.mock.calls[0][1] as any;
      expect(calledOpts.headers?.Authorization).toBeUndefined();
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        exists: true,
        claimed: false,
        active: true,
      });
    });

    it("dispatches q_* IDs to GET /q/:id/status", async () => {
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse(200, { exists: true, claimed: true, active: true }),
      );
      const handler = getToolHandler(server, "inspect_endpoint");
      const result = await handler({ endpoint_id: "q_test456test456cd" });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:8090/q/q_test456test456cd/status",
        expect.objectContaining({ method: "GET" }),
      );
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        exists: true,
        claimed: true,
        active: true,
      });
    });

    it("rejects invalid prefix without making any HTTP call", async () => {
      const handler = getToolHandler(server, "inspect_endpoint");
      const result = await handler({ endpoint_id: "noprefix_abc123" });
      // Critical: no HTTP call must be made for invalid prefixes.
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/must start with .f_. or .q_./);
    });

    it("maps backend 404 to structuredContent: {exists: false} (not isError)", async () => {
      // Backend probe routes return 404 for non-existent IDs (PROBE-01/02 contract).
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "not found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const handler = getToolHandler(server, "inspect_endpoint");
      const result = await handler({ endpoint_id: "f_nonexistent00000" });
      // 404 is a valid answer ("endpoint does not exist"), not an error.
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ exists: false });
    });

    it("maps backend 429 to isError: true so agent can back off", async () => {
      // DRYRUN-07 ships a 60/min/IP bucket shared with probe routes.
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "rate limit exceeded" }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const handler = getToolHandler(server, "inspect_endpoint");
      const result = await handler({ endpoint_id: "f_throttled000000" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/429|rate limit/i);
    });

    it("maps other 4xx/5xx to isError: true", async () => {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "internal server error" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const handler = getToolHandler(server, "inspect_endpoint");
      const result = await handler({ endpoint_id: "q_brokenqueue0000" });
      expect(result.isError).toBe(true);
    });
  });
});

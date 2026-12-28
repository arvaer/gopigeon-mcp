import { describe, it, expect, beforeEach, vi, afterEach, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAllTools } from "../tools.js";

const TEST_DIR = fileURLToPath(new URL(".", import.meta.url));
const toolsTsPath = `${TEST_DIR}/../tools.ts`;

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

    // ============= v1.4 OWN-01 branch coverage (Plan 19-06) =============

    it("OWNED mode: with GOPIGEON_API_KEY set, calls POST /api/forms (not /new)", async () => {
      vi.stubEnv("GOPIGEON_API_KEY", "test-key-32chars-test-key-32chars");
      const body = {
        ok: true,
        form: { id: "f_owned123owned123", user_id: "u_test", name: "Owned via test" },
        destinations: [
          {
            id: "dst_owned",
            form_id: "f_owned123owned123",
            type: "managed-email",
            config: "enc:v1:...",
          },
        ],
      };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(201, body));

      const handler = getToolHandler(server, "create_endpoint");
      const result = await handler({ recipient: "ops@example.dev" });

      // Assert POST /api/forms was called (not /new).
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:8090/api/forms",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            Authorization: "Bearer test-key-32chars-test-key-32chars",
            "Content-Type": "application/json",
          }),
        }),
      );
      // And NOT /new.
      const calls = fetchMock.mock.calls.map((c: any) => c[0]);
      expect(calls).not.toContain("http://localhost:8090/new");

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent.form.id).toBe("f_owned123owned123");
      // Tool reply text should mention "owned endpoint".
      expect(result.content[0].text).toMatch(/owned endpoint/i);
    });

    it("OWNED mode: destinations[] array is forwarded verbatim in JSON body", async () => {
      vi.stubEnv("GOPIGEON_API_KEY", "test-key-32chars-test-key-32chars");
      const body = {
        ok: true,
        form: { id: "f_multidest123abcd", user_id: "u_test", name: "Multi" },
        destinations: [
          {
            id: "dst_1",
            form_id: "f_multidest123abcd",
            type: "managed-email",
            config: "enc:v1:...",
          },
        ],
      };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(201, body));

      const handler = getToolHandler(server, "create_endpoint");
      await handler({
        name: "Multi",
        destinations: [{ type: "managed-email", to: "a@e.dev" }],
      });

      // The body should contain destinations array verbatim.
      const fetchArgs = fetchMock.mock.calls[0][1] as { body: string };
      const sentBody = JSON.parse(fetchArgs.body);
      expect(sentBody.destinations).toEqual([{ type: "managed-email", to: "a@e.dev" }]);
      expect(sentBody.recipient).toBeUndefined();
      expect(sentBody.name).toBe("Multi");
    });

    it("ANONYMOUS mode (no API key): still POSTs /new — OWN-05 routing-side invariant", async () => {
      // Note: NO vi.stubEnv("GOPIGEON_API_KEY", ...) — leave it unset.
      vi.stubEnv("GOPIGEON_API_KEY", "");
      const body = {
        endpoint_url: "http://localhost:8090/f/f_anon123anon1234",
        form_id: "f_anon123anon1234",
        unclaimed: true,
        claim_note: "...",
      };
      fetchMock.mockResolvedValueOnce(makeJsonResponse(201, body));

      const handler = getToolHandler(server, "create_endpoint");
      const result = await handler({ recipient: "anon@example.dev" });

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:8090/new",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            "Content-Type": "application/x-www-form-urlencoded",
          }),
        }),
      );
      // No Authorization header on the anonymous path.
      const calls = fetchMock.mock.calls;
      const newCall = calls.find((c: any) => c[0] === "http://localhost:8090/new");
      expect(newCall?.[1]?.headers?.Authorization).toBeUndefined();

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent.form_id).toBe("f_anon123anon1234");
    });
  });

  describe("v1.4 OWN-04 — create_endpoint tool description drift guard", () => {
    it("description contains all five OWN-04 required elements", () => {
      // Pull the tool's description from the registered server.
      const tools =
        (server as any)._registeredTools ?? (server as any).registeredTools ?? {};
      const desc: string = tools["create_endpoint"]?.description ?? "";

      // (a) Two modes named.
      expect(desc).toMatch(/ANONYMOUS mode/);
      expect(desc).toMatch(/OWNED mode/);
      // (b) The GOPIGEON_API_KEY switch.
      expect(desc).toMatch(/GOPIGEON_API_KEY/);
      // (c) Lifecycle differences (claim / TTL / trial cap mentioned).
      expect(desc).toMatch(/claim/i);
      expect(desc).toMatch(/trial cap|TTL/i);
      // (d) The destinations array shape.
      expect(desc).toMatch(/destinations/);
      expect(desc).toMatch(
        /email\/managed-email\/slack\/discord\/webhook|email, managed-email, slack, discord, webhook/,
      );
      // (e) The 50-submissions/month free-tier cap (canonical string).
      expect(desc).toContain("50 submissions/month");
    });

    it("annotations declare idempotentHint: false (create is not idempotent)", () => {
      const tools =
        (server as any)._registeredTools ?? (server as any).registeredTools ?? {};
      const annotations = tools["create_endpoint"]?.annotations ?? {};
      expect(annotations.idempotentHint).toBe(false);
      // No readOnlyHint expected (create mutates).
      expect(annotations.readOnlyHint).toBeUndefined();
    });

    it("Zod inputSchema accepts optional destinations array", () => {
      // Zod schema introspection — verifying the new fields exist in the
      // registered schema. The SDK stores the wrapped ZodObject at
      // `inputSchema`; the per-field map lives at `inputSchema._def.shape()`
      // (Zod v3 ZodObject convention).
      const tools =
        (server as any)._registeredTools ?? (server as any).registeredTools ?? {};
      const schema = tools["create_endpoint"]?.inputSchema;
      const shape =
        typeof schema?._def?.shape === "function"
          ? schema._def.shape()
          : schema?.shape ?? {};
      expect(shape.destinations).toBeDefined();
      expect(shape.name).toBeDefined();
      expect(shape.allowed_origins).toBeDefined();
      expect(shape.redirect_url).toBeDefined();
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

  describe("v1.4 Phase 20 — destinations tools description + annotation drift guard", () => {
    // Helpers — get the registered tools dictionary from the McpServer instance.
    // Mirrors the Phase 19 OWN-04 drift guard pattern.
    function registeredTools(s: any): Record<string, any> {
      return s._registeredTools ?? s.registeredTools ?? {};
    }

    it("add_destination — description contains the 5 quality-bar elements + CC/BCC pattern note", () => {
      const tools = registeredTools(server);
      const desc: string = tools["add_destination"]?.description ?? "";
      // (1) Owned-mode signal
      expect(desc).toMatch(/OWNED|owned-endpoint only|owned endpoint/i);
      // (2) GOPIGEON_API_KEY mention
      expect(desc).toMatch(/GOPIGEON_API_KEY/);
      // (3) Failure modes with HTTP codes
      expect(desc).toMatch(/Failure modes/);
      expect(desc).toMatch(/40[0134]/);
      // (4) Idempotency note matching the annotation
      expect(desc).toMatch(/Idempotency.*NOT idempotent|not idempotent/i);
      // (5) CC/BCC N-destinations pattern note (DEST-06)
      expect(desc).toMatch(
        /N email destinations|Multi-recipient pattern|cc.*bcc.*not modeled|managed-email.*per recipient/i,
      );
      // Type vocabulary inline
      expect(desc).toMatch(
        /email.*managed-email.*slack.*discord.*webhook|email \/ managed-email \/ slack \/ discord \/ webhook/,
      );
      // Redaction note (since add_destination's response is redacted)
      expect(desc).toMatch(/<redacted>|redact/i);
    });

    it("add_destination — annotations: idempotentHint:false, NO readOnlyHint", () => {
      const tools = registeredTools(server);
      const annot = tools["add_destination"]?.annotations ?? {};
      expect(annot.idempotentHint).toBe(false);
      expect(annot.readOnlyHint).toBeUndefined();
    });

    it("list_destinations — description contains the 5 quality-bar elements + explicit redaction note", () => {
      const tools = registeredTools(server);
      const desc: string = tools["list_destinations"]?.description ?? "";
      expect(desc).toMatch(/OWNED|owned-endpoint only|owned endpoint/i);
      expect(desc).toMatch(/GOPIGEON_API_KEY/);
      expect(desc).toMatch(/Failure modes/);
      expect(desc).toMatch(/40[14]/);
      // Idempotency note matching annotations: list_destinations IS idempotent + read-only
      expect(desc).toMatch(
        /Idempotency.*yes|read-only and idempotent|read.only.*idempotent/i,
      );
      // Redaction note explicitly mentions the literal <redacted> string + the v1.4 redaction set
      expect(desc).toMatch(/<redacted>/);
      expect(desc).toMatch(/signing_secret|webhook_url|secrets/i);
      // WR-07: drift-guard for the real adapter key + email-adapter credentials.
      // The previous regex above matched only `webhook_url`/`signing_secret`, so a
      // description that omitted the real `secret` field (CR-01) and the email
      // credentials (CR-02) could still pass. These tighter assertions make the
      // post-CR-01/CR-02 redaction set fail-loud on drift.
      expect(desc).toMatch(/\bsecret\b/);
      expect(desc).toMatch(/X-Webhook-Secret/);
      expect(desc).toMatch(/api_key/);
      expect(desc).toMatch(/smtp_pass/);
      expect(desc).toMatch(/smtp_user/);
    });

    it("list_destinations — annotations: readOnlyHint:true AND idempotentHint:true", () => {
      const tools = registeredTools(server);
      const annot = tools["list_destinations"]?.annotations ?? {};
      expect(annot.readOnlyHint).toBe(true);
      expect(annot.idempotentHint).toBe(true);
    });

    it("remove_destination — description contains the 5 quality-bar elements + delivery semantics note", () => {
      const tools = registeredTools(server);
      const desc: string = tools["remove_destination"]?.description ?? "";
      expect(desc).toMatch(/OWNED|owned-endpoint only|owned endpoint/i);
      expect(desc).toMatch(/GOPIGEON_API_KEY/);
      expect(desc).toMatch(/Failure modes/);
      expect(desc).toMatch(/40[14]/);
      expect(desc).toMatch(
        /Idempotency.*effect-idempotent|effect.idempotent|idempotent/i,
      );
      // Delivery semantics — next submission, no in-flight cancellation
      expect(desc).toMatch(/next submission|NEXT submission|in-flight/i);
      // Already-gone 404 explanation
      expect(desc).toMatch(
        /already removed|already-gone|destination not found|already gone/i,
      );
    });

    it("remove_destination — annotations: idempotentHint:true, NO readOnlyHint", () => {
      const tools = registeredTools(server);
      const annot = tools["remove_destination"]?.annotations ?? {};
      expect(annot.idempotentHint).toBe(true);
      expect(annot.readOnlyHint).toBeUndefined();
    });

    it("create_endpoint — description contains the CC/BCC N-destinations pattern addendum (DEST-06)", () => {
      // The DEST-06 cross-tool consistency check: both add_destination and
      // create_endpoint must surface the N-destinations pattern so agents
      // reading either tool first encounter the same multi-recipient guidance.
      const tools = registeredTools(server);
      const desc: string = tools["create_endpoint"]?.description ?? "";
      expect(desc).toMatch(
        /N email destinations|Multi-recipient pattern|managed-email.*per recipient/i,
      );
      // Sibling-tools pointer should mention add_destination explicitly
      expect(desc).toMatch(/add_destination/);
    });
  });
});

describe("update_endpoint tool — Phase 21 UPD-01 drift guard", () => {
  // The drift guard reads the tools.ts source file directly (no live MCP
  // server) and asserts the description + annotations match what
  // CONTEXT.md UPD-01 locked. A future edit that renames the canonical
  // error message OR drops a quality-bar marker fails this gate.

  let src: string;

  beforeAll(() => {
    src = readFileSync(toolsTsPath, "utf8");
  });

  it("registers update_endpoint as a server.registerTool", () => {
    expect(src).toContain('"update_endpoint",');
    // The registration line must be inside a server.registerTool call —
    // grep for the registerTool call immediately preceding "update_endpoint".
    const idx = src.indexOf('"update_endpoint",');
    expect(idx).toBeGreaterThan(0);
    const before = src.slice(Math.max(0, idx - 200), idx);
    expect(before).toMatch(/server\.registerTool\(\s*$/);
  });

  it("annotates idempotentHint: true (UPD-01 contract)", () => {
    // Locate the update_endpoint registration block, scoped to the next ");"
    // (we assume the file's registerTool blocks close cleanly with "  );").
    const startIdx = src.indexOf('"update_endpoint",');
    const endIdx = src.indexOf("\n  );", startIdx);
    expect(startIdx).toBeGreaterThan(0);
    expect(endIdx).toBeGreaterThan(startIdx);
    const block = src.slice(startIdx, endIdx);
    expect(block).toContain("idempotentHint: true");
  });

  it("does NOT annotate readOnlyHint (update_endpoint is a mutation)", () => {
    const startIdx = src.indexOf('"update_endpoint",');
    const endIdx = src.indexOf("\n  );", startIdx);
    const block = src.slice(startIdx, endIdx);
    // Check for the annotation assignment `readOnlyHint:` (with colon), not the
    // comment string "No readOnlyHint" which legitimately appears in the block.
    expect(block).not.toMatch(/readOnlyHint\s*:/);
  });

  it("description carries the 5 quality-bar markers (CONTEXT.md UPD-01)", () => {
    const startIdx = src.indexOf('"update_endpoint",');
    const endIdx = src.indexOf("\n  );", startIdx);
    const block = src.slice(startIdx, endIdx);
    // 1. OWNED mode statement
    expect(block).toMatch(/OWNED|owned endpoint/);
    // 2. GOPIGEON_API_KEY
    expect(block).toContain("GOPIGEON_API_KEY");
    // 3. Failure modes
    expect(block).toContain("Failure modes");
    // 4. Idempotency
    expect(block).toMatch(/Idempotency|idempotent/);
    // 5. Patch-vs-replace semantics
    expect(block).toMatch(/only the supplied fields|omitted fields|Patch semantics/);
  });

  it("description enumerates all 4 update-mutable field names", () => {
    const startIdx = src.indexOf('"update_endpoint",');
    const endIdx = src.indexOf("\n  );", startIdx);
    const block = src.slice(startIdx, endIdx);
    expect(block).toContain("name");
    expect(block).toContain("redirect_url");
    expect(block).toContain("allowed_origins");
    expect(block).toContain("is_active");
  });

  it("description names the 401 + 404 failure codes", () => {
    const startIdx = src.indexOf('"update_endpoint",');
    const endIdx = src.indexOf("\n  );", startIdx);
    const block = src.slice(startIdx, endIdx);
    expect(block).toContain("401");
    expect(block).toContain("404");
  });

  it("description references the canonical empty-patch error message (drift-guard with client.ts)", () => {
    const startIdx = src.indexOf('"update_endpoint",');
    const endIdx = src.indexOf("\n  );", startIdx);
    const block = src.slice(startIdx, endIdx);
    expect(block).toContain("updateEndpoint requires at least one field in the patch");
  });

  it("tools.ts has exactly 21 server.registerTool calls (9 baseline + 3 Phase-20 + 1 Phase-21 + 1 update_destination + 7 outbound in 0.7.0)", () => {
    const matches = src.match(/server\.registerTool\(/g) ?? [];
    expect(matches.length).toBe(21);
  });
});

// WR-02r (Phase 21 iter-2 review): live-handler contract for the
// update_endpoint success message. The iter-1 WR-03 fix relaxed
// client.ts's empty-patch guard to allow patches like
// {name: undefined, is_active: false} through. JSON.stringify drops
// the undefined-valued key before the wire, so the backend only sees
// {is_active: false}. The success message must mirror that filter —
// reporting raw Object.keys(patch) would surface "name" as "patched"
// when nothing about name actually changed, breaking the agent's
// mental model and risking infinite retry loops.
describe("update_endpoint tool — WR-02r live-handler success-message filter", () => {
  let server: McpServer;
  let fetchMock: MockedFetch;

  beforeEach(() => {
    vi.stubEnv("GOPIGEON_BASE_URL", "http://localhost:8090");
    vi.stubEnv("GOPIGEON_API_KEY", "k_test_wr02r");
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    server = new McpServer({ name: "gopigeon-test-wr02r", version: "0.0.0" });
    registerAllTools(server);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("filters undefined-valued keys from the 'fields patched' message", async () => {
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(200, {
        ok: true,
        form: {
          id: "f_wr02r_demo01",
          user_id: "u_test",
          name: "unchanged",
          allowed_origins: "*",
          redirect_url: "",
          is_active: 0,
        },
      }),
    );
    const handler = getToolHandler(server, "update_endpoint");
    const result = await handler({
      endpoint_id: "f_wr02r_demo01",
      patch: { name: undefined, is_active: false },
    });

    expect(result.isError).toBeFalsy();
    const text = result.content?.[0]?.text ?? "";
    // is_active reached the wire — agent must see it as patched.
    expect(text).toContain("is_active");
    // name was {name: undefined} — JSON.stringify dropped it before the
    // wire. The success message must NOT claim name was patched.
    // Match the "fields patched: ..." sentence specifically (form.name
    // legitimately appears later in the "Post-update state" line).
    const fieldsLine = text.match(/fields patched: ([^.\n]*)\./)?.[1] ?? "";
    expect(fieldsLine).toContain("is_active");
    expect(fieldsLine).not.toContain("name");
  });
});

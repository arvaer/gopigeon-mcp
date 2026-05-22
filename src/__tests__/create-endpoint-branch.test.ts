import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAllTools } from "../tools.js";

// Phase 19 Plan 19-05 Task 2 — create_endpoint branches on hasApiKey().
// When GOPIGEON_API_KEY is SET → owned-create path (POST /api/forms with Bearer).
// When GOPIGEON_API_KEY is UNSET → anonymous path (POST /new, byte-identical to v1.3).

type MockedFetch = ReturnType<typeof vi.fn>;

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function getToolHandler(
  server: McpServer,
  name: string,
): (args: any) => Promise<any> {
  const tools =
    (server as any)._registeredTools ?? (server as any).registeredTools ?? {};
  const t = tools[name];
  if (!t) throw new Error(`tool ${name} not registered`);
  return t.callback ?? t.handler ?? t;
}

describe("create_endpoint branch on hasApiKey (Phase 19 OWN-01)", () => {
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

  // -------------------------------------------------------------------------
  // ANONYMOUS branch (no API key) — OWN-05 routing-side invariant.
  // -------------------------------------------------------------------------

  it("[ANON] with no GOPIGEON_API_KEY, posts to /new (byte-identical to v1.3)", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "");
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(201, {
        endpoint_url: "http://localhost:8090/f/f_anon",
        form_id: "f_anon",
        unclaimed: true,
        claim_note: "First submission will claim",
      }),
    );
    const handler = getToolHandler(server, "create_endpoint");
    const result = await handler({ recipient: "u@valid-domain.test" });

    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:8090/new");
    expect(opts.method).toBe("POST");
    expect(opts.headers["Content-Type"]).toBe(
      "application/x-www-form-urlencoded",
    );
    // No Authorization header on the anonymous path.
    expect(opts.headers["Authorization"]).toBeUndefined();
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.form_id).toBe("f_anon");
  });

  it("[ANON] with no API key AND no recipient, returns isError with clear hint", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "");
    const handler = getToolHandler(server, "create_endpoint");
    const result = await handler({});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/recipient is required/i);
    expect(result.content[0].text).toMatch(/GOPIGEON_API_KEY/);
  });

  // -------------------------------------------------------------------------
  // OWNED branch (API key set) — OWN-01 routing + OWN-02 body shape.
  // -------------------------------------------------------------------------

  it("[OWNED] with API key + recipient, calls POST /api/forms with Bearer + JSON body", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-owned-456");
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(201, {
        ok: true,
        form: { id: "f_owned_a", user_id: "u_1", name: "Owned endpoint for u@e.dev" },
        destinations: [
          { id: "d_1", form_id: "f_owned_a", type: "managed-email", config: "enc:v1:..." },
        ],
      }),
    );
    const handler = getToolHandler(server, "create_endpoint");
    const result = await handler({ recipient: "u@e.dev" });

    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:8090/api/forms");
    expect(opts.method).toBe("POST");
    expect(opts.headers["Content-Type"]).toBe("application/json");
    expect(opts.headers["Authorization"]).toBe("Bearer tk-owned-456");
    const body = JSON.parse(opts.body as string);
    // Auto-derived name when not supplied (DX parity with anonymous auto-naming).
    expect(body.name).toBe("Owned endpoint for u@e.dev");
    expect(body.recipient).toBe("u@e.dev");
    expect(body.destinations).toBeUndefined();
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.form.id).toBe("f_owned_a");
  });

  it("[OWNED] with API key + destinations[], sends destinations array, omits recipient, uses fallback name", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-owned-456");
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(201, {
        ok: true,
        form: { id: "f_owned_b", user_id: "u_1", name: "Owned endpoint (multi-destination)" },
        destinations: [
          { id: "d_2", form_id: "f_owned_b", type: "webhook", config: "enc:v1:..." },
        ],
      }),
    );
    const handler = getToolHandler(server, "create_endpoint");
    const result = await handler({
      destinations: [{ type: "webhook", url: "https://h.dev" }],
    });

    const [, opts] = fetchMock.mock.calls[0];
    const body = JSON.parse(opts.body as string);
    expect(body.name).toBe("Owned endpoint (multi-destination)");
    expect(body.recipient).toBeUndefined();
    expect(body.destinations).toEqual([{ type: "webhook", url: "https://h.dev" }]);
    expect(result.isError).toBeFalsy();
  });

  it("[OWNED] respects explicit name + allowed_origins + redirect_url forwarding", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-owned-456");
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(201, {
        ok: true,
        form: { id: "f_owned_c", user_id: "u_1", name: "API webhook" },
        destinations: [],
      }),
    );
    const handler = getToolHandler(server, "create_endpoint");
    await handler({
      name: "API webhook",
      recipient: "u@e.dev",
      allowed_origins: "https://app.example.com",
      redirect_url: "https://app.example.com/thanks",
    });
    const [, opts] = fetchMock.mock.calls[0];
    const body = JSON.parse(opts.body as string);
    expect(body.name).toBe("API webhook");
    expect(body.recipient).toBe("u@e.dev");
    expect(body.allowed_origins).toBe("https://app.example.com");
    expect(body.redirect_url).toBe("https://app.example.com/thanks");
  });

  it("[OWNED] surfaces backend 400 (recipient+destinations conflict) as isError", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-owned-456");
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(400, {
        error: "specify recipient OR destinations, not both",
      }),
    );
    const handler = getToolHandler(server, "create_endpoint");
    const result = await handler({
      recipient: "u@e.dev",
      destinations: [{ type: "webhook", url: "https://h.dev" }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("specify recipient OR destinations");
  });

  // -------------------------------------------------------------------------
  // Description quality bar (OWN-04) — drift-guard on the canonical strings.
  // -------------------------------------------------------------------------

  it("[OWN-04] tool description contains all five required elements", () => {
    const tools = (server as any)._registeredTools ?? {};
    const t = tools["create_endpoint"];
    const desc: string = t.description ?? t.tool?.description ?? "";
    // (1) Two modes named explicitly.
    expect(desc).toMatch(/ANONYMOUS mode/);
    expect(desc).toMatch(/OWNED mode/);
    // (2) The GOPIGEON_API_KEY switch condition.
    expect(desc).toMatch(/GOPIGEON_API_KEY/);
    // (3) Lifecycle differences (claim email / trial cap apply only to anonymous).
    expect(desc).toMatch(/trial cap/);
    // (4) The destinations array shape (typed) + the 5 destination types.
    expect(desc).toMatch(/destinations/);
    expect(desc).toMatch(/email\/managed-email\/slack\/discord\/webhook|managed-email/);
    // (5) The 50-submissions/month canonical string.
    expect(desc).toMatch(/50 submissions\/month/);
  });

  it("[OWN-04] tool annotations include idempotentHint: false (no readOnlyHint)", () => {
    const tools = (server as any)._registeredTools ?? {};
    const t = tools["create_endpoint"];
    const annotations =
      t.annotations ?? t.tool?.annotations ?? t._meta?.annotations ?? {};
    expect(annotations.idempotentHint).toBe(false);
    expect(annotations.readOnlyHint).toBeUndefined();
  });
});

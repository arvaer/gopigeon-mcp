import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAllTools } from "../tools.js";

// telemetry-endpoints PRD — MCP surface for the telemetry endpoint kind
// (Tier 2), the Idempotency-Key contract (Tier 3), and the `since` incremental
// cursor (Tier 1 / Problem 6).
//
// Two things are asserted here that nothing else covers:
//   1. WIRE SHAPE — `kind` reaches POST /api/forms, and `since` reaches the
//      submissions query string. A description that promises a parameter the
//      client never sends is worse than no parameter at all.
//   2. TOOL DESCRIPTIONS — these are the only documentation an agent ever
//      reads. They are a doc surface like /docs or /llms.txt and drift the
//      same way, so the canonical numbers are grepped here exactly as the
//      frontend drift guards grep /pricing.

type MockedFetch = ReturnType<typeof vi.fn>;

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function getTool(server: McpServer, name: string): any {
  const tools =
    (server as any)._registeredTools ?? (server as any).registeredTools ?? {};
  const t = tools[name];
  if (!t) throw new Error(`tool ${name} not registered`);
  return t;
}

function getToolHandler(
  server: McpServer,
  name: string,
): (args: any) => Promise<any> {
  const t = getTool(server, name);
  return t.callback ?? t.handler ?? t;
}

describe("create_endpoint — telemetry kind (Tier 2)", () => {
  let server: McpServer;
  let fetchMock: MockedFetch;

  beforeEach(() => {
    vi.stubEnv("GOPIGEON_BASE_URL", "http://localhost:8090");
    vi.stubEnv("GOPIGEON_API_KEY", "gk_test");
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    server = new McpServer({ name: "gopigeon-test", version: "0.0.0" });
    registerAllTools(server);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("sends kind:'telemetry' in the POST /api/forms body", async () => {
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(201, {
        ok: true,
        form: { id: "f_telem", kind: "telemetry" },
        destinations: [],
      }),
    );
    const handler = getToolHandler(server, "create_endpoint");
    await handler({ name: "Site events", kind: "telemetry" });

    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:8090/api/forms");
    const body = JSON.parse(opts.body);
    expect(body.kind).toBe("telemetry");
    // Telemetry endpoints have no destinations by construction — the client
    // must not invent one from the auto-naming path.
    expect(body.recipient).toBeUndefined();
    expect(body.destinations).toBeUndefined();
  });

  it("omits `kind` entirely when not supplied (no behaviour change for form endpoints)", async () => {
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(201, {
        ok: true,
        form: { id: "f_lead" },
        destinations: [{ id: "d_1" }],
      }),
    );
    const handler = getToolHandler(server, "create_endpoint");
    await handler({ name: "Contact", recipient: "ops@valid-domain.test" });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect("kind" in body).toBe(false);
    expect(body.recipient).toBe("ops@valid-domain.test");
  });

  it("auto-names a telemetry endpoint without inventing a recipient", async () => {
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(201, {
        ok: true,
        form: { id: "f_telem", kind: "telemetry" },
        destinations: [],
      }),
    );
    const handler = getToolHandler(server, "create_endpoint");
    await handler({ kind: "telemetry" });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.name).toBe("Telemetry endpoint");
    expect(body.name).not.toContain("undefined");
  });

  it("summarises a telemetry create with the telemetry quota, not the form quota", async () => {
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(201, {
        ok: true,
        form: { id: "f_telem", kind: "telemetry" },
        destinations: [],
      }),
    );
    const handler = getToolHandler(server, "create_endpoint");
    const result = await handler({ name: "Site events", kind: "telemetry" });
    const text = result.content[0].text;

    expect(text).toContain("5,000 events/month");
    // The form-endpoint promise must NOT appear — telemetry has no
    // auto-enqueue and a different allowance.
    expect(text).not.toContain("50 submissions/month");
    expect(text).not.toContain("auto-enqueue");
  });

  it("surfaces the backend 400 when destinations are combined with telemetry", async () => {
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(400, {
        error: "telemetry endpoints cannot have destinations",
      }),
    );
    const handler = getToolHandler(server, "create_endpoint");
    const result = await handler({
      name: "Bad",
      kind: "telemetry",
      recipient: "ops@valid-domain.test",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("cannot have destinations");
  });
});

describe("get_submissions — since cursor (Tier 1 / Problem 6)", () => {
  let server: McpServer;
  let fetchMock: MockedFetch;

  beforeEach(() => {
    vi.stubEnv("GOPIGEON_BASE_URL", "http://localhost:8090");
    vi.stubEnv("GOPIGEON_API_KEY", "gk_test");
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    server = new McpServer({ name: "gopigeon-test", version: "0.0.0" });
    registerAllTools(server);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("puts `since` on the query string", async () => {
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(200, {
        submissions: [],
        pagination: { page: 1, per_page: 20, total: 0, total_pages: 0 },
        next_since: "2026-08-02T18:43:00Z",
      }),
    );
    const handler = getToolHandler(server, "get_submissions");
    await handler({ form_id: "f_x", since: "2026-08-01T00:00:00Z" });

    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain("since=2026-08-01T00%3A00%3A00Z");
  });

  it("omits `since` when not supplied (paginated mode unchanged)", async () => {
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(200, {
        submissions: [],
        pagination: { page: 1, per_page: 20, total: 0, total_pages: 0 },
      }),
    );
    const handler = getToolHandler(server, "get_submissions");
    await handler({ form_id: "f_x" });

    expect(fetchMock.mock.calls[0][0] as string).not.toContain("since=");
  });

  it("tells the agent what to pass back next, rather than a misleading page count", async () => {
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(200, {
        submissions: [{ id: "sub_1" }],
        pagination: { page: 1, per_page: 20, total: 1, total_pages: 1 },
        next_since: "2026-08-02T18:43:00Z",
      }),
    );
    const handler = getToolHandler(server, "get_submissions");
    const result = await handler({
      form_id: "f_x",
      since: "2026-08-01T00:00:00Z",
    });
    const text = result.content[0].text;

    expect(text).toContain("since=2026-08-02T18:43:00Z");
    expect(text).not.toContain("Page 1/1");
  });

  it("keeps the page framing when NOT using the cursor", async () => {
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(200, {
        submissions: [{ id: "sub_1" }],
        pagination: { page: 1, per_page: 20, total: 1, total_pages: 1 },
      }),
    );
    const handler = getToolHandler(server, "get_submissions");
    const result = await handler({ form_id: "f_x" });

    expect(result.content[0].text).toContain("Page 1/1");
  });
});

describe("tool descriptions are a doc surface — drift guard", () => {
  let server: McpServer;

  beforeEach(() => {
    server = new McpServer({ name: "gopigeon-test", version: "0.0.0" });
    registerAllTools(server);
  });

  it("create_endpoint documents the canonical telemetry allowances", () => {
    const d = getTool(server, "create_endpoint").description as string;
    expect(d).toContain("5,000 events/month");
    expect(d).toContain("100,000");
    expect(d).toContain("7 days");
    expect(d).toContain("30 days");
  });

  it("create_endpoint states the counters are separate — the PRD's whole thesis", () => {
    const d = getTool(server, "create_endpoint").description as string;
    expect(d).toContain("SEPARATE COUNTER");
    expect(d).toContain("submissions_per_month");
  });

  it("create_endpoint does not promise auto-enqueue for telemetry", () => {
    const d = getTool(server, "create_endpoint").description as string;
    expect(d).toContain("queued=false");
    expect(d).toContain("NO auto-enqueue");
  });

  it("create_endpoint warns that kind is fixed at creation", () => {
    const d = getTool(server, "create_endpoint").description as string;
    expect(d).toMatch(/FIXED AT CREATION/i);
  });

  it("add_destination warns that telemetry endpoints refuse destinations", () => {
    const d = getTool(server, "add_destination").description as string;
    expect(d).toMatch(/telemetry/i);
    expect(d).toContain("400");
  });

  it("get_submissions documents the cursor and data_parsed", () => {
    const d = getTool(server, "get_submissions").description as string;
    expect(d).toContain("next_since");
    expect(d).toContain("data_parsed");
    expect(d).toContain("updated_at");
  });
});

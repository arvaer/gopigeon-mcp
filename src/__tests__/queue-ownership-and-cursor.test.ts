import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAllTools } from "../tools.js";

// 0.6.0 — owned queue creation, cursor resume on pull, idempotent
// remove_destination, and the handshake version.

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function handler(server: McpServer, name: string): (args: any) => Promise<any> {
  const tools =
    (server as any)._registeredTools ?? (server as any).registeredTools ?? {};
  const t = tools[name];
  if (!t) throw new Error(`tool ${name} not registered`);
  return t.callback ?? t.handler ?? t;
}

describe("queue ownership, cursor resume and idempotent removal", () => {
  let server: McpServer;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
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

  const created = (owned: boolean) => ({
    queue_id: "q_aaaaaaaaaaaaaaaa",
    queue_api_key: "qk_x",
    owned,
    consumers: ["me"],
    allowed_origins: "*",
    publish_url: "p",
    pull_url: "u",
  });

  it("create_queue sends the account key and reports an owned queue", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "acct-key");
    fetchMock.mockResolvedValueOnce(json(201, created(true)));
    const res = await handler(server, "create_queue")({ consumers: ["me"] });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:8090/q/create");
    expect(init.headers.Authorization).toBe("Bearer acct-key");
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toMatch(/owned by your account/);
  });

  it("create_queue without an account key sends no Authorization header", async () => {
    fetchMock.mockResolvedValueOnce(json(201, created(false)));
    const res = await handler(server, "create_queue")({ consumers: ["me"] });
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers.Authorization).toBeUndefined();
    expect(res.content[0].text).toMatch(/anonymous/);
  });

  it("pull_queue omits cursor when none is given", async () => {
    vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "qk_x");
    fetchMock.mockResolvedValueOnce(
      json(200, { messages: [], cursor: 4, next_cursor: 4, has_more: false, next_url: "n" }),
    );
    const res = await handler(server, "pull_queue")({
      queue_id: "q_aaaaaaaaaaaaaaaa",
      consumer_id: "me",
    });
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.searchParams.has("cursor")).toBe(false);
    expect(url.searchParams.get("consumer_id")).toBe("me");
    expect(res.content[0].text).toMatch(/has_more=false/);
  });

  it("pull_queue passes an explicit cursor, including 0", async () => {
    vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "qk_x");
    fetchMock.mockResolvedValueOnce(
      json(200, { messages: [], cursor: 0, next_cursor: 0, has_more: false, next_url: "n" }),
    );
    await handler(server, "pull_queue")({
      queue_id: "q_aaaaaaaaaaaaaaaa",
      consumer_id: "me",
      cursor: 0,
    });
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.searchParams.get("cursor")).toBe("0");
  });

  it("pull_queue prints has_more=false for an older backend's []", async () => {
    vi.stubEnv("GOPIGEON_QUEUE_API_KEY", "qk_x");
    fetchMock.mockResolvedValueOnce(
      json(200, { messages: [], next_cursor: 0, has_more: [], next_url: "n" }),
    );
    const res = await handler(server, "pull_queue")({
      queue_id: "q_aaaaaaaaaaaaaaaa",
      consumer_id: "me",
    });
    expect(res.content[0].text).toMatch(/has_more=false$/);
  });

  it("remove_destination treats a repeat call as already removed, not an error", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "acct-key");
    fetchMock.mockResolvedValueOnce(json(404, { error: "destination not found" }));
    const res = await handler(server, "remove_destination")({
      endpoint_id: "f_aaaaaaaaaaaaaaaa",
      destination_id: "d_1",
    });
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toEqual({ ok: true, already_removed: true });
  });

  it("remove_destination still errors when the endpoint is unknown", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "acct-key");
    fetchMock.mockResolvedValueOnce(json(404, { error: "form not found" }));
    const res = await handler(server, "remove_destination")({
      endpoint_id: "f_aaaaaaaaaaaaaaaa",
      destination_id: "d_1",
    });
    expect(res.isError).toBe(true);
  });

  it("index.ts takes the handshake version from package.json", () => {
    const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect(src).toMatch(/\.\.\/package\.json/);
    expect(src).not.toMatch(/version: "\d/);
  });
});

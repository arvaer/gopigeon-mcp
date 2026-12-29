import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { client, USER_AGENT } from "../client.js";

// The API records how an anonymous endpoint was created (forms.created_via)
// from the User-Agent, so every request must name this package and version.
const { version } = createRequire(import.meta.url)("../../package.json") as {
  version: string;
};

describe("client User-Agent", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("is gopigeon-mcp/<package version>", () => {
    expect(USER_AGENT).toBe(`gopigeon-mcp/${version}`);
    expect(USER_AGENT).toMatch(/^gopigeon-mcp\/\d+\.\d+\.\d+/);
  });

  it("is sent on POST /new", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ form_id: "f_x", endpoint_url: "https://api.gopigeon.dev/f/f_x" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await client.postNew("owner@example.com");
    const [url, opts] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/new$/);
    expect(opts.headers["User-Agent"]).toBe(USER_AGENT);
  });
});

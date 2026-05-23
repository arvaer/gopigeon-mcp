import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { client, GopigeonError } from "../client.js";

// Phase 20 Plan 20-04 + 20-06 — client.removeDestination contract tests.
// Exercises the new DELETE /api/forms/:id/destinations/:dest_id surface (Plan 20-04).
// Two distinct 404 cases are covered:
//   - 404 "destination not found"  (already-gone — idempotent retry-safe)
//   - 404 "not found"              (cross-user — form-belongs-to-user-p guard)

type MockedFetch = ReturnType<typeof vi.fn>;

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("client.removeDestination (Phase 20 DEST-04)", () => {
  let fetchMock: MockedFetch;

  beforeEach(() => {
    vi.stubEnv("GOPIGEON_BASE_URL", "http://localhost:8090");
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("DELETEs /api/forms/:id/destinations/:dest_id with Bearer auth", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-rm-32chars-tk-rm-32chars-32xxx");
    fetchMock.mockResolvedValueOnce(makeJsonResponse(200, { ok: true }));

    const result = await client.removeDestination("f_abc1", "dst_xyz9");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "http://localhost:8090/api/forms/f_abc1/destinations/dst_xyz9",
    );
    expect(opts.method).toBe("DELETE");
    expect(opts.headers.Authorization).toBe(
      "Bearer tk-rm-32chars-tk-rm-32chars-32xxx",
    );
    expect(result.ok).toBe(true);
  });

  it("throws GopigeonError BEFORE any HTTP call when GOPIGEON_API_KEY is unset", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "");
    await expect(
      client.removeDestination("f_abc1", "dst_xyz9"),
    ).rejects.toThrow(/GOPIGEON_API_KEY not set/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces 404 'destination not found' (already-gone) as GopigeonError(404, ..., 'destination not found')", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-gone-test");
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(404, { error: "destination not found" }),
    );
    await expect(
      client.removeDestination("f_abc1", "dst_alreadygone"),
    ).rejects.toMatchObject({
      status: 404,
      message: "destination not found",
    });
  });

  it("surfaces 404 'not found' (cross-user form-belongs-to-user-p guard) as GopigeonError(404, ..., 'not found')", async () => {
    // Cross-user 404 has a different error message than already-gone 404 —
    // both are 404 status but agents can distinguish via the message.
    vi.stubEnv("GOPIGEON_API_KEY", "tk-crossuser-rm");
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(404, { error: "not found" }),
    );
    await expect(
      client.removeDestination("f_someoneelses", "dst_anything"),
    ).rejects.toMatchObject({
      status: 404,
      message: "not found",
    });
  });

  it("URL-encodes BOTH formId and destId path segments (defense against path-injection)", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-encode-rm");
    fetchMock.mockResolvedValueOnce(makeJsonResponse(200, { ok: true }));
    await client.removeDestination("f_abc/../etc", "dst_xyz/../passwd");
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "http://localhost:8090/api/forms/f_abc%2F..%2Fetc/destinations/dst_xyz%2F..%2Fpasswd",
    );
  });
});

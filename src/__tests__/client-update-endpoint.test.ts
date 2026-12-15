/**
 * Phase 21 Plan 21-04 — vitest cases for client.updateEndpoint (UPD-01).
 *
 * Covers:
 *   1.  URL shape — PUT /api/forms/:id with encodeURIComponent on the form_id.
 *   2.  Bearer auth — Authorization header sourced from GOPIGEON_API_KEY env.
 *   3.  JSON body — Content-Type: application/json + JSON.stringify(patch).
 *   4.  False-value survival — {is_active: false} reaches the wire intact
 *       (load-bearing; a regression here would mask Plan 21-01's backend fix).
 *   5.  Empty-string survival — {redirect_url: ""} reaches the wire intact
 *       (absent-key sentinel pattern depends on this).
 *   6.  Empty-patch rejection — client-side throw before any fetch call.
 *   7.  Missing-api-key rejection — client-side throw before any fetch call.
 *   8.  Backend error surfacing — 404, 401 turn into GopigeonError with the
 *       expected .status and .message.
 *
 * Mirrors the Phase 20 client-add-destination.test.ts structure exactly.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { client, GopigeonError } from "../client.js";

const FORM_ID = "f_abc123def456";
const BASE_URL = "https://api.gopigeon.dev";

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubEnv("GOPIGEON_API_KEY", "k_test123");
  vi.stubEnv("GOPIGEON_BASE_URL", BASE_URL);
  global.fetch = fetchMock as unknown as typeof fetch;
  fetchMock.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Default mock response for the happy path. */
function mockOk(formOverrides: Record<string, unknown> = {}): void {
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    statusText: "OK",
    text: () =>
      Promise.resolve(
        JSON.stringify({
          ok: true,
          form: {
            id: FORM_ID,
            user_id: "u_test",
            name: "default",
            allowed_origins: "*",
            redirect_url: "",
            is_active: 1,
            ...formOverrides,
          },
        }),
      ),
  });
}

describe("client.updateEndpoint — Phase 21 UPD-01", () => {
  it("sends PUT /api/forms/:id with bearer auth + JSON body for a single-field patch", async () => {
    mockOk({ name: "X" });
    const result = await client.updateEndpoint(FORM_ID, { name: "X" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE_URL}/api/forms/${FORM_ID}`);
    expect(opts.method).toBe("PUT");
    expect(opts.headers["Authorization"]).toBe("Bearer k_test123");
    expect(opts.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(opts.body as string)).toEqual({ name: "X" });
    expect(result.ok).toBe(true);
    expect(result.form.name).toBe("X");
  });

  it("URL-encodes the form_id path segment (defense against path injection)", async () => {
    mockOk();
    await client.updateEndpoint("f_abc/../etc", { name: "X" });
    const [url] = fetchMock.mock.calls[0];
    // encodeURIComponent('/') => '%2F'; encodeURIComponent('.') is a no-op (RFC 3986 unreserved).
    expect(url as string).toContain("f_abc%2F..%2Fetc");
    expect(url as string).not.toContain("f_abc/../etc"); // raw form does NOT appear
  });

  it("[LOAD-BEARING] sends is_active: false intact on the wire (UPD-01 false-value survival)", async () => {
    mockOk({ is_active: 0 });
    await client.updateEndpoint(FORM_ID, { is_active: false });
    const [, opts] = fetchMock.mock.calls[0];
    const body = JSON.parse(opts.body as string);
    expect(body).toEqual({ is_active: false });
    expect(body.is_active).toBe(false); // distinct from undefined or null
    expect("is_active" in body).toBe(true); // the key is PRESENT in the body
  });

  it("sends redirect_url: '' intact on the wire (empty-string survival)", async () => {
    mockOk({ redirect_url: "" });
    await client.updateEndpoint(FORM_ID, { redirect_url: "" });
    const [, opts] = fetchMock.mock.calls[0];
    const body = JSON.parse(opts.body as string);
    expect(body).toEqual({ redirect_url: "" });
    expect("redirect_url" in body).toBe(true);
  });

  it("[LOAD-BEARING] rejects empty patches client-side with the canonical message + zero fetch calls", async () => {
    await expect(client.updateEndpoint(FORM_ID, {})).rejects.toThrow(
      /updateEndpoint requires at least one field in the patch/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws GopigeonError(0, ..., 'GOPIGEON_API_KEY not set') when the env var is empty + zero fetch calls", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "");
    await expect(client.updateEndpoint(FORM_ID, { name: "X" })).rejects.toThrow(
      /GOPIGEON_API_KEY not set/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces backend 404 (cross-user) as GopigeonError with status 404 + 'not found' message", async () => {
    // WR-05 (Phase 21 review): use vitest's rejects matcher instead of
    // try/catch + expect.fail. The old pattern caught the AssertionError
    // thrown by expect.fail in the same catch block, masking the
    // 'should have thrown' diagnostic with a confusing
    // 'expected AssertionError to be instance of GopigeonError'.
    fetchMock.mockResolvedValue({
      ok: false,
      status: 404,
      statusText: "Not Found",
      text: () => Promise.resolve(JSON.stringify({ error: "not found" })),
    });
    const result = client.updateEndpoint(FORM_ID, { name: "X" });
    await expect(result).rejects.toBeInstanceOf(GopigeonError);
    await expect(result).rejects.toMatchObject({
      status: 404,
      message: expect.stringMatching(/not found/),
    });
  });

  it("surfaces backend 401 as GopigeonError with status 401 + 'unauthorized' message", async () => {
    // WR-05 (Phase 21 review): see note above on rejects-matcher idiom.
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      text: () => Promise.resolve(JSON.stringify({ error: "unauthorized" })),
    });
    const result = client.updateEndpoint(FORM_ID, { name: "X" });
    await expect(result).rejects.toBeInstanceOf(GopigeonError);
    await expect(result).rejects.toMatchObject({
      status: 401,
      message: expect.stringMatching(/unauthorized/),
    });
  });

  it("supports multi-field patches — all values survive serialization", async () => {
    mockOk({ name: "X", is_active: 0, redirect_url: "" });
    await client.updateEndpoint(FORM_ID, {
      name: "X",
      is_active: false,
      redirect_url: "",
    });
    const [, opts] = fetchMock.mock.calls[0];
    const body = JSON.parse(opts.body as string);
    expect(body).toEqual({ name: "X", is_active: false, redirect_url: "" });
    expect(Object.keys(body)).toHaveLength(3);
  });

  it("unwraps the response as UpdateEndpointResult with .ok + .form (typed FormRow)", async () => {
    mockOk({ name: "X", is_active: 0 });
    const result = await client.updateEndpoint(FORM_ID, {
      name: "X",
      is_active: false,
    });
    expect(result.ok).toBe(true);
    expect(result.form.id).toBe(FORM_ID);
    expect(result.form.name).toBe("X");
    expect(result.form.is_active).toBe(0); // the API returns is_active as the integer 0 or 1
  });
});

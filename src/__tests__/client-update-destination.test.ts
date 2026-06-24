/**
 * vitest cases for client.updateDestination (PATCH /api/forms/:id/destinations/:did).
 *
 * Covers:
 *   1.  URL shape — PATCH with encodeURIComponent on both form_id and dest_id.
 *   2.  Bearer auth — Authorization header sourced from GOPIGEON_API_KEY env.
 *   3.  JSON body — Content-Type: application/json + JSON.stringify(patch).
 *   4.  is_active boolean -> 1/0 normalization on the wire (the destinations
 *       table is a non-null SMALLINT with no backend boolean coercion).
 *   5.  is_active numeric pass-through (1/0 sent verbatim).
 *   6.  config object reaches the wire intact.
 *   7.  Empty-patch rejection — client-side throw before any fetch call.
 *   8.  Missing-api-key rejection — client-side throw before any fetch call.
 *   9.  Backend error surfacing — 404, 400 turn into GopigeonError with the
 *       expected .status and .message.
 *
 * Mirrors client-update-endpoint.test.ts structure.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { client, GopigeonError } from "../client.js";

const FORM_ID = "f_abc123def456";
const DEST_ID = "dst_xyz789";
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
function mockOk(destOverrides: Record<string, unknown> = {}): void {
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    statusText: "OK",
    text: () =>
      Promise.resolve(
        JSON.stringify({
          ok: true,
          destination: {
            id: DEST_ID,
            form_id: FORM_ID,
            type: "managed-email",
            config: '{"to":"you@example.com"}',
            is_active: 1,
            ...destOverrides,
          },
        }),
      ),
  });
}

describe("client.updateDestination", () => {
  it("sends PATCH /api/forms/:id/destinations/:did with bearer auth + JSON body", async () => {
    mockOk({ config: '{"to":"new@example.com"}' });
    const result = await client.updateDestination(FORM_ID, DEST_ID, {
      config: { to: "new@example.com" },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE_URL}/api/forms/${FORM_ID}/destinations/${DEST_ID}`);
    expect(opts.method).toBe("PATCH");
    expect(opts.headers["Authorization"]).toBe("Bearer k_test123");
    expect(opts.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(opts.body as string)).toEqual({
      config: { to: "new@example.com" },
    });
    expect(result.ok).toBe(true);
    expect(result.destination.id).toBe(DEST_ID);
  });

  it("URL-encodes both path segments (defense against path injection)", async () => {
    mockOk();
    await client.updateDestination("f_a/../b", "dst_c/../d", {
      is_active: 1,
    });
    const [url] = fetchMock.mock.calls[0];
    expect(url as string).toContain("f_a%2F..%2Fb");
    expect(url as string).toContain("dst_c%2F..%2Fd");
    expect(url as string).not.toContain("f_a/../b");
  });

  it("normalizes is_active: false -> 0 on the wire", async () => {
    mockOk({ is_active: 0 });
    await client.updateDestination(FORM_ID, DEST_ID, { is_active: false });
    const [, opts] = fetchMock.mock.calls[0];
    const body = JSON.parse(opts.body as string);
    expect(body.is_active).toBe(0);
  });

  it("normalizes is_active: true -> 1 on the wire", async () => {
    mockOk({ is_active: 1 });
    await client.updateDestination(FORM_ID, DEST_ID, { is_active: true });
    const [, opts] = fetchMock.mock.calls[0];
    const body = JSON.parse(opts.body as string);
    expect(body.is_active).toBe(1);
  });

  it("passes a numeric is_active through verbatim (0 stays 0)", async () => {
    mockOk({ is_active: 0 });
    await client.updateDestination(FORM_ID, DEST_ID, { is_active: 0 });
    const [, opts] = fetchMock.mock.calls[0];
    const body = JSON.parse(opts.body as string);
    expect(body.is_active).toBe(0);
    expect("is_active" in body).toBe(true);
  });

  it("rejects empty patches client-side with the canonical message + zero fetch calls", async () => {
    await expect(
      client.updateDestination(FORM_ID, DEST_ID, {}),
    ).rejects.toThrow(/updateDestination requires at least one field/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws when GOPIGEON_API_KEY is empty + zero fetch calls", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "");
    await expect(
      client.updateDestination(FORM_ID, DEST_ID, { is_active: 1 }),
    ).rejects.toThrow(/GOPIGEON_API_KEY not set/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces backend 404 (destination not found) as GopigeonError status 404", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 404,
      statusText: "Not Found",
      text: () =>
        Promise.resolve(JSON.stringify({ error: "destination not found" })),
    });
    const result = client.updateDestination(FORM_ID, DEST_ID, {
      is_active: 0,
    });
    await expect(result).rejects.toBeInstanceOf(GopigeonError);
    await expect(result).rejects.toMatchObject({
      status: 404,
      message: expect.stringMatching(/destination not found/),
    });
  });

  it("surfaces backend 400 (cc/bcc rejection) as GopigeonError status 400", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      text: () =>
        Promise.resolve(
          JSON.stringify({ error: "cc/bcc not supported", _help: "use N destinations" }),
        ),
    });
    const result = client.updateDestination(FORM_ID, DEST_ID, {
      config: { to: "a@b.com", cc: "c@d.com" },
    });
    await expect(result).rejects.toBeInstanceOf(GopigeonError);
    await expect(result).rejects.toMatchObject({ status: 400 });
  });

  it("unwraps the response as UpdateDestinationResult with .ok + .destination", async () => {
    mockOk({ type: "webhook", is_active: 0 });
    const result = await client.updateDestination(FORM_ID, DEST_ID, {
      is_active: false,
    });
    expect(result.ok).toBe(true);
    expect(result.destination.id).toBe(DEST_ID);
    expect(result.destination.type).toBe("webhook");
    expect(result.destination.is_active).toBe(0);
  });
});

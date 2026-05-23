import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { client, GopigeonError } from "../client.js";

// Phase 20 Plan 20-04 + 20-06 — client.addDestination contract tests.
// Exercises the new POST /api/forms/:id/destinations write surface (Plan 20-04),
// including the DEST-06 cc/bcc rejection contract (Plan 20-03) surfacing through
// the typed client as GopigeonError(400, ..., "cc/bcc not supported — use N
// email destinations instead").

type MockedFetch = ReturnType<typeof vi.fn>;

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("client.addDestination (Phase 20 DEST-02 / DEST-06)", () => {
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

  it("POSTs /api/forms/:id/destinations with Bearer auth + JSON body {type, config}", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-add-32chars-tk-add-32chars-32x");
    const backendResponse = {
      ok: true,
      destination: {
        id: "dst_new1",
        form_id: "f_abc1",
        type: "managed-email",
        config: '{"to":"u@e.dev"}',
        is_active: 1,
      },
    };
    fetchMock.mockResolvedValueOnce(makeJsonResponse(201, backendResponse));

    const result = await client.addDestination("f_abc1", {
      type: "managed-email",
      config: { to: "u@e.dev" },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:8090/api/forms/f_abc1/destinations");
    expect(opts.method).toBe("POST");
    expect(opts.headers["Content-Type"]).toBe("application/json");
    expect(opts.headers.Authorization).toBe(
      "Bearer tk-add-32chars-tk-add-32chars-32x",
    );
    // Body shape: {type, config: {...nested object, not stringified...}}
    const sentBody = JSON.parse(opts.body as string);
    expect(sentBody).toEqual({
      type: "managed-email",
      config: { to: "u@e.dev" },
    });
    expect(result.ok).toBe(true);
    expect(result.destination.id).toBe("dst_new1");
  });

  it("throws GopigeonError BEFORE any HTTP call when GOPIGEON_API_KEY is unset", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "");
    await expect(
      client.addDestination("f_abc1", {
        type: "managed-email",
        config: { to: "u@e.dev" },
      }),
    ).rejects.toThrow(/GOPIGEON_API_KEY not set/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces backend 403 (free-tier blocks webhook) as GopigeonError(403, ..., 'destination type not available on this plan')", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-free-tier-test");
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(403, {
        error: "destination type not available on this plan",
        type: "webhook",
        plan: "free",
        _help:
          "Your free plan allows only: email, managed-email. Upgrade for webhook.",
      }),
    );
    await expect(
      client.addDestination("f_abc1", {
        type: "webhook",
        config: { url: "https://h.dev" },
      }),
    ).rejects.toMatchObject({
      status: 403,
      message: /destination type not available on this plan/,
    });
  });

  it("surfaces backend 400 (DEST-06 cc/bcc rejection) as GopigeonError(400, ..., canonical-string)", async () => {
    // This is THE DEST-06 client-side regression gate. If the canonical error
    // string drifts (in api.lisp OR in the test mock), this assertion fails
    // and the npm publish gate (Phase 22) refuses to ship.
    vi.stubEnv("GOPIGEON_API_KEY", "tk-ccbcc-test");
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(400, {
        error: "cc/bcc not supported — use N email destinations instead",
        _help:
          "Multi-recipient pattern (v1.4 DEST-06): call add_destination (or POST /api/forms/:id/destinations) N times with type='managed-email' and config={to:'<addr>'}, one per recipient. Each recipient receives the submission as a primary recipient — there are no true CC/BCC mail headers in v1.4.",
      }),
    );
    await expect(
      client.addDestination("f_abc1", {
        type: "managed-email",
        config: { to: "a@e.dev", cc: ["b@e.dev"] },
      }),
    ).rejects.toMatchObject({
      status: 400,
      message: "cc/bcc not supported — use N email destinations instead",
    });
  });

  it("URL-encodes the formId path segment", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-encode-add");
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(201, {
        ok: true,
        destination: {
          id: "dst_x",
          form_id: "f_test",
          type: "managed-email",
          config: "{}",
          is_active: 1,
        },
      }),
    );
    await client.addDestination("f_test/../etc", {
      type: "managed-email",
      config: { to: "u@e.dev" },
    });
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "http://localhost:8090/api/forms/f_test%2F..%2Fetc/destinations",
    );
  });
});

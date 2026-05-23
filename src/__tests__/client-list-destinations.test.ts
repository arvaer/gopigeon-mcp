import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { client, GopigeonError } from "../client.js";

// Phase 20 Plan 20-04 + 20-06 — client.listDestinations contract tests.
// Exercises the new GET /api/forms/:id/destinations read surface added in
// Plan 20-04, including the redaction-on-list contract from Plan 20-02
// (signing_secret / slack/discord webhook_url / enc:v1: cleartext-leak all
// surface as the literal string "<redacted>").

type MockedFetch = ReturnType<typeof vi.fn>;

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("client.listDestinations (Phase 20 DEST-02 / DEST-03)", () => {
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

  it("GETs /api/forms/:id/destinations with Bearer auth and parses the array response", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-list-test-32chars-tk-list-32chars");
    const backendResponse = {
      destinations: [
        {
          id: "dst_a1",
          form_id: "f_abc1",
          type: "managed-email",
          config: '{"to":"u@e.dev"}',
          is_active: 1,
        },
        {
          id: "dst_a2",
          form_id: "f_abc1",
          type: "webhook",
          config: '{"url":"https://h.dev","signing_secret":"<redacted>"}',
          is_active: 1,
        },
      ],
    };
    fetchMock.mockResolvedValueOnce(makeJsonResponse(200, backendResponse));

    const result = await client.listDestinations("f_abc1");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:8090/api/forms/f_abc1/destinations");
    expect(opts.method).toBe("GET");
    expect(opts.headers.Authorization).toBe(
      "Bearer tk-list-test-32chars-tk-list-32chars",
    );
    expect(result.destinations).toHaveLength(2);
    expect(result.destinations[0].type).toBe("managed-email");
    expect(result.destinations[1].type).toBe("webhook");
  });

  it("observes the <redacted> contract — signing_secret value in config string is literal '<redacted>' (DEST-03)", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-redact-test");
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(200, {
        destinations: [
          {
            id: "dst_w1",
            form_id: "f_abc1",
            type: "webhook",
            config: '{"url":"https://h.dev","signing_secret":"<redacted>"}',
            is_active: 1,
          },
        ],
      }),
    );
    const result = await client.listDestinations("f_abc1");
    // The redaction is server-side; client passes through unchanged. The
    // destination config is a JSON STRING — parse client-side to inspect.
    const parsed = JSON.parse(result.destinations[0].config);
    expect(parsed.signing_secret).toBe("<redacted>");
    expect(parsed.url).toBe("https://h.dev"); // non-secret unchanged
  });

  it("observes slack/discord webhook_url redaction (DEST-03)", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-slack-test");
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(200, {
        destinations: [
          {
            id: "dst_s1",
            form_id: "f_abc1",
            type: "slack",
            config: '{"webhook_url":"<redacted>","channel":"#alerts"}',
            is_active: 1,
          },
        ],
      }),
    );
    const result = await client.listDestinations("f_abc1");
    const parsed = JSON.parse(result.destinations[0].config);
    expect(parsed.webhook_url).toBe("<redacted>");
    expect(parsed.channel).toBe("#alerts"); // non-secret unchanged
  });

  it("throws GopigeonError BEFORE any HTTP call when GOPIGEON_API_KEY is unset", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "");
    await expect(client.listDestinations("f_abc1")).rejects.toThrow(
      /GOPIGEON_API_KEY not set/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces backend 404 (cross-user) as GopigeonError(404, ..., 'not found')", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-crossuser-test");
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(404, { error: "not found" }),
    );
    await expect(
      client.listDestinations("f_someoneelses"),
    ).rejects.toMatchObject({
      status: 404,
      message: "not found",
    });
  });

  it("URL-encodes the formId path segment (defense against path-injection)", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-encode-test");
    fetchMock.mockResolvedValueOnce(makeJsonResponse(200, { destinations: [] }));
    await client.listDestinations("f_abc/../etc");
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "http://localhost:8090/api/forms/f_abc%2F..%2Fetc/destinations",
    );
  });
});

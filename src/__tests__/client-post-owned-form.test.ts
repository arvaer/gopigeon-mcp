import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { client, GopigeonError } from "../client.js";

// Phase 19 Plan 19-05 Task 1 — postOwnedForm contract tests.
// The owned-create path on POST /api/forms uses Bearer auth (GOPIGEON_API_KEY)
// and a JSON body mirroring the api-create-form contract from Plan 19-02.

type MockedFetch = ReturnType<typeof vi.fn>;

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("client.postOwnedForm (Phase 19 OWN-01/OWN-02)", () => {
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

  it("POSTs /api/forms with Bearer auth + JSON body containing only `name` and `recipient` when destinations omitted", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-owned-123");
    const backendResponse = {
      ok: true,
      form: { id: "f_owned1", user_id: "u_1", name: "X" },
      destinations: [{ id: "d_1", form_id: "f_owned1", type: "managed-email", config: "enc:v1:..." }],
    };
    fetchMock.mockResolvedValueOnce(makeJsonResponse(201, backendResponse));

    const result = await client.postOwnedForm({ name: "X", recipient: "u@e.dev" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:8090/api/forms");
    expect(opts.method).toBe("POST");
    expect(opts.headers["Content-Type"]).toBe("application/json");
    expect(opts.headers["Authorization"]).toBe("Bearer tk-owned-123");
    // Body must NOT contain `destinations` key when caller omitted it.
    expect(JSON.parse(opts.body as string)).toEqual({ name: "X", recipient: "u@e.dev" });
    expect(result.ok).toBe(true);
    expect(result.form.id).toBe("f_owned1");
    expect(result.destinations).toHaveLength(1);
  });

  it("sends destinations array verbatim in JSON body", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-owned-123");
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(201, {
        ok: true,
        form: { id: "f_owned2", user_id: "u_1", name: "X" },
        destinations: [],
      }),
    );

    await client.postOwnedForm({
      name: "X",
      destinations: [{ type: "webhook", url: "https://h.dev" }],
    });

    const [, opts] = fetchMock.mock.calls[0];
    const body = JSON.parse(opts.body as string);
    expect(body).toEqual({
      name: "X",
      destinations: [{ type: "webhook", url: "https://h.dev" }],
    });
    // Mutually-exclusive: recipient must NOT be present.
    expect(body.recipient).toBeUndefined();
  });

  it("throws GopigeonError BEFORE any HTTP call when GOPIGEON_API_KEY is unset", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "");
    await expect(
      client.postOwnedForm({ name: "X", recipient: "u@e.dev" }),
    ).rejects.toThrow(/GOPIGEON_API_KEY not set/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces backend 400 (recipient+destinations mutual-exclusion) as a GopigeonError", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-owned-123");
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(400, { error: "specify recipient OR destinations, not both" }),
    );
    await expect(
      client.postOwnedForm({
        name: "X",
        recipient: "u@e.dev",
        destinations: [{ type: "webhook", url: "https://h.dev" }],
      }),
    ).rejects.toThrow(/specify recipient OR destinations/);
  });

  it("forwards allowed_origins and redirect_url when supplied", async () => {
    vi.stubEnv("GOPIGEON_API_KEY", "tk-owned-123");
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse(201, {
        ok: true,
        form: { id: "f_owned3", user_id: "u_1", name: "Y" },
        destinations: [],
      }),
    );
    await client.postOwnedForm({
      name: "Y",
      allowed_origins: "https://app.example.com",
      redirect_url: "https://app.example.com/thanks",
    });
    const [, opts] = fetchMock.mock.calls[0];
    expect(JSON.parse(opts.body as string)).toEqual({
      name: "Y",
      allowed_origins: "https://app.example.com",
      redirect_url: "https://app.example.com/thanks",
    });
  });
});

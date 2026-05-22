/**
 * Minimal fetch wrapper for the Gopigeon REST surface.
 * Reads env vars lazily so tests can override via vi.stubEnv.
 *
 * Phase 1 plan 01e additions:
 *   - baseUrl() default switched to https://api.gopigeon.dev (D-R1).
 *     Honors GOPIGEON_API_BASE (preferred) and GOPIGEON_BASE_URL
 *     (one-release backward-compat).
 *   - GOPIGEON_QUEUE_API_KEY (separate env var from GOPIGEON_API_KEY)
 *     gates the new queue methods (publishToQueue/pullQueue/ackQueue).
 *   - 5 new methods covering the /q/* surface from plan 01c plus the
 *     subscribe-form-to-queue PUT path from plan 01c Task 4.
 */

export class GopigeonError extends Error {
  constructor(public status: number, public body: unknown, message: string) {
    super(message);
    this.name = "GopigeonError";
  }
}

function nonEmpty(v: string | undefined): string | undefined {
  // Treat empty string as "unset" so vi.stubEnv("X","") and shells that
  // export X= (no value) both fall through to the next alternative.
  return v && v.length > 0 ? v : undefined;
}

function baseUrl(): string {
  return (
    nonEmpty(process.env.GOPIGEON_API_BASE) ??
    nonEmpty(process.env.GOPIGEON_BASE_URL) ?? // backward-compat for one release
    "https://api.gopigeon.dev"
  );
}

function apiKey(): string | undefined {
  return nonEmpty(process.env.GOPIGEON_API_KEY);
}

function queueApiKey(): string | undefined {
  return nonEmpty(process.env.GOPIGEON_QUEUE_API_KEY);
}

interface RequestOpts {
  method?: string;
  body?: string;
  contentType?: string;
  bearer?: string;
  headers?: Record<string, string>;
}

async function request<T>(path: string, opts: RequestOpts = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.contentType) headers["Content-Type"] = opts.contentType;
  if (opts.bearer) headers["Authorization"] = `Bearer ${opts.bearer}`;
  if (opts.headers) Object.assign(headers, opts.headers);

  const res = await fetch(`${baseUrl()}${path}`, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body,
  });

  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }

  if (!res.ok) {
    const errObj = data as { error?: string };
    const msg = errObj?.error ?? `${res.status} ${res.statusText}`;
    throw new GopigeonError(res.status, data, msg);
  }
  return data as T;
}

export interface CreateEndpointResult {
  endpoint_url: string;
  form_id: string;
  unclaimed: boolean;
  claim_note: string;
  [key: string]: unknown;
}

/** Destination spec for create_endpoint's destinations[] array (DEST-01).
 *  Mirrors the destinations table type vocabulary (db.lisp:173): email,
 *  managed-email, slack, discord, webhook. Config keys (e.g. `to`, `url`,
 *  `webhook_url`, `channel`) live alongside `type` at the spec root —
 *  matches the api-create-form body shape from Plan 19-02. Secret-bearing
 *  fields (webhook signing secrets, etc.) are AES-256-GCM-encrypted by
 *  the backend on insert (HARDEN-04 enc:v1: prefix). */
export interface DestinationSpec {
  type: "email" | "managed-email" | "slack" | "discord" | "webhook";
  [key: string]: unknown;
}

/** Body shape for postOwnedForm — matches api-create-form (Plan 19-02).
 *  `name` is required; `recipient` and `destinations` are mutually exclusive
 *  (backend returns 400 if both supplied). */
export interface CreateOwnedFormBody {
  name: string;
  recipient?: string;
  destinations?: DestinationSpec[];
  allowed_origins?: string;
  redirect_url?: string;
}

/** Result shape for postOwnedForm — backend api-create-form returns
 *  {ok, form, destinations}. */
export interface CreateOwnedFormResult {
  ok: true;
  form: FormRow;
  destinations: Array<{
    id: string;
    form_id: string;
    type: string;
    config: string;
    is_active?: number | boolean;
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

export interface FormRow {
  id: string;
  user_id: string | null;
  name: string;
  submission_count?: number;
  [key: string]: unknown;
}

export interface ListFormsResult {
  forms: FormRow[];
  [key: string]: unknown;
}

export interface SubmissionRow {
  id: string;
  form_id: string;
  data: string;
  metadata: string;
  is_spam: number;
  created_at: string;
  [key: string]: unknown;
}

export interface GetSubmissionsResult {
  submissions: SubmissionRow[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
  [key: string]: unknown;
}

// -------- Phase 1 plan 01e — queue surface result types ---------------------

export interface CreateQueueResult {
  queue_id: string;
  queue_api_key: string;
  consumers: string[];
  allowed_origins: string;
  publish_url: string;
  pull_url: string;
  next_url?: string;
  _help?: string;
  _links?: Record<string, string>;
  [key: string]: unknown;
}

export interface PublishToQueueResult {
  seq: number;
  id: string;
  next_url?: string;
  _help?: string;
  _links?: Record<string, string>;
  [key: string]: unknown;
}

export interface QueueEnvelope {
  id: string;
  seq: number;
  queue_id: string;
  received_at: string;
  schema_version: string;
  schema_hash: string;
  source: "direct-publish" | "form-mirror" | "dlq-replay";
  form_id: string | null;
  payload: unknown;
  replayed_from?: string;
  [key: string]: unknown;
}

export interface PullQueueResult {
  messages: QueueEnvelope[];
  next_cursor: number;
  has_more: boolean;
  next_url: string;
  _help?: string;
  _links?: Record<string, string>;
  [key: string]: unknown;
}

export interface AckQueueResult {
  ok: boolean;
  cursor: number;
  tags_acked?: number;
  next_url?: string;
  _help?: string;
  _links?: Record<string, string>;
  [key: string]: unknown;
}

export interface SubscribeFormToQueueResult {
  form_id: string;
  queue_id: string;
  mirror_enabled?: boolean;
  [key: string]: unknown;
}

export interface InspectStatusResult {
  exists: boolean;
  claimed?: boolean;
  active?: boolean;
  [key: string]: unknown;
}

export interface CreateQueueOptions {
  allowed_origins?: string;
  ttl_days?: number;
  depth_cap?: number;
  max_msg_bytes?: number;
  dlq_nack_threshold?: number;
}

export interface PostNewOptions {
  dryRun?: boolean;
}

export interface PublishToQueueOptions {
  dryRun?: boolean;
}

export const client = {
  /** POST /new — no auth. Pass opts.dryRun=true to append ?dry_run=1 (Phase 16 backend predicate). */
  async postNew(
    recipient: string,
    opts?: PostNewOptions,
  ): Promise<CreateEndpointResult> {
    const body = new URLSearchParams({ recipient }).toString();
    const path = opts?.dryRun ? "/new?dry_run=1" : "/new";
    return request<CreateEndpointResult>(path, {
      method: "POST",
      contentType: "application/x-www-form-urlencoded",
      body,
    });
  },

  /** POST /api/forms — owned-create path (v1.4 OWN-02). Requires GOPIGEON_API_KEY.
   *  Used by MCP create_endpoint when hasApiKey() is true; produces an owned form
   *  (user_id set, no claim machinery, no 30-day TTL, no 50-submission trial cap)
   *  with optional destination(s) wired in one HTTP call. The body shape mirrors
   *  the api-create-form contract from Plan 19-02: `recipient` and `destinations`
   *  are mutually exclusive (backend returns 400 if both supplied). */
  async postOwnedForm(
    body: CreateOwnedFormBody,
  ): Promise<CreateOwnedFormResult> {
    const key = apiKey();
    if (!key) throw new GopigeonError(0, null, "GOPIGEON_API_KEY not set");
    return request<CreateOwnedFormResult>("/api/forms", {
      method: "POST",
      contentType: "application/json",
      bearer: key,
      body: JSON.stringify(body),
    });
  },

  /** GET /api/forms — requires API key */
  async listForms(): Promise<ListFormsResult> {
    const key = apiKey();
    if (!key) throw new GopigeonError(0, null, "GOPIGEON_API_KEY not set");
    return request<ListFormsResult>("/api/forms", { method: "GET", bearer: key });
  },

  /** GET /api/forms/:id/submissions — requires API key */
  async getSubmissions(
    formId: string,
    page?: number,
    perPage?: number,
  ): Promise<GetSubmissionsResult> {
    const key = apiKey();
    if (!key) throw new GopigeonError(0, null, "GOPIGEON_API_KEY not set");
    const qs = new URLSearchParams();
    if (page) qs.set("page", String(page));
    if (perPage) qs.set("per_page", String(perPage));
    const q = qs.toString();
    return request<GetSubmissionsResult>(
      `/api/forms/${encodeURIComponent(formId)}/submissions${q ? "?" + q : ""}`,
      { method: "GET", bearer: key },
    );
  },

  // -------- Phase 1 plan 01e — queue surface (5 new methods) ----------------

  /** POST /q/create — anonymous; returns queue_id + queue_api_key (shown ONCE). */
  async createQueue(
    consumers: string[],
    options?: CreateQueueOptions,
  ): Promise<CreateQueueResult> {
    return request<CreateQueueResult>("/q/create", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ consumers, ...(options ?? {}) }),
    });
  },

  /** POST /q/{id}/publish — requires GOPIGEON_QUEUE_API_KEY.
   *  Pass opts.dryRun=true to append ?dry_run=1 (Phase 16 backend predicate).
   *  opts is the 4th arg — positional v0.2.0 call sites are binary-compatible. */
  async publishToQueue(
    queueId: string,
    payload: unknown,
    idempotencyKey?: string,
    opts?: PublishToQueueOptions,
  ): Promise<PublishToQueueResult> {
    const key = queueApiKey();
    if (!key) throw new GopigeonError(0, null, "GOPIGEON_QUEUE_API_KEY not set");
    const headers: Record<string, string> = {};
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    const basePath = `/q/${encodeURIComponent(queueId)}/publish`;
    const path = opts?.dryRun ? `${basePath}?dry_run=1` : basePath;
    return request<PublishToQueueResult>(path, {
      method: "POST",
      contentType: "application/json",
      bearer: key,
      headers,
      body: JSON.stringify(payload),
    });
  },

  /** GET /q/{id}/pull — requires GOPIGEON_QUEUE_API_KEY. */
  async pullQueue(
    queueId: string,
    consumerId: string,
    cursor: number = 0,
    limit: number = 10,
  ): Promise<PullQueueResult> {
    const key = queueApiKey();
    if (!key) throw new GopigeonError(0, null, "GOPIGEON_QUEUE_API_KEY not set");
    const qs = new URLSearchParams({
      cursor: String(cursor),
      consumer_id: consumerId,
      limit: String(limit),
    });
    return request<PullQueueResult>(
      `/q/${encodeURIComponent(queueId)}/pull?${qs.toString()}`,
      { method: "GET", bearer: key },
    );
  },

  /** POST /q/{id}/ack — requires GOPIGEON_QUEUE_API_KEY. UPSERT MAX semantics. */
  async ackQueue(
    queueId: string,
    consumerId: string,
    cursor: number,
  ): Promise<AckQueueResult> {
    const key = queueApiKey();
    if (!key) throw new GopigeonError(0, null, "GOPIGEON_QUEUE_API_KEY not set");
    return request<AckQueueResult>(`/q/${encodeURIComponent(queueId)}/ack`, {
      method: "POST",
      contentType: "application/json",
      bearer: key,
      body: JSON.stringify({ cursor, consumer_id: consumerId }),
    });
  },

  /** PUT /api/forms/{form_id} {queue_id} — forms-side auth (GOPIGEON_API_KEY).
   *  Wires the form-mirror opt-in (D-Q2) by setting forms.queue_id.
   *  Backed by api-update-form's queue_id field shipped in plan 01c Task 4. */
  async subscribeFormToQueue(
    formId: string,
    queueId: string,
  ): Promise<SubscribeFormToQueueResult> {
    const key = apiKey();
    if (!key) throw new GopigeonError(0, null, "GOPIGEON_API_KEY not set");
    return request<SubscribeFormToQueueResult>(
      `/api/forms/${encodeURIComponent(formId)}`,
      {
        method: "PUT",
        contentType: "application/json",
        bearer: key,
        body: JSON.stringify({ queue_id: queueId }),
      },
    );
  },

  /** GET /f/:id/status — anonymous probe; returns {exists, claimed, active}.
   *  On 404, returns {exists: false} (NOT throws — agents treat 404 as a valid
   *  "not found" answer). On other non-2xx, throws GopigeonError. */
  async inspectFormStatus(formId: string): Promise<InspectStatusResult> {
    try {
      return await request<InspectStatusResult>(
        `/f/${encodeURIComponent(formId)}/status`,
        { method: "GET" },
      );
    } catch (err) {
      if (err instanceof GopigeonError && err.status === 404) {
        return { exists: false };
      }
      throw err;
    }
  },

  /** GET /q/:id/status — symmetric to inspectFormStatus for queue endpoints. */
  async inspectQueueStatus(queueId: string): Promise<InspectStatusResult> {
    try {
      return await request<InspectStatusResult>(
        `/q/${encodeURIComponent(queueId)}/status`,
        { method: "GET" },
      );
    } catch (err) {
      if (err instanceof GopigeonError && err.status === 404) {
        return { exists: false };
      }
      throw err;
    }
  },
};

/** Expose hasApiKey for tools.ts to branch on without throwing. */
export function hasApiKey(): boolean {
  return Boolean(apiKey());
}

/** Expose hasQueueApiKey for tools.ts (separate from hasApiKey per
 *  RESEARCH Open Question #1 + CONTEXT.md D-A1). */
export function hasQueueApiKey(): boolean {
  return Boolean(queueApiKey());
}

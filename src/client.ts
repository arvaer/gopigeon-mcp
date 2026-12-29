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
 *
 * 0.7.0 (OUT-30) additions:
 *   - GOPIGEON_GRANT_KEY, a third credential, for the outbound routes
 *     (/api/messages, /api/contacts, /api/templates) and only for them.
 *   - The names that depend on backend ticket OUT-25 are in one marked block
 *     below ("OUT-25 DEPENDENT NAMES").
 */

import { createRequire } from "node:module";

// Sent as User-Agent on every request, so the API can tell an endpoint made
// through this server from one made by curl or a web page (forms.created_via).
const { version: PACKAGE_VERSION } = createRequire(import.meta.url)(
  "../package.json",
) as { version: string };
export const USER_AGENT = `gopigeon-mcp/${PACKAGE_VERSION}`;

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

/** The outbound credential: a grant key (gk_ + 64 hex) that a signed-in person
 *  issues in the dashboard. Read from GOPIGEON_GRANT_KEY and nowhere else:
 *  there is no fallback to GOPIGEON_API_KEY, which every outbound route
 *  refuses with 401. */
function grantKey(): string | undefined {
  return nonEmpty(process.env.GOPIGEON_GRANT_KEY);
}

interface RequestOpts {
  method?: string;
  body?: string;
  contentType?: string;
  bearer?: string;
  headers?: Record<string, string>;
}

interface RawAnswer {
  status: number;
  ok: boolean;
  statusText: string;
  data: unknown;
}

async function rawRequest(path: string, opts: RequestOpts = {}): Promise<RawAnswer> {
  // The grant key goes to outbound routes only. This is the one place every
  // call passes through, so the rule is enforced here as well as in
  // outboundRequest: a grant key handed to any other route is not sent.
  const gk = grantKey();
  if (gk && opts.bearer === gk && !isOutboundPath(path)) {
    throw new GopigeonError(
      0,
      null,
      "refusing to send the grant key to a route that is not an outbound one",
    );
  }

  const headers: Record<string, string> = { "User-Agent": USER_AGENT };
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
  return { status: res.status, ok: res.ok, statusText: res.statusText, data };
}

async function request<T>(path: string, opts: RequestOpts = {}): Promise<T> {
  const res = await rawRequest(path, opts);
  if (!res.ok) {
    const errObj = res.data as { error?: string };
    const msg = errObj?.error ?? `${res.status} ${res.statusText}`;
    throw new GopigeonError(res.status, res.data, msg);
  }
  return res.data as T;
}

// -------- Outbound (0.7.0): grant-key transport ------------------------------
//
// Outbound routes take a grant key (gk_...) and nothing else an agent holds.
// The account key (GOPIGEON_API_KEY) is refused by every one of them with 401,
// so there is no fallback to it here, on purpose. The grant key in turn is
// never sent anywhere but these routes.

const OUTBOUND_ROUTE_PREFIXES = ["/api/messages", "/api/contacts", "/api/templates"];

function isOutboundPath(path: string): boolean {
  const bare = path.split("?")[0];
  return OUTBOUND_ROUTE_PREFIXES.some(
    (prefix) => bare === prefix || bare.startsWith(prefix + "/"),
  );
}

/** What an outbound call answers: the HTTP status and the API's JSON body,
 *  untouched. A non-2xx answer is thrown as GopigeonError, which carries the
 *  same two things (err.status, err.body). */
export interface OutboundAnswer<T> {
  status: number;
  body: T;
}

async function outboundRequest<T>(
  path: string,
  opts: Omit<RequestOpts, "bearer"> = {},
): Promise<OutboundAnswer<T>> {
  const key = grantKey();
  if (!key) throw new GopigeonError(0, null, "GOPIGEON_GRANT_KEY not set");
  if (!isOutboundPath(path)) {
    throw new GopigeonError(
      0,
      null,
      "refusing to send the grant key to a route that is not an outbound one",
    );
  }
  const res = await rawRequest(path, { ...opts, bearer: key });
  if (!res.ok) {
    const errObj = res.data as { error?: unknown } | null;
    const msg =
      typeof errObj?.error === "string"
        ? errObj.error
        : `${res.status} ${res.statusText}`;
    throw new GopigeonError(res.status, res.data, msg);
  }
  return { status: res.status, body: res.data as T };
}

// >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
// OUT-25 DEPENDENT NAMES. Everything the MCP server assumes about backend
// ticket OUT-25 (exact contact lookup, the contact_id on a duplicate 409, and
// list paging) is named here and nowhere else. If OUT-25 ships with different
// names, correct them in this block.
//
//   GET /api/contacts?email=<address>        -> {contacts:[...]} exact match
//   GET /api/contacts?external_ref=<ref>     -> {contacts:[...]} exact match
//   POST /api/contacts 409                   -> body carries contact_id (today
//                                               only the duplicate-email one does)
//   GET /api/messages?before=<cursor>        -> body gains has_more, next_before
//
// Checked against the OUT-25 backend on 2026-12-27: every name below matched.
// An exact lookup answers one contact or none; next_before is a message id,
// or null on the last page.
//
// A backend without OUT-25 (production, until it ships) ignores the lookup
// parameters and answers with its newest contacts, so findContact never
// trusts the answer: it keeps only a contact that really has the address or
// the external_ref asked for. An unfiltered list is not a match.
// >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
export const OUT25 = {
  contactLookupParam: { email: "email", external_ref: "external_ref" },
  conflictContactIdField: "contact_id",
  listBeforeParam: "before",
  listHasMoreField: "has_more",
  listNextBeforeField: "next_before",
} as const;

function contactLookupPath(by: "email" | "external_ref", value: string): string {
  const qs = new URLSearchParams();
  qs.set(OUT25.contactLookupParam[by], value);
  return `/api/contacts?${qs.toString()}`;
}

function contactMatches(
  contact: ContactRow,
  by: "email" | "external_ref",
  value: string,
): boolean {
  if (by === "external_ref") return contact.external_ref === value;
  const want = value.trim().toLowerCase();
  return (
    Array.isArray(contact.addresses) &&
    contact.addresses.some(
      (a) =>
        a?.channel === "email" &&
        typeof a.address === "string" &&
        a.address.toLowerCase() === want,
    )
  );
}

/** The contact id a 409 from POST /api/contacts names, or undefined. */
export function conflictContactId(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const v = (body as Record<string, unknown>)[OUT25.conflictContactIdField];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** {has_more, next_before} as the API sent them, or {} when it sent neither. */
export function listPaging(body: unknown): { has_more?: boolean; next_before?: string } {
  if (!body || typeof body !== "object") return {};
  const b = body as Record<string, unknown>;
  const out: { has_more?: boolean; next_before?: string } = {};
  if (typeof b[OUT25.listHasMoreField] === "boolean") {
    out.has_more = b[OUT25.listHasMoreField] as boolean;
  }
  const next = b[OUT25.listNextBeforeField];
  if (typeof next === "string" && next.length > 0) out.next_before = next;
  return out;
}
// <<<<<<<<<<<<<<<<<<<<<<<<<<<<<< end of OUT-25 dependent names <<<<<<<<<<<<<<<<<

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
  /** Endpoint class. Omitted or "form" = an ordinary lead endpoint.
   *  "telemetry" = high-volume event endpoint: metered on a SEPARATE counter,
   *  never spam-scored, and refuses destinations (400 if `recipient` or
   *  `destinations` is supplied alongside it). Fixed at creation. */
  kind?: "form" | "telemetry";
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

/** A destination row as returned by GET/POST/PUT on the destinations CRUD
 *  endpoints (post-Plan-20-02 redaction). The `config` field is a JSON
 *  STRING (not a parsed object) with secret-bearing fields masked to
 *  "<redacted>" per DEST-03. Consumers that need to inspect non-secret
 *  config fields (e.g. webhook `url`) parse this string client-side. */
export interface DestinationRow {
  id: string;
  form_id: string;
  type: "email" | "managed-email" | "slack" | "discord" | "webhook" | string;
  config: string;
  is_active: number | boolean;
  [key: string]: unknown;
}

/** Spec for client.addDestination — mirrors the backend POST
 *  /api/forms/:id/destinations body shape: {type, config}. Config is a
 *  nested object (the client serializes it via JSON.stringify on the whole
 *  body; backend re-encodes via jonathan:to-json before HARDEN-04 encryption).
 *
 *  Reject configs containing `cc` / `bcc` keys client-side? NO — leave that
 *  to the backend (DEST-06 validator from Plan 20-03 returns 400 with a
 *  helpful _help string). Client-side rejection would duplicate the
 *  canonical-error surface and create two places to keep in sync. */
export interface AddDestinationSpec {
  type: "email" | "managed-email" | "slack" | "discord" | "webhook";
  config: Record<string, unknown>;
}

/** Result of client.listDestinations — wraps the backend GET response shape. */
export interface ListDestinationsResult {
  destinations: DestinationRow[];
  [key: string]: unknown;
}

/** Result of client.addDestination — wraps the backend POST response shape
 *  ({ok: true, destination: {...redacted...}}). */
export interface AddDestinationResult {
  ok: true;
  destination: DestinationRow;
  [key: string]: unknown;
}

/** Result of client.removeDestination — wraps the backend DELETE response
 *  shape ({ok: true}). Backend returns 404 with {error: "destination not
 *  found"} when the destination is already gone OR the form is not owned;
 *  request<T> turns that into a GopigeonError(404, ..., "destination not
 *  found"). Callers wanting "already-gone-is-not-an-error" semantics catch
 *  the 404 themselves (mirror inspectFormStatus's pattern). */
export interface RemoveDestinationResult {
  ok: true;
  [key: string]: unknown;
}

/** Patch shape for client.updateDestination — every field optional; only
 *  supplied fields are written server-side. Mirrors the backend
 *  PATCH/PUT /api/forms/:id/destinations/:did partial-update contract
 *  (omitted fields preserved verbatim).
 *
 *  Field semantics:
 *  - type: new destination type (email/managed-email/slack/discord/webhook).
 *  - config: full replacement config object for the new/edited destination.
 *    The backend re-encrypts secret-bearing fields at rest (HARDEN-04) and
 *    redacts them in the response (DEST-03). `cc`/`bcc` keys are REJECTED
 *    with 400 (DEST-06 — use the N-destinations pattern instead).
 *  - is_active: 1 (active) or 0 (paused). The client converts a supplied
 *    boolean to 1/0 before the wire call so the backend's SMALLINT column
 *    receives a number (the destinations table has no boolean coercion). */
export interface UpdateDestinationPatch {
  type?: "email" | "managed-email" | "slack" | "discord" | "webhook";
  config?: Record<string, unknown>;
  is_active?: number | boolean;
}

/** Result of client.updateDestination — wraps the backend response shape
 *  ({ok: true, destination: {...redacted...}}). The `.destination` field is
 *  the FULL post-update row with secrets redacted per DEST-03. */
export interface UpdateDestinationResult {
  ok: true;
  destination: DestinationRow;
  [key: string]: unknown;
}

/** Patch shape for client.updateEndpoint — every field optional, only
 *  supplied fields are updated server-side (UPD-01 idempotency contract).
 *  Backend uses absent-key sentinels (Plan 21-01) to distinguish "field
 *  omitted" from "field set to null/false/empty"; this client preserves
 *  the distinction by passing JSON.stringify(patch) through unchanged
 *  (JSON.stringify omits undefined-valued keys naturally).
 *
 *  Field semantics:
 *  - name: display name in the dashboard + list_endpoints. Empty string
 *    is a valid clear (renames to "").
 *  - redirect_url: post-submission 303 target. Empty string clears the
 *    redirect (browser sees the JSON response instead of a redirect).
 *  - allowed_origins: CORS allowlist. Empty string or "*" both mean
 *    "no restriction".
 *  - is_active: false disables submission acceptance — POST /f/:id starts
 *    returning 403. true re-enables. The pre-v1.4 backend silently dropped
 *    `false` due to a (when value ...) bug fixed by Plan 21-01.
 *
 *  Out of scope for v1.4: rate_limit field (deferred — the backend accepts
 *  it but no MCP-tool surface yet).
 */
export interface UpdateEndpointPatch {
  name?: string;
  redirect_url?: string;
  allowed_origins?: string;
  is_active?: boolean;
}

/** Result of client.updateEndpoint — wraps the backend PUT response
 *  shape ({ok: true, form: FormRow}). The `.form` field is the FULL
 *  post-update form row (all columns); consumers can compare pre/post
 *  to assert idempotency (UPD-01: re-applying the same patch produces
 *  no observable diff in the form row). */
export interface UpdateEndpointResult {
  ok: true;
  form: FormRow;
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
  /** Raw JSON string, kept verbatim for backwards compatibility.
   *  Prefer `data_parsed` — it is the same payload already decoded. */
  data: string;
  /** The submission payload, pre-parsed by the backend. */
  data_parsed?: Record<string, unknown>;
  metadata: string;
  is_spam: number;
  /** Database-native timestamp format. Parse `created_at_iso` instead. */
  created_at: string;
  created_at_iso?: string;
  /** Monotonic mutation watermark — moves whenever the row changes, not only
   *  at insert. The `since` cursor runs over this. */
  updated_at?: string;
  updated_at_iso?: string;
  [key: string]: unknown;
}

export interface GetSubmissionsResult {
  submissions: SubmissionRow[];
  pagination: { page: number; per_page: number; total: number; total_pages: number };
  /** Present only when `since` was supplied — the watermark to pass back on
   *  the next incremental pull. */
  next_since?: string;
  [key: string]: unknown;
}

// -------- Phase 1 plan 01e — queue surface result types ---------------------

export interface CreateQueueResult {
  queue_id: string;
  queue_api_key: string;
  /** true when the queue was created with an account key and has an owner. */
  owned?: boolean;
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
  /** The cursor this pull started after (the stored ack when none was sent). */
  cursor?: number;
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

// -------- Outbound (0.7.0) — shapes, as backend/src/outbound.lisp answers ------
//
// JSON notes for these shapes. The backend writes an empty list and an empty
// object the same way, as []: a message's metadata that was stored as {} reads
// back as []. A field that can be absent is null, and booleans are true/false.
// Read `reason` as a string only when it is one.

export interface SendMessageBody {
  to?: string;
  contact_id?: string;
  template?: string;
  variables?: Record<string, string | number>;
  subject?: string;
  text?: string;
  html?: string;
  sender_id?: string;
  from?: string;
  reply_to?: string;
  metadata?: Record<string, unknown>;
}

export interface SendMessageOptions {
  dryRun?: boolean;
  idempotencyKey?: string;
}

export interface MessageRow {
  id: string;
  /** pending_approval, queued, sending, sent, delivered, failed, blocked, canceled */
  status: string;
  reason: string | null;
  channel?: string;
  sender_id?: string;
  contact_id?: string | null;
  from?: string;
  to?: string;
  reply_to?: string | null;
  template_id?: string | null;
  actor?: string;
  metadata?: unknown;
  created_at?: string;
  updated_at?: string;
  /** true on a 200 answer to a repeated Idempotency-Key. */
  replayed?: boolean;
  /** GET /api/messages/:id only. */
  subject?: string | null;
  text?: string | null;
  html?: string | null;
  /** When the content was deleted at the end of the account's retention
   *  period; subject, text and html are then null. null while it is kept. */
  body_redacted_at?: string | null;
  events?: Array<{ type: string; reason: string | null; occurred_at: string }>;
  [key: string]: unknown;
}

/** The answer to POST /api/messages?dry_run=1. Nothing was written. */
export interface DryRunResult {
  dry_run: true;
  decision: "would_send" | "would_wait_for_approval" | "blocked" | string;
  status: string;
  reason: string | null;
  rendered?: {
    from?: string;
    to?: string;
    reply_to?: string | null;
    subject?: string;
    text?: string | null;
    html?: string | null;
  };
  [key: string]: unknown;
}

export interface ListMessagesOptions {
  contact_id?: string;
  status?: string;
  limit?: number;
  before?: string;
}

export interface ListMessagesResult {
  messages: MessageRow[];
  has_more?: boolean;
  next_before?: string;
  [key: string]: unknown;
}

export interface ContactRow {
  id: string;
  name?: string;
  external_ref?: string | null;
  is_internal?: boolean;
  addresses?: Array<{
    channel: string;
    address: string;
    suppressed?: boolean;
    suppressed_reason?: string | null;
  }>;
  created_at?: string;
  [key: string]: unknown;
}

export interface ContactConsent {
  state: "granted" | "revoked" | "unknown";
  source?: string;
  wording?: string;
}

export interface CreateContactBody {
  name?: string;
  email?: string;
  external_ref?: string;
  is_internal?: boolean;
  consent?: ContactConsent;
}

export interface UpdateContactPatch {
  name?: string;
  external_ref?: string;
  is_internal?: boolean;
  consent?: ContactConsent;
}

export interface TemplateRow {
  id: string;
  name: string;
  channel?: string;
  category?: string;
  subject?: string;
  text?: string | null;
  html?: string | null;
  /** Names found in {{name}} placeholders across subject, text and html. */
  variables?: string[];
  version?: number;
  [key: string]: unknown;
}

export interface ListTemplatesResult {
  templates: TemplateRow[];
  [key: string]: unknown;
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

  /** GET /api/forms/:id/submissions — requires API key.
   *  `since` (ISO-8601 UTC) switches the read to incremental mode: only rows
   *  whose updated_at is newer, oldest-first, plus a next_since watermark. */
  async getSubmissions(
    formId: string,
    page?: number,
    perPage?: number,
    since?: string,
  ): Promise<GetSubmissionsResult> {
    const key = apiKey();
    if (!key) throw new GopigeonError(0, null, "GOPIGEON_API_KEY not set");
    const qs = new URLSearchParams();
    if (page) qs.set("page", String(page));
    if (perPage) qs.set("per_page", String(perPage));
    if (since) qs.set("since", since);
    const q = qs.toString();
    return request<GetSubmissionsResult>(
      `/api/forms/${encodeURIComponent(formId)}/submissions${q ? "?" + q : ""}`,
      { method: "GET", bearer: key },
    );
  },

  /** GET /api/forms/:id/destinations — v1.4 DEST-02 / DEST-03 read surface.
   *  Requires GOPIGEON_API_KEY. Returns the destinations for an owned endpoint
   *  with secrets redacted per DEST-03 (signing_secret, slack/discord
   *  webhook_url, and any enc:v1: leak are replaced with the literal string
   *  "<redacted>"). Used by MCP list_destinations (Plan 20-05). */
  async listDestinations(formId: string): Promise<ListDestinationsResult> {
    const key = apiKey();
    if (!key) throw new GopigeonError(0, null, "GOPIGEON_API_KEY not set");
    return request<ListDestinationsResult>(
      `/api/forms/${encodeURIComponent(formId)}/destinations`,
      { method: "GET", bearer: key },
    );
  },

  /** POST /api/forms/:id/destinations — v1.4 DEST-02 write surface. Requires
   *  GOPIGEON_API_KEY. Adds a single destination (email/managed-email/slack/
   *  discord/webhook) to an owned endpoint. Backend rejects `cc`/`bcc` keys
   *  in config with 400 + _help (DEST-06 N-destinations pattern); backend
   *  rejects free-tier requests for slack/discord/webhook with 403 + _help
   *  (existing per-plan allowed_destination_types gate). Response is the
   *  created destination, redacted per DEST-03. Used by MCP add_destination
   *  (Plan 20-05). */
  async addDestination(
    formId: string,
    spec: AddDestinationSpec,
  ): Promise<AddDestinationResult> {
    const key = apiKey();
    if (!key) throw new GopigeonError(0, null, "GOPIGEON_API_KEY not set");
    return request<AddDestinationResult>(
      `/api/forms/${encodeURIComponent(formId)}/destinations`,
      {
        method: "POST",
        contentType: "application/json",
        bearer: key,
        body: JSON.stringify(spec),
      },
    );
  },

  /** DELETE /api/forms/:id/destinations/:dest_id — v1.4 DEST-04. Requires
   *  GOPIGEON_API_KEY. Removes a destination from an owned endpoint. Backend
   *  returns 404 with {error: "destination not found"} on already-gone or
   *  cross-user attempts; that surfaces as GopigeonError(404, ...). Used by
   *  MCP remove_destination (Plan 20-05). */
  async removeDestination(
    formId: string,
    destId: string,
  ): Promise<RemoveDestinationResult> {
    const key = apiKey();
    if (!key) throw new GopigeonError(0, null, "GOPIGEON_API_KEY not set");
    return request<RemoveDestinationResult>(
      `/api/forms/${encodeURIComponent(formId)}/destinations/${encodeURIComponent(destId)}`,
      { method: "DELETE", bearer: key },
    );
  },

  /** PATCH /api/forms/:id/destinations/:dest_id — partial update of an owned
   *  destination. Requires GOPIGEON_API_KEY. Only the supplied fields are
   *  written; omitted fields are preserved (backend mirrors the form PUT
   *  partial-update contract). Response is the post-update destination row,
   *  redacted per DEST-03.
   *
   *  is_active normalization: a supplied boolean is converted to 1/0 here
   *  before the wire call — the destinations table is a non-null SMALLINT
   *  with no boolean coercion on the backend, so sending a raw `false` (which
   *  jonathan parses to NIL) would be silently dropped by update-destination's
   *  `(when is-active ...)` test. Numbers (1/0) pass through unchanged.
   *
   *  Empty-patch handling: throws GopigeonError(0, ...) CLIENT-SIDE before the
   *  network call when no field has a defined value — mirrors updateEndpoint.
   *
   *  Backend errors: 401 missing/invalid key, 404 cross-user form or
   *  destination not found, 400 on `cc`/`bcc` keys in config (DEST-06). */
  async updateDestination(
    formId: string,
    destId: string,
    patch: UpdateDestinationPatch,
  ): Promise<UpdateDestinationResult> {
    const key = apiKey();
    if (!key) throw new GopigeonError(0, null, "GOPIGEON_API_KEY not set");
    const nonUndefinedKeys = Object.keys(patch).filter(
      (k) => (patch as Record<string, unknown>)[k] !== undefined,
    );
    if (nonUndefinedKeys.length === 0) {
      throw new GopigeonError(
        0,
        null,
        "updateDestination requires at least one field in the patch (type, config, or is_active) with a defined value",
      );
    }
    // Normalize is_active boolean -> 1/0 (see doc comment above).
    const wire: Record<string, unknown> = { ...patch };
    if (typeof wire.is_active === "boolean") {
      wire.is_active = wire.is_active ? 1 : 0;
    }
    return request<UpdateDestinationResult>(
      `/api/forms/${encodeURIComponent(formId)}/destinations/${encodeURIComponent(destId)}`,
      {
        method: "PATCH",
        contentType: "application/json",
        bearer: key,
        body: JSON.stringify(wire),
      },
    );
  },

  /** PUT /api/forms/:id — v1.4 UPD-01 update_endpoint write surface. Requires
   *  GOPIGEON_API_KEY. Patches the supplied fields on an OWNED endpoint;
   *  omitted fields are PRESERVED (absent-key sentinel pattern — backend
   *  Plan 21-01 fix). The 4 update-mutable fields are name / redirect_url /
   *  allowed_origins / is_active.
   *
   *  Idempotency (UPD-01 contract): re-applying the same patch produces no
   *  observable diff: the wrapped FormRow returned on the second call is
   *  identical to the first. The backend's update-endpoint-idempotency test
   *  asserts this end-to-end.
   *
   *  Empty-patch handling: throws GopigeonError(0, ..., "updateEndpoint
   *  requires at least one field in the patch") CLIENT-SIDE before the
   *  network call. Saves a round-trip; mirrors Phase 19's recipient-OR-
   *  destinations mutex pre-check style.
   *
   *  Backend errors: 401 missing/invalid key, 404 cross-user endpoint_id.
   *  Field-type validation (e.g. is_active must be boolean) is NOT enforced
   *  by the v1.4 backend (deferred to v1.5+); the client passes the patch
   *  through unchanged. */
  async updateEndpoint(
    formId: string,
    patch: UpdateEndpointPatch,
  ): Promise<UpdateEndpointResult> {
    const key = apiKey();
    if (!key) throw new GopigeonError(0, null, "GOPIGEON_API_KEY not set");
    // WR-03 (Phase 21 review): count only fields whose value is not undefined.
    // The old `Object.keys(patch).length === 0` guard rejected literal {} but
    // accepted {name: undefined}. Because JSON.stringify({name: undefined}) ===
    // "{}", the wire body was empty, the backend's absent-sentinel logic saw
    // NO fields supplied, and returned 200 with the unchanged form — a silent
    // no-op that broke the documented "supply at least one of {name,
    // redirect_url, allowed_origins, is_active}" contract.
    const nonUndefinedKeys = Object.keys(patch).filter(
      (k) => (patch as Record<string, unknown>)[k] !== undefined,
    );
    if (nonUndefinedKeys.length === 0) {
      throw new GopigeonError(
        0,
        null,
        "updateEndpoint requires at least one field in the patch (name, redirect_url, allowed_origins, or is_active) with a defined value",
      );
    }
    return request<UpdateEndpointResult>(
      `/api/forms/${encodeURIComponent(formId)}`,
      {
        method: "PUT",
        contentType: "application/json",
        bearer: key,
        body: JSON.stringify(patch),
      },
    );
  },

  // -------- Phase 1 plan 01e — queue surface (5 new methods) ----------------

  /** POST /q/create — returns queue_id + queue_api_key (shown ONCE).
   *  When GOPIGEON_API_KEY is set it is sent as the Bearer token, and the
   *  backend creates the queue owned by that account (result.owned = true).
   *  subscribe_form_to_queue only accepts an owned queue. Without the key the
   *  queue is anonymous, as before. */
  async createQueue(
    consumers: string[],
    options?: CreateQueueOptions,
  ): Promise<CreateQueueResult> {
    return request<CreateQueueResult>("/q/create", {
      method: "POST",
      contentType: "application/json",
      bearer: apiKey() || undefined,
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

  /** GET /q/{id}/pull — requires GOPIGEON_QUEUE_API_KEY.
   *  cursor undefined → the parameter is omitted and the backend resumes
   *  after the last seq this consumer acked. Pass 0 to re-read from the start. */
  async pullQueue(
    queueId: string,
    consumerId: string,
    cursor?: number,
    limit: number = 10,
  ): Promise<PullQueueResult> {
    const key = queueApiKey();
    if (!key) throw new GopigeonError(0, null, "GOPIGEON_QUEUE_API_KEY not set");
    const qs = new URLSearchParams({
      consumer_id: consumerId,
      limit: String(limit),
    });
    if (cursor !== undefined) qs.set("cursor", String(cursor));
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

  // -------- Outbound (0.7.0) — all on GOPIGEON_GRANT_KEY ---------------------
  //
  // Each returns {status, body}: the HTTP status and the API's JSON, untouched.
  // A non-2xx answer throws GopigeonError with the same two (status, body).

  /** POST /api/messages (scope messages:send). 202 stored as queued or
   *  pending_approval; 200 for a dry run or an idempotent replay; 422 (thrown)
   *  when the message was stored as blocked. opts.dryRun appends ?dry_run=1:
   *  every check runs and nothing is written or sent.
   *
   *  The backend compares a repeated Idempotency-Key by the hash of the raw
   *  body, so the body is built key by key in one fixed order: the same input
   *  always serializes to the same bytes. */
  async sendMessage(
    body: SendMessageBody,
    opts?: SendMessageOptions,
  ): Promise<OutboundAnswer<MessageRow | DryRunResult>> {
    const wire: Record<string, unknown> = {};
    const order: Array<keyof SendMessageBody> = [
      "to",
      "contact_id",
      "template",
      "variables",
      "subject",
      "text",
      "html",
      "sender_id",
      "from",
      "reply_to",
      "metadata",
    ];
    for (const k of order) {
      if (body[k] !== undefined) wire[k] = body[k];
    }
    const headers: Record<string, string> = {};
    if (opts?.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;
    return outboundRequest<MessageRow | DryRunResult>(
      opts?.dryRun ? "/api/messages?dry_run=1" : "/api/messages",
      {
        method: "POST",
        contentType: "application/json",
        headers,
        body: JSON.stringify(wire),
      },
    );
  },

  /** GET /api/messages/:id (scope messages:read) — the message with its
   *  subject, bodies and events[]. */
  async getMessage(messageId: string): Promise<OutboundAnswer<MessageRow>> {
    return outboundRequest<MessageRow>(
      `/api/messages/${encodeURIComponent(messageId)}`,
      { method: "GET" },
    );
  },

  /** GET /api/messages?contact_id=&status=&limit=&before= (scope
   *  messages:read). Newest first, no bodies. With contact_id this is the
   *  thread with one person. `before` is the OUT-25 cursor. */
  async listMessages(
    opts: ListMessagesOptions = {},
  ): Promise<OutboundAnswer<ListMessagesResult>> {
    const qs = new URLSearchParams();
    if (opts.contact_id) qs.set("contact_id", opts.contact_id);
    if (opts.status) qs.set("status", opts.status);
    if (opts.limit !== undefined) qs.set("limit", String(opts.limit));
    if (opts.before) qs.set(OUT25.listBeforeParam, opts.before);
    const q = qs.toString();
    return outboundRequest<ListMessagesResult>(
      `/api/messages${q ? "?" + q : ""}`,
      { method: "GET" },
    );
  },

  /** The contact that has this email address or external_ref, or null.
   *  GET /api/contacts?email= or ?external_ref= is an exact lookup that
   *  answers one contact or none. The answer is still checked here: a backend
   *  that ignores the parameter answers with unrelated contacts, and none of
   *  those may be taken for the person asked about. On such a backend a miss
   *  here is settled by the create that follows (409 with contact_id). */
  async findContact(
    by: "email" | "external_ref",
    value: string,
  ): Promise<ContactRow | null> {
    const wanted = by === "email" ? value.trim().toLowerCase() : value;
    const res = await outboundRequest<{ contacts?: unknown }>(
      contactLookupPath(by, wanted),
      { method: "GET" },
    );
    const rows = Array.isArray(res.body?.contacts)
      ? (res.body.contacts as ContactRow[])
      : [];
    return rows.find((c) => contactMatches(c, by, wanted)) ?? null;
  },

  /** GET /api/contacts/:id (scope messages:read) — contact with consents[]. */
  async getContact(contactId: string): Promise<OutboundAnswer<ContactRow>> {
    return outboundRequest<ContactRow>(
      `/api/contacts/${encodeURIComponent(contactId)}`,
      { method: "GET" },
    );
  },

  /** POST /api/contacts (scope messages:send) -> 201. A duplicate is a 409
   *  (thrown); see conflictContactId for the id it may name. */
  async createContact(
    body: CreateContactBody,
  ): Promise<OutboundAnswer<ContactRow>> {
    return outboundRequest<ContactRow>("/api/contacts", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  },

  /** PATCH /api/contacts/:id (scope messages:send). Only the keys present are
   *  written; `is_internal: false` is a real write (the backend tells a false
   *  from a missing key). A consent object appends a row. */
  async updateContact(
    contactId: string,
    patch: UpdateContactPatch,
  ): Promise<OutboundAnswer<ContactRow>> {
    return outboundRequest<ContactRow>(
      `/api/contacts/${encodeURIComponent(contactId)}`,
      {
        method: "PATCH",
        contentType: "application/json",
        body: JSON.stringify(patch),
      },
    );
  },

  /** GET /api/templates (scope messages:send). */
  async listTemplates(): Promise<OutboundAnswer<ListTemplatesResult>> {
    return outboundRequest<ListTemplatesResult>("/api/templates", {
      method: "GET",
    });
  },

  /** GET /api/templates/:id-or-name (scope messages:send). */
  async getTemplate(idOrName: string): Promise<OutboundAnswer<TemplateRow>> {
    return outboundRequest<TemplateRow>(
      `/api/templates/${encodeURIComponent(idOrName)}`,
      { method: "GET" },
    );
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

/** Expose hasGrantKey for the outbound tools. True only for GOPIGEON_GRANT_KEY;
 *  GOPIGEON_API_KEY being set does not make this true. */
export function hasGrantKey(): boolean {
  return Boolean(grantKey());
}

/** True when GOPIGEON_GRANT_KEY has the shape of a grant key (gk_...). The API
 *  treats anything else as "not a grant key" and answers 401. */
export function grantKeyLooksValid(): boolean {
  const key = grantKey();
  return Boolean(key && key.startsWith("gk_"));
}

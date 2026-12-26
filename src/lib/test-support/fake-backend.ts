/**
 * An in-memory stand-in for everything the sync talks to over HTTP: the
 * database API, Supabase Auth and the calendar feeds. It replaces the global
 * `fetch`, so tests run the real Supabase client and the real code above it
 * without mocking any module. Any request it doesn't expect is refused and
 * nothing ever reaches the network.
 *
 * It applies the filters, columns and upsert keys it is sent, so dropping a
 * `user_id` filter or selecting an extra column shows up in a test. It does
 * NOT model Row Level Security, grants or database functions: those are
 * covered by scripts/adversarial-test-matrix.ts against a real database.
 *
 * Test-only; never import it from app code.
 */
import { randomBytes } from "node:crypto";
import { format } from "node:util";

// supabaseAdmin is built once per process, so this has to stay the same.
const SUPABASE_URL = "https://supabase.test";

export type Row = Record<string, unknown>;
export type DbRequest = { method: string; target: string; params: URLSearchParams; body: unknown };
type DbError = { message: string; code: string };
type Responder = (init: RequestInit | undefined) => Response | Promise<Response>;

const TABLE_DEFAULTS: Record<string, Row> = {
  events: { source: "ics_sync", actual_hours_logged: null, completed_at: null },
};

const json = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Splits on commas that aren't inside brackets: "id, courses!inner(code, name)". */
const splitColumns = (select: string) => select.split(/,(?![^(]*\))/).map((c) => c.trim());

export function installFakeBackend() {
  const tables: Record<string, Row[]> = {
    calendar_sources: [],
    courses: [],
    events: [],
    notification_preferences: [],
    sync_runs: [],
    users: [],
    week_scores: [],
  };
  const requests: DbRequest[] = [];
  const outbound: string[] = [];
  const logs: string[] = [];
  const web = new Map<string, Responder>();
  const rpc: Record<string, (args: Row) => unknown> = {};
  const sessions = new Map<string, string>();
  const deletedAuthUsers: string[] = [];
  let nextId = 1;

  const backend = {
    tables,
    /** Every database request, in order. */
    requests,
    /** Every URL fetched that isn't Supabase, in order. */
    outbound,
    /** Everything written to the console. */
    logs,
    /** Responses for URLs outside Supabase: calendar feeds, heartbeat, alerts. */
    web,
    /** Database functions by name; return a value or throw a DbError. */
    rpc,
    /** Access token to user id, for tokens Supabase Auth accepts. */
    sessions,
    deletedAuthUsers,
    /** Makes matching database requests fail. */
    failWhen: (_request: DbRequest): DbError | undefined => undefined,
    /** Set to make Supabase Auth refuse to delete a user. */
    deleteUserError: undefined as string | undefined,
    restore,
  };

  function matches(table: string, row: Row, params: URLSearchParams): boolean {
    for (const [key, filter] of params) {
      if (["select", "order", "columns", "on_conflict", "limit"].includes(key)) continue;
      const course = tables["courses"]!.find((c) => c["id"] === row["course_id"]);
      const actual = key.startsWith("courses.") ? course?.[key.slice(8)] : row[key];
      const [, op, value] = /^(eq|in|lt)\.(.*)$/s.exec(filter) ?? [];
      if (op === "eq" && String(actual) === value) continue;
      if (op === "in" && value!.slice(1, -1).split(",").includes(String(actual))) continue;
      if (op === "lt" && String(actual) < value!) continue;
      if (!op) throw new Error(`fake backend: unsupported filter ${table}.${key}=${filter}`);
      return false;
    }
    return true;
  }

  function project(row: Row, select: string | null): Row {
    if (!select || select === "*") return row;
    return Object.fromEntries(
      splitColumns(select).map((column) => {
        const embed = /^courses!inner\((.*)\)$/.exec(column);
        if (!embed) return [column, row[column] ?? null];
        const course = tables["courses"]!.find((c) => c["id"] === row["course_id"]);
        return ["courses", project(course ?? {}, embed[1]!)];
      }),
    );
  }

  function write(table: string, body: unknown, conflict: string | null): Row[] {
    const keys = conflict?.split(",");
    return (Array.isArray(body) ? body : [body]).map((input: Row) => {
      const existing = keys && tables[table]!.find((r) => keys.every((k) => r[k] === input[k]));
      if (existing) return Object.assign(existing, input);
      const row = { id: `${table}-new-${nextId++}`, ...TABLE_DEFAULTS[table], ...input };
      tables[table]!.push(row);
      return row;
    });
  }

  function database(request: DbRequest, headers: Headers): Response {
    requests.push(request);
    const failure = backend.failWhen(request);
    if (failure) return json(failure, 400);

    const { method, target, params, body } = request;
    if (target.startsWith("rpc/")) {
      const fn = rpc[target.slice(4)];
      if (!fn) throw new Error(`fake backend: no database function ${target}`);
      return json(fn(body as Row));
    }

    const all = tables[target];
    if (!all) throw new Error(`fake backend: no table ${target}`);
    let rows: Row[];
    if (method === "POST") rows = write(target, body, params.get("on_conflict"));
    else rows = all.filter((row) => matches(target, row, params));
    if (method === "PATCH") rows.forEach((row) => Object.assign(row, body));
    if (method === "DELETE") tables[target] = all.filter((row) => !rows.includes(row));

    const wantsRows = method === "GET" || headers.get("prefer")?.includes("representation");
    if (!wantsRows) return json(null, 204);
    const out = rows.map((row) => project(row, params.get("select")));
    if (!headers.get("accept")?.includes("vnd.pgrst.object")) return json(out);
    if (out.length === 1) return json(out[0]);
    const details = `The result contains ${out.length} rows`;
    return json({ code: "PGRST116", message: "Cannot coerce the result", details }, 406);
  }

  function auth(method: string, path: string, headers: Headers): Response {
    if (method === "GET" && path === "user") {
      const id = sessions.get(headers.get("authorization")?.replace("Bearer ", "") ?? "");
      return id ? json({ id }) : json({ code: "bad_jwt", message: "invalid JWT" }, 403);
    }
    if (method === "DELETE" && path.startsWith("admin/users/")) {
      if (backend.deleteUserError) return json({ message: backend.deleteUserError }, 500);
      deletedAuthUsers.push(path.slice("admin/users/".length));
      return json({});
    }
    throw new Error(`fake backend: unexpected auth request ${method} ${path}`);
  }

  async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === SUPABASE_URL) {
      const headers = new Headers(init?.headers);
      const method = init?.method ?? "GET";
      const [, service, , ...path] = url.pathname.split("/");
      if (service === "auth") return auth(method, path.join("/"), headers);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      return database({ method, target: path.join("/"), params: url.searchParams, body }, headers);
    }
    outbound.push(url.href);
    const respond = web.get(url.href);
    if (!respond) throw new Error(`fake backend: unexpected request to ${url.href}`);
    return respond(init);
  }

  const env: Record<string, string | undefined> = {
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: "fake-service-role-key",
    SUPABASE_PUBLISHABLE_KEY: "fake-publishable-key",
    ICS_URL_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
    CRON_SECRET: "fake-cron-secret",
    // Off unless a test turns them on, whatever the developer's shell has set.
    ICS_ALLOWED_HOSTS: undefined,
    HEALTHCHECK_SYNC_URL: undefined,
    RESEND_API_KEY: undefined,
    SYNC_ALERT_TO: undefined,
    SYNC_ALERT_FROM: undefined,
    LECTURER_MIN_COHORT: undefined,
  };
  const setEnv = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  const originalEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;
  const levels = ["log", "info", "warn", "error", "debug"] as const;
  const originalConsole = levels.map((level) => console[level]);

  setEnv(env);
  globalThis.fetch = fakeFetch as typeof fetch;
  for (const level of levels) {
    console[level] = (...args: unknown[]) => void logs.push(format(...args));
  }

  function restore() {
    setEnv(originalEnv);
    globalThis.fetch = originalFetch;
    levels.forEach((level, i) => (console[level] = originalConsole[i]!));
  }

  return backend;
}

export type FakeBackend = ReturnType<typeof installFakeBackend>;

/** The part of a feed link that must never be seen outside the server. */
export const FEED_SECRET = "feed-secret-token";

export const feedUrl = (student: string) =>
  `https://mystudies.iie.edu.za/d2l/le/calendar/feed/user/${student}.ics?token=${FEED_SECRET}`;

export type FeedItem = { uid: string; course?: string; title?: string; due?: string };

/** A Brightspace-shaped feed; see ics-parser.ts for the format. */
export function icsFeed(items: FeedItem[]): string {
  return [
    "BEGIN:VCALENDAR",
    ...items.flatMap(({ uid, course = "PROG6221", title = uid, due = "20270301T215900Z" }) => [
      "BEGIN:VEVENT",
      `UID:${uid}`,
      `SUMMARY:${title} - Due`,
      `LOCATION:Course ${course} 2027 FT`,
      "DESCRIPTION:Assignments:",
      `DTSTART:${due}`,
      "END:VEVENT",
    ]),
    "END:VCALENDAR",
  ].join("\r\n");
}

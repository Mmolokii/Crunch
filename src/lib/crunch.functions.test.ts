import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as reactStart from "@tanstack/react-start";
import { requestHandler } from "@tanstack/react-start/server";
import { runWithStartContext } from "@tanstack/start-storage-context";

import { decryptIcsUrl, encryptIcsUrl } from "./ics-encryption";
import { GENERIC_ERROR_MESSAGE } from "./server-errors";
import {
  FEED_SECRET,
  feedUrl,
  icsFeed,
  installFakeBackend,
  type FakeBackend,
} from "./test-support/fake-backend";

/**
 * Runs each server function the way the server does: the real auth middleware,
 * then its validator, then its handler.
 *
 * The build rewrites `.handler(fn)` to `.handler(clientStub, fn)`. Tests load
 * the file unbuilt, so createServerFn is wrapped to do the same while the module
 * loads, then put back. Only this file imports crunch.functions.
 */
let functions: typeof import("./crunch.functions");

type Builder = Record<"middleware" | "validator", (arg: unknown) => Builder> & {
  handler: (...fns: unknown[]) => unknown;
};

const likeTheBuild = (builder: Builder): Builder => ({
  middleware: (m) => likeTheBuild(builder.middleware(m)),
  validator: (v) => likeTheBuild(builder.validator(v)),
  handler: (fn) => builder.handler(() => {}, fn),
});

beforeAll(async () => {
  const real = reactStart.createServerFn as unknown as (...args: unknown[]) => Builder;
  // The builder calls createServerFn again with a second argument at each step;
  // only the first call, the one in crunch.functions, needs wrapping.
  const wrapped = spyOn(reactStart, "createServerFn").mockImplementation(((...args: unknown[]) =>
    args.length > 1 ? real(...args) : likeTheBuild(real(...args))) as never);
  functions = await import("./crunch.functions");
  wrapped.mockRestore();
});

const ANA = "11111111-1111-4111-8111-111111111111";
const EVENT = "22222222-2222-4222-8222-222222222222";
const COURSE = "33333333-3333-4333-8333-333333333333";

let backend: FakeBackend;

beforeEach(() => {
  backend = installFakeBackend();
});

afterEach(() => {
  backend.restore();
  expect(backend.logs.join("\n")).not.toContain(FEED_SECRET);
});

const secondsAgo = (seconds: number) => Math.floor(Date.now() / 1000) - seconds;

/** An access token Supabase Auth accepts for Ana, with these extra claims. */
function tokenFor(claims: Record<string, unknown> = {}): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const payload = { sub: ANA, exp: secondsAgo(-3600), ...claims };
  const token = `${part({ alg: "HS256", typ: "JWT" })}.${part(payload)}.${part("signature")}`;
  backend.sessions.set(token, ANA);
  return token;
}

/** Calls a server function; resolves to its result or throws its error. */
async function call<T>(
  fn: (...args: never[]) => Promise<T>,
  data?: unknown,
  token: string | null = tokenFor(),
): Promise<T> {
  const { __executeServer } = fn as unknown as {
    __executeServer: (opts: unknown) => Promise<{ result: T; error?: unknown }>;
  };
  const request = new Request("https://crunch.test/_serverFn/x", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  let outcome: { result: T; error?: unknown } | undefined;
  await requestHandler(async () => {
    outcome = await runWithStartContext(
      {
        getRouter: () => {
          throw new Error("no router in tests");
        },
        request,
        startOptions: {},
        contextAfterGlobalMiddlewares: {},
        executedRequestMiddlewares: new Set(),
        handlerType: "serverFn",
      } as Parameters<typeof runWithStartContext>[0],
      () => __executeServer({ data, context: {} }),
    );
    return new Response();
  })(request, undefined as never);
  if (outcome!.error) throw outcome!.error;
  return outcome!.result;
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected the call to fail");
    },
    (error: Error) => error,
  );

function connectAna() {
  backend.tables["calendar_sources"] = [
    {
      id: "src-ana",
      user_id: ANA,
      ics_url_encrypted: encryptIcsUrl(feedUrl("ana")),
      last_synced_at: "2026-01-01T00:00:00Z",
    },
  ];
}

describe("signing in", () => {
  test("every server function refuses a caller without a valid session, before any query", async () => {
    const all = Object.entries(functions).filter(([, value]) => "__executeServer" in value);
    expect(all.length).toBeGreaterThan(10);
    const forged = tokenFor({ amr: [{ method: "password", timestamp: secondsAgo(1) }] });
    backend.sessions.clear();
    for (const [name, fn] of all) {
      for (const token of [null, forged]) {
        const error = await failure(call(fn as never, undefined, token));
        expect(`${name}: ${error.message}`).toStartWith(`${name}: Unauthorized`);
      }
    }
    expect(backend.requests).toEqual([]);
  });
});

describe("input validation", () => {
  const dueDate = {
    courseId: COURSE,
    title: "Class Test 1",
    dueAt: "2027-03-01T10:00:00+02:00",
    type: "exam",
    estimatedHours: 5,
    isHighStakes: true,
  };

  test.each<[keyof typeof functions, string, unknown]>([
    ["saveCalendarSource", "a missing link", {}],
    ["saveCalendarSource", "a blank link", { icsUrl: "   " }],
    ["saveCalendarSource", "a huge link", { icsUrl: "x".repeat(2049) }],
    ["logActualHours", "negative hours", { eventId: EVENT, hours: -1 }],
    ["logActualHours", "impossible hours", { eventId: EVENT, hours: 201 }],
    ["logActualHours", "hours that aren't a number", { eventId: EVENT, hours: "3" }],
    ["logActualHours", "an id that isn't one", { eventId: "1 or 1=1", hours: 3 }],
    ["deleteMyAccount", "no confirmation", {}],
    ["deleteMyAccount", "a confirmation in the wrong case", { confirm: "delete" }],
    ["getCohortWeeks", "an empty course code", { code: "" }],
    ["getLecturerDueDates", "a huge course code", { code: "x".repeat(65) }],
    ["upsertDueDate", "a blank title", { ...dueDate, title: "  " }],
    ["upsertDueDate", "a date that isn't one", { ...dueDate, dueAt: "next Tuesday" }],
    ["upsertDueDate", "an unknown type", { ...dueDate, type: "party" }],
    ["upsertDueDate", "a course id that isn't one", { ...dueDate, courseId: "PROG6221" }],
    ["deleteDueDate", "an id that isn't one", { eventId: "all" }],
  ])("%s refuses %s without touching the database", async (name, _, data) => {
    // Fresh enough to delete an account, so only validation can refuse it.
    const token = tokenFor({ amr: [{ method: "password", timestamp: secondsAgo(1) }] });
    const error = await failure(call(functions[name] as never, data, token));
    expect(error.name).toBe("ZodError");
    expect(backend.requests).toEqual([]);
    expect(backend.deletedAuthUsers).toEqual([]);
  });

  test("a due date is trimmed and stored as an exact moment, whatever its timezone", async () => {
    let sent: unknown;
    backend.rpc["lecturer_upsert_due_date"] = (args) => ((sent = args), EVENT);
    await call(functions.upsertDueDate, { ...dueDate, title: "  Class Test 1 " });
    expect(sent).toEqual({
      _course_id: COURSE,
      _title: "Class Test 1",
      _due_at: "2027-03-01T08:00:00.000Z",
      _type: "exam",
      _estimated_hours: 5,
      _is_high_stakes: true,
    });
  });
});

describe("deleteMyAccount", () => {
  const confirm = { confirm: "DELETE" };

  test.each<[string, Record<string, unknown>]>([
    ["an old password sign-in", { amr: [{ method: "password", timestamp: secondsAgo(3600) }] }],
    ["a recent sign-in by email link", { amr: [{ method: "otp", timestamp: secondsAgo(5) }] }],
    ["no record of how they signed in", {}],
  ])("deletes nothing after %s", async (_, claims) => {
    expect(await call(functions.deleteMyAccount, confirm, tokenFor(claims))).toEqual({ ok: false });
    expect(backend.deletedAuthUsers).toEqual([]);
  });

  test("the request can't vouch for itself: only the token's claims count", async () => {
    const data = {
      ...confirm,
      claims: { amr: [{ method: "password", timestamp: secondsAgo(1) }] },
    };
    expect(await call(functions.deleteMyAccount, data)).toEqual({ ok: false });
    expect(backend.deletedAuthUsers).toEqual([]);
  });

  const recent = () => tokenFor({ amr: [{ method: "password", timestamp: secondsAgo(5) }] });

  test("deletes the caller, and only the caller, just after a password sign-in", async () => {
    const data = { ...confirm, userId: "someone-else" };
    expect(await call(functions.deleteMyAccount, data, recent())).toEqual({ ok: true });
    expect(backend.deletedAuthUsers).toEqual([ANA]);
  });

  test("doesn't claim success when the delete fails", async () => {
    backend.deleteUserError = "internal auth detail";
    const error = await failure(call(functions.deleteMyAccount, confirm, recent()));
    expect(error.message).toBe(GENERIC_ERROR_MESSAGE);
  });
});

describe("the saved feed link stays on the server", () => {
  test("getCalendarSource says only that a calendar is connected and when it synced", async () => {
    connectAna();
    expect(await call(functions.getCalendarSource)).toEqual({
      id: "src-ana",
      lastSyncedAt: "2026-01-01T00:00:00Z",
    });
  });

  test("getCalendarSource is null for a student without one", async () => {
    expect(await call(functions.getCalendarSource)).toBeNull();
  });

  test("exportMyData has the student's own data, and never the link, even encrypted", async () => {
    connectAna();
    backend.tables["users"] = [
      { id: ANA, email: "ana@myemeris.edu.za", role: "student" },
      { id: "ben", email: "ben@myemeris.edu.za", role: "student" },
    ];
    backend.tables["courses"] = [
      { id: "ana-prog", user_id: ANA, code: "PROG6221", name: "Programming 2A" },
      { id: "ben-prog", user_id: "ben", code: "PROG6221", name: "Ben's course" },
    ];
    backend.tables["events"] = [
      { id: "a", course_id: "ana-prog", title: "Ana's task", actual_hours_logged: 2 },
      { id: "b", course_id: "ben-prog", title: "Ben's task" },
    ];

    const data = await call(functions.exportMyData);

    expect(data).toMatchObject({
      account: { email: "ana@myemeris.edu.za" },
      calendarFeed: { connected: true, lastSyncedAt: "2026-01-01T00:00:00Z" },
      courses: [{ code: "PROG6221", name: "Programming 2A" }],
      events: [{ title: "Ana's task", courseCode: "PROG6221", actual_hours_logged: 2 }],
    });
    const text = JSON.stringify(data);
    expect(text).not.toContain("Ben");
    expect(text).not.toContain(FEED_SECRET);
    expect(text).not.toContain(
      backend.tables["calendar_sources"]![0]!["ics_url_encrypted"] as string,
    );
  });

  test("exportMyData fails rather than handing over an incomplete file", async () => {
    backend.failWhen = (r) =>
      r.target === "week_scores" ? { code: "XX000", message: "internal detail" } : undefined;
    const error = await failure(call(functions.exportMyData));
    expect(error.message).toBe(GENERIC_ERROR_MESSAGE);
  });
});

describe("saveCalendarSource", () => {
  let claims: Record<string, unknown>[];
  beforeEach(() => {
    claims = [];
    backend.rpc["claim_calendar_sync"] = (args) => {
      claims.push(args);
      connectAna();
      return [{ source_id: "src-ana", retry_in_seconds: 0 }];
    };
  });

  test("stores the link encrypted, for the signed-in student, and syncs it", async () => {
    backend.web.set(feedUrl("ana"), () => new Response(icsFeed([{ uid: "task" }])));
    const result = await call(functions.saveCalendarSource, {
      icsUrl: ` ${feedUrl("ana")} `,
      userId: "someone-else",
    });

    expect(result).toEqual({
      status: "ok",
      coursesTouched: 1,
      eventsUpserted: 1,
      eventsRemoved: 0,
    });
    expect(claims).toHaveLength(1);
    expect(claims[0]!["_user_id"]).toBe(ANA);
    const stored = claims[0]!["_new_ics_url_encrypted"] as string;
    expect(stored).not.toContain(FEED_SECRET);
    expect(decryptIcsUrl(stored)).toBe(feedUrl("ana"));
  });

  test("a link to anywhere else is refused without using up the student's sync", async () => {
    const icsUrl = "https://evil.example/d2l/le/calendar/feed/user/x.ics";
    expect(await call(functions.saveCalendarSource, { icsUrl })).toEqual({ status: "invalid_url" });
    expect(claims).toEqual([]);
    expect(backend.outbound).toEqual([]);
  });

  test("a failed save is an error, never a sync result", async () => {
    backend.rpc["claim_calendar_sync"] = () => [];
    const error = await failure(call(functions.saveCalendarSource, { icsUrl: feedUrl("ana") }));
    expect(error.message).toBe(GENERIC_ERROR_MESSAGE);
    expect(backend.outbound).toEqual([]);
  });
});

describe("the sync limit", () => {
  test("neither saving nor Sync now fetches anything during the wait", async () => {
    connectAna();
    backend.rpc["claim_calendar_sync"] = () => [{ source_id: "src-ana", retry_in_seconds: 25 }];
    const wait = { status: "cooldown", retryInSeconds: 25 } as const;
    expect(await call(functions.syncCalendarNow)).toEqual(wait);
    expect(await call(functions.saveCalendarSource, { icsUrl: feedUrl("ana") })).toEqual(wait);
    expect(backend.outbound).toEqual([]);
  });

  test("Sync now says when no calendar is connected", async () => {
    backend.rpc["claim_calendar_sync"] = () => [];
    expect(await call(functions.syncCalendarNow)).toEqual({ status: "no_source" });
  });
});

describe("what the student sees", () => {
  test("zero logged hours stay different from none, and completion comes from its date", async () => {
    backend.tables["courses"] = [{ id: "c", code: null, name: "Programming 2A" }];
    backend.tables["events"] = [
      { id: "a", course_id: "c", actual_hours_logged: "0", completed_at: "2026-01-01T00:00:00Z" },
      { id: "b", course_id: "c", actual_hours_logged: null, completed_at: null },
    ];
    expect(await call(functions.getMyEvents)).toMatchObject([
      { id: "a", courseCode: "—", actualHoursLogged: 0, completed: true },
      { id: "b", actualHoursLogged: null, completed: false },
    ]);
  });

  test("logActualHours passes on our own message, but not a raw database one", async () => {
    const log = () => failure(call(functions.logActualHours, { eventId: EVENT, hours: 3 }));
    backend.failWhen = () => ({ code: "P0001", message: "Event not found" });
    expect((await log()).message).toBe("Event not found");
    backend.failWhen = () => ({ code: "42501", message: "permission denied for table events" });
    expect((await log()).message).toBe(GENERIC_ERROR_MESSAGE);
  });
});

describe("getCohortWeeks", () => {
  test.each([
    [undefined, 8],
    ["2", 8],
    ["not a number", 8],
    ["12", 12],
  ])("with LECTURER_MIN_COHORT=%s asks for groups of at least %d", async (setting, expected) => {
    if (setting !== undefined) process.env["LECTURER_MIN_COHORT"] = setting;
    let sent: unknown;
    backend.rpc["lecturer_cohort_weeks"] = (args) => ((sent = args), []);
    expect(await call(functions.getCohortWeeks, { code: "PROG6221" })).toEqual({
      minCohort: expected,
      weeks: [],
    });
    expect(sent).toEqual({ _code: "PROG6221", _min_cohort: expected });
  });
});

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { runCalendarSync } from "./calendar-sync";
import { encryptIcsUrl } from "./ics-encryption";
import { GENERIC_ERROR_MESSAGE } from "./server-errors";
import {
  FEED_SECRET,
  feedUrl,
  icsFeed,
  installFakeBackend,
  type FakeBackend,
  type Row,
} from "./test-support/fake-backend";

const FEED = feedUrl("ana");
const LAST_SYNC = "2026-01-01T00:00:00.000Z";
const FIVE_MB = 5 * 1024 * 1024;

let backend: FakeBackend;

function event(id: string, overrides: Row = {}): Row {
  return {
    id,
    course_id: "ana-prog",
    external_uid: id,
    title: id,
    due_at: "2027-03-01T21:59:00.000Z",
    type: "problem_set",
    source: "ics_sync",
    actual_hours_logged: null,
    completed_at: null,
    ...overrides,
  };
}

beforeEach(() => {
  backend = installFakeBackend();
  backend.tables["calendar_sources"] = [
    {
      id: "src-ana",
      user_id: "ana",
      ics_url_encrypted: encryptIcsUrl(FEED),
      last_synced_at: LAST_SYNC,
    },
  ];
  backend.tables["courses"] = [
    { id: "ana-prog", user_id: "ana", code: "PROG6221", name: "Programming 2A" },
    { id: "ben-prog", user_id: "ben", code: "PROG6221", name: "Programming 2A" },
  ];
  backend.tables["events"] = [
    event("in-feed"),
    event("left-feed"),
    event("left-feed-with-hours", { actual_hours_logged: 2 }),
    event("left-feed-completed", { completed_at: LAST_SYNC }),
    event("added-by-lecturer", { source: "manual" }),
    event("bens-event", { course_id: "ben-prog" }),
  ];
});

afterEach(() => {
  backend.restore();
  // Whatever a test did, the link never reached the logs.
  expect(backend.logs.join("\n")).not.toContain(FEED_SECRET);
});

const serveFeed = (body: string, init?: ResponseInit) =>
  backend.web.set(FEED, () => new Response(body, init));
const eventIds = () => backend.tables["events"]!.map((e) => e["id"]);
const lastSynced = () => backend.tables["calendar_sources"]![0]!["last_synced_at"];

describe("a feed that loads", () => {
  test("adds and updates what's in it, and removes only untouched events that left it", async () => {
    serveFeed(
      icsFeed([
        { uid: "in-feed", title: "Renamed task", due: "20270315T100000Z" },
        { uid: "brand-new", course: "CLDV6212" },
      ]),
    );

    expect(await runCalendarSync("src-ana")).toEqual({
      status: "ok",
      coursesTouched: 2,
      eventsUpserted: 2,
      eventsRemoved: 1,
    });

    const events = backend.tables["events"]!;
    expect(eventIds()).toEqual([
      "in-feed",
      "left-feed-with-hours",
      "left-feed-completed",
      "added-by-lecturer",
      "bens-event",
      expect.stringContaining("events-new"),
    ]);
    expect(events[0]).toMatchObject({
      title: "Renamed task",
      due_at: "2027-03-15T10:00:00.000Z",
    });
    const newCourse = backend.tables["courses"]!.find((c) => c["code"] === "CLDV6212");
    expect(newCourse).toMatchObject({ user_id: "ana" });
    expect(events.at(-1)).toMatchObject({ external_uid: "brand-new", course_id: newCourse!["id"] });
    expect(Date.parse(lastSynced() as string)).toBeGreaterThan(Date.parse(LAST_SYNC));
  });

  test("keeps the hours and completion a student recorded on an event still in it", async () => {
    backend.tables["events"] = [
      event("in-feed", { actual_hours_logged: 4.5, completed_at: LAST_SYNC }),
    ];
    serveFeed(icsFeed([{ uid: "in-feed", title: "Renamed task" }]));

    await runCalendarSync("src-ana");

    expect(backend.tables["events"]).toEqual([
      expect.objectContaining({
        title: "Renamed task",
        actual_hours_logged: 4.5,
        completed_at: LAST_SYNC,
      }),
    ]);
  });

  test("removes a whole semester's stale events in batches of at most 100", async () => {
    backend.tables["events"] = [
      event("in-feed"),
      ...Array.from({ length: 250 }, (_, i) => event(`old-${i}`)),
    ];
    serveFeed(icsFeed([{ uid: "in-feed" }]));

    expect(await runCalendarSync("src-ana")).toMatchObject({ eventsRemoved: 250 });

    expect(eventIds()).toEqual(["in-feed"]);
    const deletes = backend.requests.filter((r) => r.method === "DELETE");
    expect(deletes.map((r) => r.params.get("id")!.split(",").length)).toEqual([100, 100, 50]);
  });

  test("follows a redirect to another allowed feed address", async () => {
    const moved = feedUrl("ana-moved");
    backend.web.set(FEED, () => new Response(null, { status: 302, headers: { location: moved } }));
    backend.web.set(moved, () => new Response(icsFeed([{ uid: "in-feed" }])));

    expect(await runCalendarSync("src-ana")).toMatchObject({ status: "ok" });
    expect(backend.outbound).toEqual([FEED, moved]);
  });
});

describe("a feed that can't be used changes nothing", () => {
  const redirectTo = (location: string) => () =>
    new Response(null, { status: 302, headers: { location } });

  // Just over the limit and otherwise a valid feed, with no content-length to
  // give it away, so only counting the bytes as they arrive can refuse it.
  const unannouncedLargeBody = () => {
    const chunks = [icsFeed([{ uid: "in-feed" }]), ...Array(6).fill("\n".repeat(1024 * 1024))];
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk === undefined) controller.close();
        else controller.enqueue(new TextEncoder().encode(chunk));
      },
    });
  };

  test.each<[string, string, () => Response | Promise<Response>]>([
    [
      "the network fails",
      "unreachable",
      () => Promise.reject(new Error(`Unable to connect to ${FEED}`)),
    ],
    ["Brightspace is down", "unreachable", () => new Response("down", { status: 503 })],
    ["the link was revoked", "unreachable", () => new Response("no", { status: 403 })],
    [
      "an error page contains a calendar",
      "unreachable",
      () => new Response(icsFeed([{ uid: "x" }]), { status: 500 }),
    ],
    ["it redirects nowhere", "unreachable", () => new Response(null, { status: 302 })],
    ["it redirects in a loop", "unreachable", redirectTo(FEED)],
    [
      "it says it's too large",
      "unreachable",
      () =>
        new Response(icsFeed([{ uid: "in-feed" }]), {
          headers: { "content-length": String(FIVE_MB + 1) },
        }),
    ],
    ["it's too large without saying so", "unreachable", () => new Response(unannouncedLargeBody())],
    [
      "it's a sign-in page",
      "invalid_url",
      () => new Response("<!doctype html><title>Sign in</title>"),
    ],
    ["the response is blank", "invalid_url", () => new Response("")],
    ["the calendar is empty", "empty", () => new Response(icsFeed([]))],
    [
      "no event belongs to a course",
      "empty",
      () => new Response(icsFeed([{ uid: "x", course: "Holiday" }])),
    ],
  ])("when %s (%s)", async (_, status, respond) => {
    backend.web.set(FEED, respond);
    const before = structuredClone(backend.tables);

    expect(await runCalendarSync("src-ana")).toEqual({ status } as never);

    expect(backend.tables).toEqual(before);
    // The stored link is all it read; it never got as far as a write.
    expect(backend.requests.map((r) => `${r.method} ${r.target}`)).toEqual([
      "GET calendar_sources",
    ]);
  });

  test.each([
    ["another host", "https://evil.example/d2l/le/calendar/feed/user/x.ics"],
    ["the cloud metadata address", "http://169.254.169.254/latest/meta-data/"],
    ["plain http", "http://mystudies.iie.edu.za/d2l/le/calendar/feed/user/x.ics"],
  ])("when it redirects to %s, which is never fetched", async (_, target) => {
    backend.web.set(FEED, redirectTo(target));
    backend.web.set(target, () => new Response(icsFeed([{ uid: "planted" }])));
    const before = structuredClone(backend.tables);

    expect(await runCalendarSync("src-ana")).toEqual({ status: "unreachable" });

    expect(backend.outbound).toEqual([FEED]);
    expect(backend.tables).toEqual(before);
  });

  test("when the stored link isn't an allowed address, which is never fetched", async () => {
    const elsewhere = `https://evil.example/feed.ics?token=${FEED_SECRET}`;
    backend.tables["calendar_sources"]![0]!["ics_url_encrypted"] = encryptIcsUrl(elsewhere);
    backend.web.set(elsewhere, () => new Response(icsFeed([{ uid: "planted" }])));
    const before = structuredClone(backend.tables);

    expect(await runCalendarSync("src-ana")).toEqual({ status: "invalid_url" });

    expect(backend.outbound).toEqual([]);
    expect(backend.tables).toEqual(before);
  });

  test("when the stored link can't be decrypted", async () => {
    backend.tables["calendar_sources"]![0]!["ics_url_encrypted"] = "not-our-ciphertext";
    const before = structuredClone(backend.tables);

    expect(await runCalendarSync("src-ana")).toEqual({ status: "invalid_url" });

    expect(backend.outbound).toEqual([]);
    expect(backend.tables).toEqual(before);
  });

  test.each(["before answering", "halfway through the body"])(
    "when it hangs %s, and the sync gives up",
    async (when) => {
      // Real timers, only sooner, so the test doesn't wait out the timeout.
      const realSetTimeout = globalThis.setTimeout;
      const delays: number[] = [];
      const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
        fn: () => void,
        ms = 0,
      ) => {
        delays.push(ms);
        return realSetTimeout(fn, Math.min(ms, 20));
      }) as typeof setTimeout);
      backend.web.set(FEED, (init) => {
        const aborted = (stop: (reason: unknown) => void) =>
          init!.signal!.addEventListener("abort", () => stop(init!.signal!.reason));
        if (when === "before answering") return new Promise((_, reject) => aborted(reject));
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(icsFeed([{ uid: "in-feed" }])));
              aborted((reason) => controller.error(reason));
            },
          }),
        );
      });
      const before = structuredClone(backend.tables);

      try {
        expect(await runCalendarSync("src-ana")).toEqual({ status: "unreachable" });
      } finally {
        timers.mockRestore();
      }

      expect(delays).toContain(15_000);
      expect(backend.tables).toEqual(before);
    },
  );
});

describe("a database error part-way", () => {
  // Each step in the order it runs. Nothing may be removed until the feed's
  // own events are safely saved, and a failed sync never looks like a fresh one.
  test.each([
    ["reading the calendar", "GET calendar_sources"],
    ["saving courses", "POST courses"],
    ["saving events", "POST events"],
    ["reading existing events", "GET events"],
    ["removing stale events", "DELETE events"],
  ])("%s: throws a generic error, removes nothing, isn't marked synced", async (_, step) => {
    serveFeed(icsFeed([{ uid: "in-feed" }, { uid: "brand-new" }]));
    backend.failWhen = (r) =>
      `${r.method} ${r.target}` === step
        ? { code: "42501", message: "permission denied for table secret_table" }
        : undefined;
    const before = eventIds();

    const error = await runCalendarSync("src-ana").catch((e: unknown) => e);

    expect(error).toEqual(new Error(GENERIC_ERROR_MESSAGE));
    expect(eventIds()).toEqual(expect.arrayContaining(before));
    expect(lastSynced()).toBe(LAST_SYNC);
    expect(backend.logs.join("\n")).toContain("42501: permission denied");
  });

  test("a calendar with no owner is refused before anything is fetched", async () => {
    backend.tables["calendar_sources"]![0]!["user_id"] = null;
    const error = await runCalendarSync("src-ana").catch((e: unknown) => e);
    expect(error).toEqual(new Error(GENERIC_ERROR_MESSAGE));
    expect(backend.outbound).toEqual([]);
    expect(backend.logs.join("\n")).toContain("src-ana has no user_id");
  });
});

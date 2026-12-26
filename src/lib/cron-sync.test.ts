import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { handleNightlySync } from "./cron-sync";
import { encryptIcsUrl } from "./ics-encryption";
import { GENERIC_ERROR_MESSAGE } from "./server-errors";
import {
  FEED_SECRET,
  feedUrl,
  icsFeed,
  installFakeBackend,
  type FakeBackend,
} from "./test-support/fake-backend";

const HEARTBEAT = "https://hc-ping.com/check";
const ALERTS = "https://api.resend.com/emails";
const DAY_MS = 86_400_000;

let backend: FakeBackend;
/** Bodies posted to the heartbeat and alert services. */
let posted: Record<string, string>;

beforeEach(() => {
  backend = installFakeBackend();
  posted = {};
  process.env["HEALTHCHECK_SYNC_URL"] = HEARTBEAT;
  for (const url of [HEARTBEAT, `${HEARTBEAT}/start`, `${HEARTBEAT}/fail`, ALERTS]) {
    backend.web.set(url, (init) => {
      posted[url] = String(init?.body);
      return new Response("OK");
    });
  }
});

afterEach(() => {
  backend.restore();
  // Whatever a test did, no feed link reached the logs or an outside service.
  expect(backend.logs.join("\n")).not.toContain(FEED_SECRET);
  expect(JSON.stringify(posted)).not.toContain(FEED_SECRET);
});

/** Adds a student whose feed answers with `respond`. */
function student(name: string, respond: () => Response | Promise<Response>) {
  backend.tables["calendar_sources"]!.push({
    id: `src-${name}`,
    user_id: name,
    ics_url_encrypted: encryptIcsUrl(feedUrl(name)),
    last_synced_at: null,
  });
  backend.web.set(feedUrl(name), respond);
}

const goodFeed = () => new Response(icsFeed([{ uid: "task" }]));

const run = (authorization = `Bearer ${process.env["CRON_SECRET"]}`) =>
  handleNightlySync(
    new Request("https://crunch.test/api/cron/sync", { headers: { authorization } }),
  );

/** Which students ended the night with a synced calendar. */
const synced = () =>
  backend.tables["calendar_sources"]!.filter((s) => s["last_synced_at"]).map((s) => s["user_id"]);

const pings = () => backend.outbound.filter((url) => url.startsWith(HEARTBEAT));

describe("who may start it", () => {
  test("a wrong secret is refused before anything is read or pinged", async () => {
    student("ana", goodFeed);
    const response = await run("Bearer wrong");
    expect(response.status).toBe(401);
    expect(backend.requests).toEqual([]);
    expect(backend.outbound).toEqual([]);
  });

  test("nobody may when no secret is configured", async () => {
    delete process.env["CRON_SECRET"];
    expect((await run("Bearer undefined")).status).toBe(401);
    expect(backend.requests).toEqual([]);
  });
});

describe("a night with failures", () => {
  test("every other student still syncs, and the run is recorded with the right counts", async () => {
    student("ana", goodFeed);
    student("ben", () => Promise.reject(new Error(`Unable to connect to ${feedUrl("ben")}`)));
    student("cai", goodFeed);
    student("dee", () => new Response(icsFeed([])));
    student("eli", goodFeed);
    // Cai's sync throws rather than returning a status.
    backend.failWhen = (r) =>
      r.target === "courses" && JSON.stringify(r.body).includes('"cai"')
        ? { code: "XX000", message: "internal database detail" }
        : undefined;

    const response = await run();
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(synced()).toEqual(["ana", "eli"]);
    const failures = [
      { calendarSourceId: "src-ben", status: "unreachable" },
      { calendarSourceId: "src-cai", status: "error" },
      { calendarSourceId: "src-dee", status: "empty" },
    ];
    expect(JSON.parse(body)).toMatchObject({
      summary: { total: 5, ok: 2, failed: 3, failures },
      results: [
        { calendarSourceId: "src-ana", result: { status: "ok", eventsUpserted: 1 } },
        { calendarSourceId: "src-ben", result: { status: "unreachable" } },
        {
          calendarSourceId: "src-cai",
          result: { status: "error", message: GENERIC_ERROR_MESSAGE },
        },
        { calendarSourceId: "src-dee", result: { status: "empty" } },
        { calendarSourceId: "src-eli", result: { status: "ok" } },
      ],
    });
    expect(body).not.toContain(FEED_SECRET);
    expect(body).not.toContain("internal database detail");

    expect(backend.tables["sync_runs"]).toEqual([
      expect.objectContaining({
        total: 5,
        ok: 2,
        failed: 3,
        failures,
        finished_at: expect.any(String),
        duration_ms: expect.any(Number),
      }),
    ]);
  });

  test("the team is told: a fail ping with counts only, a log line and an email", async () => {
    process.env["RESEND_API_KEY"] = "fake-resend-key";
    process.env["SYNC_ALERT_TO"] = "team@crunch.test";
    student("ana", goodFeed);
    student("ben", () => new Response("down", { status: 503 }));

    await run();

    expect(pings()).toEqual([`${HEARTBEAT}/start`, `${HEARTBEAT}/fail`]);
    expect(posted[`${HEARTBEAT}/fail`]).toBe("total=2 ok=1 failed=1");
    expect(backend.logs.join("\n")).toContain("ATTENTION: 1 of 2 calendars failed");
    expect(posted[ALERTS]).toContain("src-ben: unreachable");
  });

  test("if the calendars can't be listed, the run is recorded as failed, not as an empty night", async () => {
    student("ana", goodFeed);
    backend.failWhen = (r) =>
      r.target === "calendar_sources"
        ? { code: "XX000", message: "internal database detail" }
        : undefined;

    const response = await run();

    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("internal database detail");
    expect(backend.tables["sync_runs"]).toEqual([
      expect.objectContaining({ ok: 0, failed: 1, finished_at: expect.any(String) }),
    ]);
    expect(pings()).toEqual([`${HEARTBEAT}/start`, `${HEARTBEAT}/fail`]);
  });
});

describe("a quiet night", () => {
  test("with no calendars, it records zeros and reports success", async () => {
    expect((await run()).status).toBe(200);
    expect(backend.tables["sync_runs"]).toEqual([
      expect.objectContaining({ total: 0, ok: 0, failed: 0, failures: [] }),
    ]);
    expect(pings()).toEqual([`${HEARTBEAT}/start`, HEARTBEAT]);
  });

  test("an empty feed is recorded but doesn't alert anyone", async () => {
    student("ana", () => new Response(icsFeed([])));
    await run();
    expect(backend.tables["sync_runs"]).toEqual([expect.objectContaining({ ok: 0, failed: 1 })]);
    expect(pings()).toEqual([`${HEARTBEAT}/start`, HEARTBEAT]);
    expect(backend.logs).toEqual([]);
  });
});

describe("the run log and heartbeat never stop the sync", () => {
  test.each(["POST", "PATCH", "DELETE"])("when %s sync_runs fails", async (method) => {
    student("ana", goodFeed);
    backend.failWhen = (r) =>
      r.target === "sync_runs" && r.method === method
        ? { code: "42501", message: "no access" }
        : undefined;
    expect((await run()).status).toBe(200);
    expect(synced()).toEqual(["ana"]);
    expect(backend.logs.join("\n")).toContain("[cron-sync] couldn't");
  });

  test("when the heartbeat service is down", async () => {
    student("ana", goodFeed);
    for (const url of [HEARTBEAT, `${HEARTBEAT}/start`]) {
      backend.web.set(url, () => Promise.reject(new Error("offline")));
    }
    expect((await run()).status).toBe(200);
    expect(synced()).toEqual(["ana"]);
    expect(backend.tables["sync_runs"]).toEqual([expect.objectContaining({ ok: 1, failed: 0 })]);
  });

  test("runs older than 90 days are pruned, newer ones kept", async () => {
    const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();
    backend.tables["sync_runs"] = [
      { id: "old", started_at: daysAgo(91) },
      { id: "recent", started_at: daysAgo(89) },
    ];
    await run();
    const ids = backend.tables["sync_runs"].map((r) => r["id"]);
    expect(ids).not.toContain("old");
    expect(ids).toContain("recent");
  });
});

test("fetches four feeds at a time, and gets through everyone", async () => {
  let inFlight = 0;
  let most = 0;
  const names = Array.from({ length: 10 }, (_, i) => `s${i}`);
  for (const name of names) {
    student(name, async () => {
      most = Math.max(most, ++inFlight);
      await Bun.sleep(5);
      inFlight--;
      return goodFeed();
    });
  }
  await run();
  expect(most).toBe(4);
  expect(synced()).toEqual(names);
});

/**
 * Pure decisions the sync makes about rows (CRU-35), kept out of
 * calendar-sync.ts so they can be unit-tested without a database.
 */
import { classifyEvent, type ClassifiedEvent, type ParsedIcsEvent } from "@/lib/ics-parser";

/** Identifies an event within one student's data: the same UID can appear in two courses. */
export const eventKey = (courseCode: string, uid: string) => `${courseCode}\u0000${uid}`;

/**
 * One row per (course, UID). A feed that repeats a UID would otherwise make
 * the bulk upsert fail ("ON CONFLICT DO UPDATE command cannot affect row a
 * second time"); the last occurrence wins, as it did with row-by-row writes.
 */
export function dedupeEvents(events: ClassifiedEvent[]): ClassifiedEvent[] {
  const byKey = new Map<string, ClassifiedEvent>();
  for (const event of events) byKey.set(eventKey(event.courseCode!, event.uid), event);
  return [...byKey.values()];
}

export type ExistingEvent = {
  id: string;
  courseCode: string;
  externalUid: string;
  source: string;
  actualHoursLogged: number | null;
  completedAt: string | null;
};

/**
 * UIDs that are in the feed but that we can't turn into an event: no usable
 * date, no course code, or a block that never ends. They haven't left the
 * feed, so they must not be treated as stale (CRU-78). A quiz's "Available"
 * markers are skipped on purpose, so they count as read.
 */
export function unreadableUids(uidsInFeed: Set<string>, parsed: ParsedIcsEvent[]): Set<string> {
  const unreadable = new Set(uidsInFeed);
  for (const event of parsed) {
    const classified = classifyEvent(event);
    if (classified && (classified.skip || classified.courseCode !== null)) {
      unreadable.delete(event.uid);
    }
  }
  return unreadable;
}

/**
 * Events that came from the feed, are no longer in it, and that the student
 * hasn't touched. An event whose UID is in `unreadable` is still in the feed,
 * so it is kept. Lecturer-added (manual) events are never removed, and
 * neither is anything with logged hours or marked complete: losing a
 * student's own record is worse than keeping a stale deadline.
 */
export function staleEventIds(
  existing: ExistingEvent[],
  inFeed: Set<string>,
  unreadable: Set<string>,
): string[] {
  return existing
    .filter(
      (e) =>
        e.source === "ics_sync" &&
        !inFeed.has(eventKey(e.courseCode, e.externalUid)) &&
        !unreadable.has(e.externalUid) &&
        e.actualHoursLogged === null &&
        e.completedAt === null,
    )
    .map((e) => e.id);
}

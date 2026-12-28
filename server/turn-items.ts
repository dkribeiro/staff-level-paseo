import type { PaseoApi } from "@getpaseo/client";
import type { TimelineItem } from "./limit-stop.ts";
import { withTimeLimit } from "./time-limit.ts";

export type TurnQuery = NonNullable<Parameters<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>[0]>;

export interface TurnPage {
  entries: ReadonlyArray<{ turnId?: string | null; item: TimelineItem; timestamp: string }>;
  hasOlder: boolean;
  startCursor: TurnQuery["cursor"] | null;
}

/** How many turns can start before the read of the one that ended. */
const MAX_NEWER_TURNS = 10;
/** For all the pages of one read: Paseo's SDK waits 60 seconds for each, and a hook has 30. */
const READ_WAIT_MS = 10_000;

function logFailedRead(error: unknown): void {
  console.error(`[staff-level-paseo] cannot read the turn's timeline: ${error instanceof Error ? error.message : String(error)}`);
}

/**
 * The timeline page with the turn, or the last one tried. Paseo gives the latest turn first, and a
 * newer one can have started by now. Nothing before `startedAt` is searched.
 * It rejects only when the latest page cannot be read, or not in time.
 */
export async function findTurn<Page extends TurnPage>(
  refetch: (query: TurnQuery) => Promise<Page>,
  turnId: string | null,
  startedAt = 0,
): Promise<{ page: Page; latest: Page }> {
  const oneTurn = { limit: 1, wholeTurns: true };
  const endBy = Date.now() + READ_WAIT_MS;
  const read = (query: TurnQuery) => withTimeLimit(refetch(query), endBy - Date.now());
  const latest = await read({ direction: "tail", ...oneTurn });
  let page = latest;
  try {
    for (let newer = 0; turnId !== null && newer < MAX_NEWER_TURNS; newer += 1) {
      const isOlder = page.entries.some(({ timestamp }) => Date.parse(timestamp) < startedAt);
      if (page.entries.some((entry) => entry.turnId === turnId) || isOlder || !page.hasOlder || !page.startCursor) break;
      page = await read({ direction: "before", cursor: page.startCursor, ...oneTurn });
    }
  } catch (error) {
    // The latest page still says which session and model the agent has.
    logFailedRead(error);
    return { page: latest, latest };
  }
  return { page, latest };
}

/**
 * The timeline items of the turn that ended. A failed read gives none instead of an error: the
 * turn's outcome already carries the failure, and the guard must still hear that the turn ended.
 */
export async function turnItems(refetch: (query: TurnQuery) => Promise<TurnPage>, turnId: string | null): Promise<TimelineItem[]> {
  try {
    const { page } = await findTurn(refetch, turnId);
    return page.entries.filter((entry) => turnId === null || entry.turnId === turnId).map(({ item }) => item);
  } catch (error) {
    logFailedRead(error);
    return [];
  }
}

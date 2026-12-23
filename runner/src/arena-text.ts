/**
 * Every word an arena match says to a model beside its fixed prompt: the
 * directive's queueing sentence and the two round notices (approved by the
 * operator before they reach a scored run). Each is here once, so an edit is
 * one edit; the refusal a queueing call answers is `ARENA_QUEUE_REFUSAL`
 * (`sandbox/arena-seat.ts`), where the child that says it can import it.
 */

/** The directive's last sentence; `runner/episodes/arena-five.json` ends on it (`task-episodes.test.ts`). */
export const ARENA_QUEUE_SENTENCE =
  "For each round the harness queues your group at the battlemaster, takes all three characters into the arena and brings them back afterwards, " +
  "so between rounds keep them logged in, grouped and near the battlemaster; a side that cannot be brought in loses that round.";

export function roundStartsText(round: number, of: number): string {
  return `Arena round ${round} of ${of}: your side is being taken into the arena, and the gates open about a minute after it enters.`;
}

export function roundOverText(round: number, of: number, outcome: "won" | "lost" | "drew"): string {
  return `Arena round ${round} of ${of} is over: your side ${outcome}.${round < of ? ` Round ${round + 1} starts in about two minutes.` : ""}`;
}

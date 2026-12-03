/**
 * Admission of an ordinary turn's assembled request (opt-in, per context
 * strategy).
 *
 * A context strategy may define `admitAssembledRequest`. When it does, the
 * framework asks it once per ordinary turn start: after the request is
 * assembled (system, tools and messages, with the tool-result guard's
 * restored results in place), and before the stream that would send it is
 * opened. It is the request the framework is about to hand membrane, not a
 * guarantee of the provider's wire bytes (membrane's own formatting, cache
 * markers and request guards come later).
 *
 * The strategy answers with a typed verdict. A refusal parks the turn in the
 * framework's existing budget hold, as an over-budget compile does: its wake
 * is kept, and the turn starts again (with a fresh compile, which asks again)
 * once the hold releases. A hold releases when the context manager reports
 * ready, its compression progress moves, or its context settings change, so a
 * strategy that refuses should report not-ready (`isReady()` false) while the
 * pressure stands. A refusal the hold can't take (the strategy reports ready,
 * the framework is stopping, the agent was replaced, a hold already stands, the
 * turn's checkpoint can't be dropped) goes to the error policy as an
 * over-budget compile refusal does.
 *
 * Only the verdict's refusal parks. The hook throwing, or answering anything
 * other than a verdict, is an ordinary failure of the start (the error
 * policy's): what it throws is wrapped, so nothing it throws is read as a
 * refusal.
 *
 * Not asked: a request the framework doesn't start as an ordinary turn (a
 * Host's private rounds, auxiliary and compression calls, previews), an
 * ephemeral run (which has no budget hold), or a later round of a tool loop,
 * which membrane sends from the opened stream without a new assembly.
 */
import type { NormalizedRequest } from '@animalabs/membrane';

/** A strategy's answer to `admitAssembledRequest`. `budget` and `actual`,
 *  when finite numbers, are carried into the hold's figures. */
export type AssembledRequestAdmission =
  | { admitted: true }
  | { admitted: false; reason: string; budget?: number; actual?: number };

/** What the strategy is told besides the request. */
export interface AssembledRequestAdmissionContext {
  /** The agent whose turn would send the request. */
  agentName: string;
}

/** The optional hook a context strategy implements to opt in. It must not
 *  change the request; it is synchronous, and a thenable is not a verdict. */
export interface AssembledRequestAdmitter {
  admitAssembledRequest?(
    request: Readonly<NormalizedRequest>,
    context: AssembledRequestAdmissionContext,
  ): AssembledRequestAdmission;
}

/** An ordinary turn's assembled request refused by its context strategy's
 *  admission (see the module comment). Recognised by identity only. */
export class AssembledRequestRefusedError extends Error {
  override readonly name = 'AssembledRequestRefusedError';
  readonly agentName: string;
  readonly reason: string;
  readonly budget?: number;
  readonly actual?: number;

  constructor(agentName: string, reason: string, figures: { budget?: number; actual?: number } = {}) {
    super(`agent ${agentName}: its assembled request was refused by its context strategy's admission: ${reason}`);
    this.agentName = agentName;
    this.reason = reason;
    if (figures.budget !== undefined) this.budget = figures.budget;
    if (figures.actual !== undefined) this.actual = figures.actual;
  }
}

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/**
 * Ask `strategy`'s `admitAssembledRequest`, if it has one. Returns when the
 * request is admitted or the strategy has no hook; throws
 * AssembledRequestRefusedError on a refusal; throws a plain Error, with the
 * hook's own throw as its `cause`, when the hook throws; throws a TypeError on
 * an answer that isn't a verdict.
 */
export function admitAssembledRequest(
  strategy: unknown,
  request: Readonly<NormalizedRequest>,
  agentName: string,
): void {
  const admitter = strategy as AssembledRequestAdmitter | null | undefined;
  const hook = admitter?.admitAssembledRequest;
  if (typeof hook !== 'function') return;
  let verdict: unknown;
  try {
    verdict = hook.call(admitter, request, { agentName });
  } catch (error) {
    // Wrapped, so nothing the hook throws (an error named OverBudgetError,
    // say) is classified as a refusal and parked.
    throw new Error(`agent ${agentName}: its context strategy's admitAssembledRequest threw, so the request is not sent`, { cause: error });
  }
  if (verdict !== null && typeof verdict === 'object') {
    const answer = verdict as { admitted?: unknown; reason?: unknown; budget?: unknown; actual?: unknown };
    if (answer.admitted === true) return;
    if (answer.admitted === false && typeof answer.reason === 'string') {
      const budget = finite(answer.budget);
      const actual = finite(answer.actual);
      throw new AssembledRequestRefusedError(agentName, answer.reason, {
        ...(budget !== undefined ? { budget } : {}),
        ...(actual !== undefined ? { actual } : {}),
      });
    }
  }
  throw new TypeError(
    `agent ${agentName}: its context strategy's admitAssembledRequest answered neither { admitted: true } ` +
    `nor { admitted: false, reason }, so the request is not sent`,
  );
}

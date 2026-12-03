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
 * Only the verdict's refusal parks. The hook throwing (looking it up, calling
 * it, or reading its answer's fields, a getter's throw included), or answering
 * anything other than a verdict, is an ordinary failure of the start (the
 * error policy's): what it throws is wrapped, so nothing it throws is read as
 * a refusal. A thenable (an async hook, by mistake) is not a verdict either:
 * it fails the start as a TypeError, and its rejection, if any, is observed,
 * so it is never left unhandled.
 *
 * A refused start leaves the agent's record of stored injections as a compile
 * that refused would (Agent.startStreamWithInjections): the rows its start
 * stored still count as in no request, so a hold can take them out of the
 * window (retractUnsentInjections) and the released start stores what is
 * current then.
 *
 * Not asked: a request the framework doesn't start as an ordinary turn (a
 * Host's private rounds, auxiliary and compression calls, previews), an
 * ephemeral run (which has no budget hold), or a later round of a tool loop,
 * which membrane sends from the opened stream without a new assembly.
 */
import type { NormalizedRequest } from '@animalabs/membrane';
import { types } from 'node:util';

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

// The public error class also classifies compile failures. Only errors made
// from a verdict here identify the assembled-admission boundary for a witness.
const admissionRefusals = new WeakSet<Error>();

/** @internal Consume the origin mark; a later throw of the error is not a new verdict. */
export function takeAssembledAdmissionRefusal(error: Error): boolean {
  return admissionRefusals.delete(error);
}

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** What the hook answered, read once inside the hook's exception boundary
 *  (admitAssembledRequest): plain values, so nothing of the strategy's runs
 *  after it. */
type ReadVerdict =
  | { kind: 'admitted' }
  | { kind: 'refused'; reason: string; budget?: number; actual?: number }
  | { kind: 'thenable' }
  | { kind: 'malformed' };

/** A sink for a thenable's outcome: called, it does nothing with the value. */
const ignore = (): void => {};

/** Read the hook's answer: each field once, into plain values. A thenable's
 *  outcome is observed here, so an accidental async hook neither parks nor
 *  leaves an unhandled rejection; it is not a verdict. Its `then` is called
 *  once, with a callable sink for each outcome (an awaitable need not accept
 *  a missing one), which ignore what they are given; when that call answers a
 *  native promise (an async `then`), its rejection is observed too. May run
 *  the strategy's getters, so it is called inside the hook's exception
 *  boundary. */
function readVerdict(answer: unknown): ReadVerdict {
  if (answer === null || (typeof answer !== 'object' && typeof answer !== 'function')) return { kind: 'malformed' };
  const then = (answer as { then?: unknown }).then;
  if (typeof then === 'function') {
    const settled = (then as (onFulfilled: () => void, onRejected: () => void) => unknown).call(answer, ignore, ignore);
    // Native promises only, from any realm (an async `then` made in a vm
    // context answers that realm's promise, which `instanceof` misses): the
    // intrinsic `then`, never the answer's own code again, so nothing of the
    // strategy runs twice.
    if (types.isPromise(settled)) Promise.prototype.then.call(settled, ignore, ignore);
    return { kind: 'thenable' };
  }
  if (typeof answer !== 'object') return { kind: 'malformed' };
  const fields = answer as { admitted?: unknown; reason?: unknown; budget?: unknown; actual?: unknown };
  const admitted = fields.admitted;
  if (admitted === true) return { kind: 'admitted' };
  if (admitted !== false) return { kind: 'malformed' };
  const reason = fields.reason;
  if (typeof reason !== 'string') return { kind: 'malformed' };
  const budget = finite(fields.budget);
  const actual = finite(fields.actual);
  return {
    kind: 'refused',
    reason,
    ...(budget !== undefined ? { budget } : {}),
    ...(actual !== undefined ? { actual } : {}),
  };
}

/**
 * Ask `strategy`'s `admitAssembledRequest`, if it has one. Returns when the
 * request is admitted or the strategy has no hook; throws
 * AssembledRequestRefusedError on a refusal; throws a plain Error, with what
 * was thrown as its `cause`, when looking up the hook, calling it or reading
 * its answer throws; throws a TypeError on an answer that isn't a verdict,
 * a thenable included (its rejection is observed, never left unhandled).
 */
export function admitAssembledRequest(
  strategy: unknown,
  request: Readonly<NormalizedRequest>,
  agentName: string,
): void {
  let verdict: ReadVerdict;
  try {
    // The lookup, the call and the reading of the answer may all run the
    // strategy's code (a getter, say), so all three are inside the boundary.
    const admitter = strategy as AssembledRequestAdmitter | null | undefined;
    const hook = admitter?.admitAssembledRequest;
    if (typeof hook !== 'function') return;
    verdict = readVerdict(hook.call(admitter, request, { agentName }));
  } catch (error) {
    // Wrapped, so nothing the strategy throws (an error named OverBudgetError,
    // say) is classified as a refusal and parked.
    throw new Error(`agent ${agentName}: its context strategy's admitAssembledRequest threw, so the request is not sent`, { cause: error });
  }
  // Only a verdict read whole above refuses; the refusal is made here, out of
  // the boundary, from plain values.
  if (verdict.kind === 'admitted') return;
  if (verdict.kind === 'refused') {
    const { reason, kind: _kind, ...figures } = verdict;
    const error = new AssembledRequestRefusedError(agentName, reason, figures);
    admissionRefusals.add(error);
    throw error;
  }
  throw new TypeError(verdict.kind === 'thenable'
    ? `agent ${agentName}: its context strategy's admitAssembledRequest answered a promise or other thenable, ` +
      'which is not a verdict (admission is synchronous), so the request is not sent'
    : `agent ${agentName}: its context strategy's admitAssembledRequest answered neither { admitted: true } ` +
      `nor { admitted: false, reason }, so the request is not sent`);
}

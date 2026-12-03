/**
 * Receipt of an answered ordinary request (opt-in, per context strategy).
 *
 * A context strategy may define `noteAnsweredRequest`. When it does, an
 * ordinary turn's start (the one `admitAssembledRequest` is asked for) keeps,
 * in memory and only for that stream, which stored bodies its compile carried
 * and a digest of each as the compile read them. When that stream completes
 * naturally (its `complete` event, a stop reason other than `refusal`, the
 * agent and stream still its own), the strategy is told once: the resident,
 * the branch the compile read, the carried bodies with their digests, and the
 * rows the framework stored from this stream's own model responses.
 *
 * What it is evidence of, and what not:
 *
 * - `carried` names a body only where the compile reports it carried the
 *   whole stored body unaltered (`RawBodySource.complete`) and the compile's
 *   read of it (`CompileResult.rawBodies`) is at hand. The digest is of the
 *   body as the compile read it, not as it reads now: a later edit doesn't
 *   change it, so comparing it with `storedBodyDigest` of the current rows
 *   tells whether the revision the answer saw still stands. A body is
 *   withheld instead (`withheld`, with why) when it is incomplete, unread,
 *   carried with a tool result the tool-result guard put back in the request
 *   in place of what is stored (`restored`), or when the request's sanitizer
 *   leaves nothing of it (`empty`).
 * - `output` names each row the framework stored, during this stream, from a
 *   model response of the stream (a tool round's reply at its boundary, the
 *   reply stored at completion), by its id and the digest of the row as
 *   stored then. It is identified where the framework writes the row, not by
 *   the row's shape: a puppet call's tool use, an injection, a notice the
 *   framework stores in a reply's place, and a tool result are never in it.
 * - It is not a provider-wire receipt: membrane's formatting, cache markers
 *   and request guards come after the request is handed to it, and nothing is
 *   said of what the model attended to. Later rounds of a tool loop carry
 *   the compile's messages and the stream's own rounds; the receipt names
 *   only what the compile carried.
 *
 * Not given: a start that is refused, held, cancelled before it sends, or
 * fails; a stream that is aborted, replaced, restarted (a budget restart
 * starts a new stream, with a new receipt if it completes), refused (`refusal`)
 * or ended by a tool result (`endTurn`); a private round, an auxiliary or
 * compression call, a preview, an ephemeral run; an undo, redo, branch move,
 * puppet call, timer or edit, which answer nothing. Nothing is persisted:
 * a restart forgets every receipt not yet given.
 *
 * The hook is told synchronously, after the turn's completion is recorded;
 * what it throws is logged and changes nothing of the turn. Its answer is
 * ignored. The receipt and its arrays are frozen.
 */
import type { BranchRef, CompileProvenance, MessageId, StoredMessage } from '@animalabs/context-manager';
import { asNextRequestCarries } from './sent-rows.js';
import { stableHash } from './stable-hash.js';

/** A stored body the answered request carried whole, as the compile read it. */
export interface AnsweredCarriedBody {
  /** The body's head (its first shard's id, `RawBodySource.messageId`). */
  readonly messageId: MessageId;
  readonly sequence: number;
  /** Every member's id, head first, in shard order. */
  readonly members: readonly MessageId[];
  /** `storedBodyDigest` of the members as the compile read them. */
  readonly digest: string;
}

/** Why a body the compile names is not in `carried`. */
export type WithheldReason = 'incomplete' | 'unread' | 'restored' | 'empty';

export interface WithheldCarriedBody {
  readonly messageId: MessageId;
  readonly reason: WithheldReason;
}

/** A row the framework stored from one of this stream's model responses. */
export interface AnsweredOutputRow {
  readonly messageId: MessageId;
  /** `storedBodyDigest([row])` of the row as stored. */
  readonly digest: string;
}

export interface AnsweredRequestReceipt {
  /** The resident whose ordinary turn sent the request. */
  readonly agentName: string;
  /** The context manager's namespace the compile ran in. */
  readonly namespace: string;
  /** The branch the compile read. */
  readonly branch: BranchRef;
  /** The compile the request was built from (`CompileProvenance.compileId`). */
  readonly compileId: string;
  readonly carried: readonly AnsweredCarriedBody[];
  readonly withheld: readonly WithheldCarriedBody[];
  readonly output: readonly AnsweredOutputRow[];
  /** The completing response's stop reason (never `refusal`). */
  readonly stopReason: string;
}

/** The optional hook a context strategy implements to opt in. */
export interface AnsweredRequestNoter {
  noteAnsweredRequest?(receipt: AnsweredRequestReceipt): void;
}

/**
 * The digest a receipt gives a body: of each member's id, participant and
 * content, in the order given (shard order, head first). Metadata,
 * timestamps and resolution aren't in it. A host compares a receipt's digest
 * with this of the rows it reads now.
 */
export function storedBodyDigest(members: readonly Pick<StoredMessage, 'id' | 'participant' | 'content'>[]): string {
  return stableHash(members.map((m) => ({ id: m.id, participant: m.participant, content: m.content })));
}

/** Whether `strategy` has the hook (looked up once; a throwing lookup is no hook). */
export function answeredRequestNoterOf(strategy: unknown): AnsweredRequestNoter | undefined {
  try {
    const noter = strategy as AnsweredRequestNoter | null | undefined;
    return typeof noter?.noteAnsweredRequest === 'function' ? noter : undefined;
  } catch {
    return undefined;
  }
}

/** What a start keeps for its stream until the stream completes. */
export interface AnsweredRequestEvidence {
  readonly noter: AnsweredRequestNoter;
  readonly strategy: unknown;
  readonly namespace: string;
  readonly branch: BranchRef;
  readonly compileId: string;
  readonly carried: readonly AnsweredCarriedBody[];
  readonly withheld: readonly WithheldCarriedBody[];
  /** Filled as the stream stores its replies. */
  readonly output: AnsweredOutputRow[];
}

/**
 * A start's evidence, from its compile's provenance and read bodies and the
 * tool-result ids the guard put back in its request. Undefined without
 * provenance.
 */
export function answeredRequestEvidence(
  noter: AnsweredRequestNoter,
  strategy: unknown,
  provenance: CompileProvenance | undefined,
  rawBodies: ReadonlyMap<MessageId, readonly StoredMessage[]> | undefined,
  restoredToolUseIds: ReadonlySet<string>,
): AnsweredRequestEvidence | undefined {
  if (!provenance) return undefined;
  const carried: AnsweredCarriedBody[] = [];
  const withheld: WithheldCarriedBody[] = [];
  const seen = new Set<MessageId>();
  for (const message of provenance.messages) {
    if (message.kind !== 'raw') continue;
    for (const body of message.bodies) {
      if (seen.has(body.messageId)) continue;
      seen.add(body.messageId);
      const members = rawBodies?.get(body.messageId);
      const reason: WithheldReason | undefined = !body.complete ? 'incomplete'
        : !members || members.length === 0 ? 'unread'
        : members.some((m) => m.content.some((b) => b.type === 'tool_result'
            && restoredToolUseIds.has((b as { toolUseId?: string }).toolUseId ?? ''))) ? 'restored'
        : members.every((m) => asNextRequestCarries(m.content) === null) ? 'empty'
        : undefined;
      if (reason) {
        withheld.push(Object.freeze({ messageId: body.messageId, reason }));
        continue;
      }
      carried.push(Object.freeze({
        messageId: body.messageId,
        sequence: body.sequence,
        members: Object.freeze(members!.map((m) => m.id)),
        digest: storedBodyDigest(members!),
      }));
    }
  }
  return {
    noter, strategy,
    namespace: provenance.namespace,
    branch: provenance.branch,
    compileId: provenance.compileId,
    carried: Object.freeze(carried),
    withheld: Object.freeze(withheld),
    output: [],
  };
}

/** The receipt for evidence whose stream completed with `stopReason`. */
export function answeredRequestReceipt(agentName: string, evidence: AnsweredRequestEvidence, stopReason: string): AnsweredRequestReceipt {
  return Object.freeze({
    agentName,
    namespace: evidence.namespace,
    branch: evidence.branch,
    compileId: evidence.compileId,
    carried: evidence.carried,
    withheld: evidence.withheld,
    output: Object.freeze([...evidence.output]),
    stopReason,
  });
}

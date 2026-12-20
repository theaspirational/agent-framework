/**
 * Input-only receipt for an answered ordinary request, opt-in per context strategy.
 * CM's provenance pairs a compiled message with its stored revision. AF only
 * credits one unsharded body in one exact raw carrier that survives assembly
 * into the normalized request handed to membrane. Neither CM's request-wide
 * completeness flag alone nor equal content somewhere in the request proves that.
 *
 * The receipt is transient and names only the opening request of a successful
 * physical stream, not later rounds, model output, provider wire bytes, or
 * attention. A host must check the branch and revalidate the current body before
 * using the digest; it does not cover metadata, position or surrounding context.
 */
import type { BranchRef, CompileResult, MessageId, StoredMessage } from '@animalabs/context-manager';
import type { NormalizedMessage } from '@animalabs/membrane';
import { isDeepStrictEqual } from 'node:util';
import { carriedBlock } from './sent-rows.js';
import { stableHash } from './stable-hash.js';

/** A stored body the answered request carried whole, as the compile read it. */
export interface AnsweredCarriedBody {
  readonly messageId: MessageId;
  readonly sequence: number;
  /** Only single-member bodies are credited. */
  readonly members: readonly MessageId[];
  /** `storedBodyDigest` of the members as the compile read them. */
  readonly digest: string;
}

export type WithheldReason = 'incomplete' | 'unread' | 'restored' | 'empty' | 'ambiguous' | 'transformed';

export interface WithheldCarriedBody {
  readonly messageId: MessageId;
  readonly reason: WithheldReason;
}

/**
 * A channel notice the framework itself wrote when the stream's own confirmed
 * send opened a closed channel (`opened-by-reply`), heard at one of the same
 * stream's tool boundaries and handed whole, as stored, to the continuation
 * request that stream then sent. Kept apart from `carried`: it is no part of
 * the opening request, and names no other row. The digest is
 * `storedBodyDigest` of the row as stored, checked unchanged when it was
 * written, when it was heard, and when the receipt was made.
 */
export interface AnsweredOpenedNotice {
  readonly messageId: MessageId;
  readonly sequence: number;
  readonly digest: string;
  /** The send's confirmed destination, which is the channel the notice says opened. */
  readonly serverId: string;
  readonly channelId: string;
}

/** @deprecated No output evidence is collected. */
export interface AnsweredOutputRow {
  readonly messageId: MessageId;
  readonly digest: string;
}

export interface AnsweredRequestReceipt {
  readonly agentName: string;
  readonly namespace: string;
  readonly branch: BranchRef;
  readonly compileId: string;
  readonly carried: readonly AnsweredCarriedBody[];
  readonly withheld: readonly WithheldCarriedBody[];
  /** Always empty. A completed request does not authenticate any stored reply. */
  readonly output: readonly AnsweredOutputRow[];
  /**
   * How the stream ended. `end_turn` and `stop_sequence` are the provider's
   * own natural completion. `skip_reply_after_delivery` is no provider stop:
   * the model ended the stream with a settled skip_reply after the same
   * physical stream's explicit sends were each confirmed delivered by the
   * framework's own channel path (an MCPL send whose result names a channel
   * the registry resolves, or a channel publish or drafts resend the server
   * acknowledged `delivered`), with no script, unconfirmed send or mid-stream
   * arrival before it. The one row heard mid-stream that is no arrival is the
   * framework's own `opened-by-reply` notice of an open that one of those
   * confirmed sends caused, handed unchanged to the stream's continuation
   * (`openedByReply`). A skip_reply alone, or after a send whose delivery the
   * framework can't confirm, gives no receipt.
   */
  readonly stopReason: 'end_turn' | 'stop_sequence' | 'skip_reply_after_delivery';
  /**
   * Present only when non-empty: the framework's own `opened-by-reply`
   * notices for this agent that this stream's continuation carried
   * (AnsweredOpenedNotice). A host must still check that each is stored as
   * the digest says on the receipt's branch; nothing else of the window is
   * vouched for by it, and nothing in it says the model read the notice.
   */
  readonly openedByReply?: readonly AnsweredOpenedNotice[];
}

/** A post-completion observer; a returned promise is observed but not awaited. */
export interface AnsweredRequestNoter {
  noteAnsweredRequest?(receipt: AnsweredRequestReceipt): void;
}

/**
 * Digest of each member's id, participant and content, in shard order.
 * Metadata, timestamps and resolution aren't in it.
 */
export function storedBodyDigest(members: readonly Pick<StoredMessage, 'id' | 'participant' | 'content'>[]): string {
  return stableHash(members.map((m) => ({ id: m.id, participant: m.participant, content: m.content })));
}

/** Capture the callable, not a second lookup at delivery (a throwing lookup is no hook). */
export function answeredRequestNoterOf(strategy: unknown): AnsweredRequestNoter['noteAnsweredRequest'] {
  try {
    const noter = strategy as AnsweredRequestNoter | null | undefined;
    const hook = noter?.noteAnsweredRequest;
    return typeof hook === 'function' ? hook.bind(noter) : undefined;
  } catch {
    return undefined;
  }
}

export interface AnsweredRequestEvidence extends Omit<AnsweredRequestReceipt, 'agentName' | 'stopReason' | 'output'> {
  readonly notify: NonNullable<AnsweredRequestNoter['noteAnsweredRequest']>;
  readonly strategy: unknown;
}

export type FinishAnsweredRequest = (
  messages: readonly NormalizedMessage[], restoredToolUseIds: ReadonlySet<string>,
) => AnsweredRequestEvidence;
type Candidate = {
  messageId: MessageId;
  resultIds: readonly string[];
} & ({ reason: WithheldReason } | { offer: NormalizedMessage; offerDigest: string; body: AnsweredCarriedBody });

const offeredBodyDigest = ({ participant, content }: NormalizedMessage): string => stableHash({ participant, content });

/**
 * Pair sources at the compile boundary. `survivors` follows compile-message
 * identity through assembly, allowing a one-for-one copy without block
 * loss, the role alias and pricing stamp removal. Snapshot before admission, then check
 * the actual offered message by identity AND unchanged body after admission
 * and the guard. No search for equivalent content and no final index join.
 */
export function prepareAnsweredRequest(
  notify: AnsweredRequestEvidence['notify'],
  strategy: unknown,
  { provenance, rawBodies, messages }: CompileResult,
  survivors: ReadonlyMap<NormalizedMessage, NormalizedMessage>,
): FinishAnsweredRequest | undefined {
  if (!provenance || provenance.messages.length !== messages.length) return undefined;
  const { namespace, compileId } = provenance;
  const branch = Object.freeze({ ...provenance.branch });
  const candidates = new Map<MessageId, Candidate>();
  for (const [i, sources] of provenance.messages.entries()) {
    if (sources.kind !== 'raw') continue;
    const message = messages[i]!;
    for (const source of sources.bodies) {
      const { messageId, sequence } = source;
      const previous = candidates.get(messageId);
      const members = rawBodies?.get(messageId);
      const row = members?.[0];
      const resultIds = previous?.resultIds ?? members?.flatMap((m) => m.content.flatMap((b) =>
        b.type === 'tool_result' ? [b.toolUseId] : [])) ?? [];
      const offer = survivors.get(message);
      const incomplete = !source.complete || (previous && 'reason' in previous && previous.reason === 'incomplete');
      const reason: WithheldReason | undefined = incomplete ? 'incomplete'
        : !row ? 'unread'
        : previous || sources.bodies.length !== 1 || members!.length !== 1 || row.bodyGroupId !== undefined
          || row.id !== messageId || row.sequence !== sequence ? 'ambiguous'
        : !row.content.some(carriedBlock) ? 'empty'
        : !offer || row.participant !== message.participant || !isDeepStrictEqual(row.content, message.content)
          ? 'transformed' : undefined;
      // A repeated source invalidates the first candidate as well (e.g. split
      // tool cycles); it is never sufficient that one part appeared intact.
      candidates.set(messageId, reason ? { messageId, resultIds, reason } : {
        messageId, resultIds, offer: offer!, offerDigest: offeredBodyDigest(offer!),
        body: Object.freeze({ messageId, sequence, members: Object.freeze([messageId]), digest: storedBodyDigest(members!) }),
      });
    }
  }

  return (offered, restored) => {
    const present = new Set(offered);
    const carried: AnsweredCarriedBody[] = [];
    const withheld: WithheldCarriedBody[] = [];
    for (const candidate of candidates.values()) {
      if (candidate.resultIds.some((id) => restored.has(id))) {
        withheld.push(Object.freeze({ messageId: candidate.messageId, reason: 'restored' }));
      } else if ('reason' in candidate) {
        withheld.push(Object.freeze({ messageId: candidate.messageId, reason: candidate.reason }));
      } else if (!present.has(candidate.offer) || offeredBodyDigest(candidate.offer) !== candidate.offerDigest) {
        withheld.push(Object.freeze({ messageId: candidate.messageId, reason: 'transformed' }));
      } else {
        carried.push(candidate.body);
      }
    }
    return { notify, strategy, namespace, branch, compileId, carried: Object.freeze(carried), withheld: Object.freeze(withheld) };
  };
}

const NO_OUTPUT = Object.freeze([]);

export function answeredRequestReceipt(
  agentName: string, evidence: AnsweredRequestEvidence, stopReason: AnsweredRequestReceipt['stopReason'],
  openedByReply: readonly AnsweredOpenedNotice[] = [],
): AnsweredRequestReceipt {
  const { namespace, branch, compileId, carried, withheld } = evidence;
  return Object.freeze({
    agentName, namespace, branch, compileId, carried, withheld, output: NO_OUTPUT, stopReason,
    ...(openedByReply.length > 0 ? { openedByReply: Object.freeze(openedByReply.map((n) => Object.freeze({ ...n }))) } : {}),
  });
}

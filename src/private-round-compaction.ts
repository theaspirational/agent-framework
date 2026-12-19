import type { ContentBlock, Membrane, NormalizedMessage, NormalizedRequest, NormalizedResponse } from '@animalabs/membrane';

/**
 * Compaction for a Host-owned private pass (AgentFramework.openPrivateMainRound):
 * the pass's frozen base is never touched; its private tail, which grows by
 * one round at a time, is shortened by summarizing its older rounds into one
 * note, so the pass can go on under its ceiling, or retry a round once after
 * the provider refused it as too long (isContextLengthRefusal).
 *
 * The summary itself comes from a compaction chain such as context-manager's
 * `compactTranscript`, passed in as `compact`, so this module does not bind
 * agent-framework to the context-manager release that carries it. The chain
 * sends its summary calls through the pass's own `complete`, under the pass's
 * admission and hold; a summary built without a model is the chain's hook
 * (`deterministicSummary`), so a Host can supply one from its own pass journal.
 */

/** A message as the chain reads it. */
export interface CompactionSpanMessage {
  participant: string;
  content: ContentBlock[];
}

/** The chain's result: one summary, always, and the step that produced it. */
export interface CompactionChainOutcome {
  summary: string;
  method: string;
  model: string | null;
  level?: number;
  chunks?: number;
}

/** The options compactPrivateTail hands the chain (a subset of context-manager's CompactionChainOptions). */
export interface CompactionChainCallOptions {
  membrane: Pick<Membrane, 'complete'>;
  model?: string;
  fallbackModel?: string;
  summarizerContextTokens?: number;
  summaryMaxTokens?: number;
  instructions?: { summary?: string; update?: string };
  isAgent: (message: CompactionSpanMessage) => boolean;
  estimateTokens?: (text: string) => number;
  deterministicFallback?: boolean;
  deterministicSummary?: (span: readonly CompactionSpanMessage[], previous: string | undefined) => string;
  signal?: AbortSignal;
  warn?: (message: string) => void;
}

/** A compaction chain: context-manager's `compactTranscript` has this shape. */
export type CompactionChain = (
  span: readonly CompactionSpanMessage[],
  previous: string | undefined,
  options: CompactionChainCallOptions,
) => Promise<CompactionChainOutcome>;

/** What compactPrivateTail needs of a private pass. */
export interface CompactablePrivatePass {
  base: NormalizedRequest;
  complete(request: NormalizedRequest, options?: { signal?: AbortSignal }): Promise<NormalizedResponse>;
}

/** The note an earlier compactPrivateTail left in the tail, and the summary it carries. */
export interface PrivateTailCompaction {
  note: NormalizedMessage;
  summary: string;
}

export interface CompactPrivateTailOptions {
  /** The compaction chain (context-manager's `compactTranscript`). */
  compact: CompactionChain;
  /** Messages at the start of the tail that always stay, such as the pass's opening prompt (default 1). */
  keepHead?: number;
  /** Rounds at the end of the tail that stay verbatim (default 2). */
  keepRecentRounds?: number;
  /** Participant whose message starts a round: the pass's own replies. Default: the base's assistantParticipant, else 'Claude'. */
  roundParticipant?: string;
  /** Participant of the note that replaces the older rounds (default 'Context Manager'). */
  noteParticipant?: string;
  /** The note's content from the summary. Default: one text block that says older rounds were summarized, then the summary. */
  renderNote?: (summary: string) => ContentBlock[];
  /** The previous compaction of this tail, whose note is folded into the new one (its summary is updated, not summarized again). */
  previous?: PrivateTailCompaction;
  /** Model that writes the summary. Default: the base's model. */
  model?: string;
  fallbackModel?: string;
  summarizerContextTokens?: number;
  summaryMaxTokens?: number;
  instructions?: { summary?: string; update?: string };
  estimateTokens?: (text: string) => number;
  /** The summary built without a model, from the span and the previous summary (the Host's own, e.g. from its pass journal). */
  deterministicSummary?: (span: readonly CompactionSpanMessage[], previous: string | undefined) => string;
  deterministicFallback?: boolean;
  signal?: AbortSignal;
  warn?: (message: string) => void;
}

export interface CompactedPrivateTail {
  /** The new tail: the kept head, the note, the kept rounds. */
  tail: NormalizedMessage[];
  /** Pass it back as `previous` on the next compaction of this tail. */
  compaction: PrivateTailCompaction;
  /** Tail positions [from, to) that the note replaced (the previous note included). */
  replaced: { from: number; to: number };
  outcome: CompactionChainOutcome;
}

const DEFAULT_NOTE_LEAD =
  '[Earlier rounds of this pass were removed to save room. This is a summary of them; the most recent rounds follow verbatim.]';

/**
 * Shorten a private pass's tail: keep its head and its last
 * `keepRecentRounds` rounds (a round starts at a `roundParticipant` message,
 * so a cut never falls between a reply and what answered it), and replace
 * the rounds between, with any earlier note, by one note holding their
 * summary. Returns null when there is nothing to cut. The tail given is not
 * changed.
 */
export async function compactPrivateTail(
  pass: CompactablePrivatePass,
  tail: readonly NormalizedMessage[],
  options: CompactPrivateTailOptions,
): Promise<CompactedPrivateTail | null> {
  const keepHead = nonNegativeInteger(options.keepHead ?? 1, 'keepHead');
  const keepRecentRounds = nonNegativeInteger(options.keepRecentRounds ?? 2, 'keepRecentRounds');
  const roundParticipant = options.roundParticipant ?? pass.base.assistantParticipant ?? 'Claude';
  const noteParticipant = options.noteParticipant ?? 'Context Manager';

  let from = Math.min(keepHead, tail.length);
  const previous = options.previous;
  if (previous) {
    const at = tail.indexOf(previous.note);
    if (at >= 0 && at < from) throw new RangeError('compactPrivateTail: the previous note lies inside the kept head');
    if (at >= from) from = at; // the old note is replaced with the rounds after it
  }
  const starts: number[] = [];
  for (let i = from; i < tail.length; i++) if (tail[i]!.participant === roundParticipant) starts.push(i);
  const keptStarts = keepRecentRounds === 0 ? [] : starts.slice(-keepRecentRounds);
  const to = keptStarts.length > 0 ? keptStarts[0]! : tail.length;
  const span = tail.slice(from, to).filter((m) => m !== previous?.note);
  if (span.length === 0 || to <= from) return null;
  // A cut must leave fewer rounds than it found, or nothing is gained.
  if (starts.length <= keptStarts.length) return null;

  const model = options.model ?? (typeof pass.base.config?.model === 'string' ? pass.base.config.model : undefined);
  const outcome = await options.compact(span, previous?.summary, {
    membrane: { complete: (request, callOptions) => pass.complete(request, callOptions) } as Pick<Membrane, 'complete'>,
    isAgent: (m) => m.participant === roundParticipant,
    ...(model !== undefined ? { model } : {}),
    ...(options.fallbackModel !== undefined ? { fallbackModel: options.fallbackModel } : {}),
    ...(options.summarizerContextTokens !== undefined ? { summarizerContextTokens: options.summarizerContextTokens } : {}),
    ...(options.summaryMaxTokens !== undefined ? { summaryMaxTokens: options.summaryMaxTokens } : {}),
    ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
    ...(options.estimateTokens !== undefined ? { estimateTokens: options.estimateTokens } : {}),
    ...(options.deterministicSummary !== undefined ? { deterministicSummary: options.deterministicSummary } : {}),
    ...(options.deterministicFallback !== undefined ? { deterministicFallback: options.deterministicFallback } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.warn !== undefined ? { warn: options.warn } : {}),
  });
  const note: NormalizedMessage = {
    participant: noteParticipant,
    content: options.renderNote ? options.renderNote(outcome.summary) : [{ type: 'text', text: `${DEFAULT_NOTE_LEAD}\n\n${outcome.summary}` }],
  };
  return {
    tail: [...tail.slice(0, from), note, ...tail.slice(to)],
    compaction: { note, summary: outcome.summary },
    replaced: { from, to },
    outcome,
  };
}

/**
 * Whether a private round failed because the provider refused the request as
 * too long for the model's context: membrane's `context_length` type, an HTTP
 * 413, or a provider message that says so. A round refused this way generated
 * nothing, so after compactPrivateTail it can be sent again (once).
 */
export function isContextLengthRefusal(error: unknown, depth = 0): boolean {
  if (depth > 4 || error === null || typeof error !== 'object') return false;
  const type = (error as { type?: unknown }).type;
  if (type === 'context_length') return true;
  if ((error as { httpStatus?: unknown }).httpStatus === 413) return true;
  const message = error instanceof Error ? error.message : '';
  if (/prompt is too long|context length|context window|maximum context|too many tokens|payload too large|request too large/i.test(message)) return true;
  const cause = (error as { cause?: unknown }).cause;
  return cause !== undefined && cause !== error && isContextLengthRefusal(cause, depth + 1);
}

function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) throw new RangeError(`compactPrivateTail: ${name} must be a non-negative integer, got ${String(value)}`);
  return value;
}

- **Context strategies can be told which stored rows an answered ordinary
  request carried.** A strategy that defines `noteAnsweredRequest(receipt)` is
  told once when an ordinary turn's stream completes naturally (its `complete`
  event, a stop reason other than `refusal`, the agent, stream and strategy
  unchanged). The receipt (`AnsweredRequestReceipt`, frozen, in memory only)
  names the resident, the branch and compile the request was built from, each
  stored body the compile carried whole with `storedBodyDigest` of its members
  as the compile read them, and each row the framework stored from that
  stream's own model responses (`output`), with its digest as stored.
  Strategies without the hook are unchanged, and nothing is read for them.
  - The digest is of the revision the request carried: a row edited after the
    compile (in flight or later) no longer matches `storedBodyDigest` of the
    current row, so a host can revalidate before it relies on the receipt.
    Equal bytes give an equal digest.
  - A body is withheld (`withheld`, with why) rather than named when the
    compile carried it incompletely, its read isn't at hand, the tool-result
    guard put a tool result back in the request in place of what is stored,
    or the request's sanitizer leaves nothing of it.
  - `output` comes from where the framework stores a stream's reply, not from
    a row's shape: a puppet call's tool use, a tool result, an injection or a
    notice stored in a reply's place is never in it.
  - No receipt for a refused, held, failed or cancelled start, an aborted,
    replaced or budget-restarted stream, a refusal, a turn ended by a tool
    result, a private round, an auxiliary, compression or preview request, an
    ephemeral run, or an undo, redo, edit, branch move or puppet call. It is
    not a provider-wire receipt and says nothing of attention. What the hook
    throws is logged; the turn is unchanged.

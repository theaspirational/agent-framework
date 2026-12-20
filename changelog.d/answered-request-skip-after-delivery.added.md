- **Context strategies:** the answered-request receipt (`noteAnsweredRequest`)
  can now also arrive with `stopReason: 'skip_reply_after_delivery'`. A
  strategy that accepts only `end_turn`/`stop_sequence` keeps ignoring it.
  The framework gives it when a stream ends on a settled `skip_reply` after
  that same physical stream's explicit sends were each confirmed delivered by
  the framework's own channel path. That means an MCPL send whose result names
  a channel the registry resolves, or a `channel_publish` or drafts resend
  acknowledged `delivered`. It gives nothing for a skip alone, or for any send
  it can't confirm: a failure, a refusal, a result naming no channel (a legacy
  `{result, msg, id}` answer) or an unknown one. It also gives nothing for a
  script in the stream, an arrival heard mid-stream, another tool that ends
  the turn, a failed result beside the skip, a tool batch withheld for an
  undurable audit, or a stream that lost its agent or strategy. No tool name,
  tool text or argument counts as delivery, and natural receipts are unchanged.
  `ToolResultGuard.settleTurnEnded()` now returns whether it admitted the batch.

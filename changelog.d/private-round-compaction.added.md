- **A private pass can compact its own tail.** The pass that `openPrivateMainRound` hands out has a new
  `complete(request, { signal })`: one side request that is not base plus a tail, such as a summary call, sent
  through the resident's transport under the same admission, ownership and hold checks as `send`, and one at a time
  with it. `compactPrivateTail(pass, tail, options)` keeps the tail's head and its last `keepRecentRounds` rounds
  (default 2; a round starts at the pass's own reply, so a cut never falls between a reply and its answer) and
  replaces the rounds between, with any earlier note, by one note holding their summary; the next compaction updates
  that summary instead of summarizing it again. The summary comes from a compaction chain passed in as `compact`
  (context-manager's `compactTranscript` has its shape), whose calls go through the pass's `complete`; a summary
  built without a model is the chain's `deterministicSummary` hook, so a Host can build one from its own records.
  `isContextLengthRefusal(error)` tells a round the provider refused as too long for the model's context (membrane's
  `context_length`, an HTTP 413, or the provider's words, also as an error's cause): such a round generated nothing,
  so after a compaction it can be sent again once.

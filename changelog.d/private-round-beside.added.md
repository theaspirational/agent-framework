- **`openPrivateMainRound` takes `besideOrdinaryTurn: true`: a Host-owned private pass may send a round beside an
  ordinary turn of the agent.** The pass opens as any other, only with no turn alive, and the opening then carries
  `beside: true`. Each `send` of such a pass is admitted or refused in one synchronous step. It is refused, before the
  round's opener is called, with the new `PrivateRoundDeferredError` (exported; `privateRoundDeferred` holds the fixed
  reason) while a provider wait binds the round's model (`provider-wait`), a held turn's retry is pending
  (`primary-pending`), a cooldown or host hold parks the agent (`provider-cooldown`), or any auxiliary call of the
  agent is in flight (`auxiliary-slot-busy`). Otherwise the round is counted in flight in that same step. A turn
  alive does not refuse it, and such a send is never parked. No other failure of a send has that class, so a caller
  may take it, and only it, as leave to send the same round again. The option cannot be combined with
  `holdOrdinaryStarts` (a `TypeError` before anything is taken). Without it nothing changes: a send beside a turn
  alive is withdrawn, as before. The count is the agent's own: it knows nothing of other agents on the same provider
  account. A rate limit met by such a round binds the agent's next ordinary calls to that model, as for any
  auxiliary call. With `primaryWaitsForAuxiliary: true` an ordinary start parks behind any auxiliary call in flight,
  so it waits for such a round too; a resident whose turns must not wait for a private pass leaves that option off
  (its default).

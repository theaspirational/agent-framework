- **`openPrivateMainRound(agent, { holdOrdinaryStarts: { timeoutMs } })`**
  holds the resident's ordinary starts for a Host-owned private pass: wakes
  that arrive meanwhile stay queued, unchanged, and start once the hold ends
  (`hold.release()`, its timeout, `stop()`, or a decline or throw while the
  pass is opened). Without the option nothing changes.
  - `timeoutMs` is an integer from 1 to `PRIVATE_PASS_HOLD_MAX_TIMEOUT_MS`
    (2147483647, Node's timer range); anything else throws a `RangeError`
    before the hold is taken.
  - A held pass sends one round at a time: a `send` made before the last one
    settled is refused before it reaches the transport.
  - Ending the hold fences later sends, aborts `hold.signal` and tries to
    cancel the round in flight. That cancel is best effort: one that throws is
    logged and raises a `private-pass-cancel-failed` ops alert instead of
    escaping (at a timeout it used to throw from the timer). Neither the abort
    nor the cancel stops or waits for the Host's consumer; the Host checks the
    signal before any effect.
  - A hold that ends while a send's stream is being opened (a release or
    stop reached from inside the transport) withdraws that send: the new
    stream's cancel is tried the same best-effort way, and the consumer is
    never called.

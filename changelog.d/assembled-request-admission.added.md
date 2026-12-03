- **Context strategies can admit an ordinary turn's assembled request.** A
  strategy that defines `admitAssembledRequest(request, { agentName })` is
  asked once per ordinary turn start, after the request is assembled (system,
  tools and messages, tool-result guard restorations in place) and before its
  stream is opened. It answers `{ admitted: true }` or
  `{ admitted: false, reason, budget?, actual? }`. This is the request handed
  to membrane, not a guarantee of the provider's wire bytes. Strategies
  without the hook are unchanged.
  - A refusal throws `AssembledRequestRefusedError` (recognised by identity
    only) and parks the turn in the existing budget hold, as an over-budget
    compile does: nothing is sent, its wake is kept, and there is no error
    policy, retry or exhaustion. The turn starts again, and is asked again,
    once the hold releases. The hold releases on the existing evidence
    (context ready, compression progress, settings change), so a refusing
    strategy should report not-ready while its pressure stands; a refusal the
    hold can't take goes to the error policy as an over-budget compile does.
  - A refused start leaves the record of stored injections as a refusing
    compile does: the injection rows it stored still count as unsent, so the
    hold takes them out of the window, the released request carries what is
    current then, and an undo leaves no refused copy behind. Injections an
    earlier request carried stay.
  - A refusal that ends the turn (a terminal error-policy outcome) at a
    guarded restart abandons the tool-result batch and recovery that restart
    owned, so no unrelated later turn submits or accepts it. A hold or a
    policy retry keeps the batch for the start that resumes it. Only the
    typed refusal does this: any other failure that ends a guarded restart
    keeps its batch as before, so a rearmed turn still submits the original.
  - A hook that throws (its lookup, its call, or a getter on its answer), or
    answers something other than a verdict, fails the start as an ordinary
    error. What it throws is wrapped, so it is never parked, whatever its
    name. A thenable (an async hook) is not a verdict: it fails the start as
    a TypeError. Its `then` is called once, with a callable sink for each
    outcome, so a non-promise awaitable (an async `then`) settles too, and
    its rejection is observed, never left unhandled, including a promise from
    another realm (an awaitable made in a `vm` context).
  - Not asked: a Host's private rounds, auxiliary and compression calls,
    previews, ephemeral runs, and later rounds of a tool loop (membrane sends
    those from the opened stream without a new assembly).

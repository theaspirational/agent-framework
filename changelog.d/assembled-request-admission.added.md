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
  - A hook that throws, or answers something other than a verdict, fails the
    start as an ordinary error. What it throws is wrapped, so it is never
    parked, whatever its name.
  - Not asked: a Host's private rounds, auxiliary and compression calls,
    previews, ephemeral runs, and later rounds of a tool loop (membrane sends
    those from the opened stream without a new assembly).

- **Context strategies can opt in to an answered ordinary request's input
  receipt** with `noteAnsweredRequest(receipt)`. After a natural terminal
  response (`end_turn` or `stop_sequence`), the compiling strategy can
  observe a frozen receipt with the branch, compile ID and digests of the
  exact stored input bodies that survived normalized request assembly.
  Credit is limited to single, unsharded raw carriers; split, merged,
  transcribed, sanitized or restored bodies are withheld when not proven.
  No model output is credited (the compatibility `output` field is empty).
  Refusal, containment, cancellation and restart do not earn credit for the
  stopped attempt. The framework logs observer failures, including async
  rejections, without waiting for the observer. This is not a wire receipt,
  proof of model attention, or a substitute for revalidating current rows.

- **Context strategies:** the answered-request receipt can now carry
  `openedByReply`: the framework's own `opened-by-reply` channel notices for
  the agent that the stream's continuation carried. A notice qualifies only
  when the same stream's confirmed send caused the open, and its notice names
  that send's confirmed destination. It must also be stored, on the same
  branch, exactly as the framework wrote it, and be handed unchanged to a
  continuation that carries injected messages. Such a notice no longer leaves
  a `skip_reply_after_delivery` stream in doubt, and an `end_turn` receipt
  names it too. It is kept apart from `carried` (the opening request) and
  names no other row. Anything else heard mid-stream still leaves the skip
  without a receipt. That includes a human message beside the notice, a row
  shaped like the notice that the framework didn't write for that send, a
  changed notice, and a notice for another channel. So do a send whose
  delivery is unknown and a notice that no continuation carried. The field is
  absent when there is none, so existing receipts are unchanged.

- A context strategy that keeps kv-unified receipts can have private main
  rounds: with `assemblesPrivateRounds = true` it says that it lays its own
  private requests out, and `openPrivateMainRound` no longer declines them for
  the receipts. A private round opens no receipt flight. Other strategies are
  declined as before.

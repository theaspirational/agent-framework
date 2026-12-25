- A server tool whose own input takes a timeout now says in its description
  how long this host waits for its answer (`requestTimeoutMs`, 60 s by
  default, or no limit with `0`), and that the end of that wait doesn't stop
  what the call started. Other tools' descriptions are unchanged.

- **Host authors:** `FrameworkConfig.speechSurfaces` names the console surfaces
  that show an agent's plain speech themselves, such as `['tui']`. A reply to
  such a surface with no channel to go to no longer leaves the agent a
  `[send-undeliverable]` notice. The log line and the
  `mcpl:speech-route-failed` trace stay. Without it nothing changes.

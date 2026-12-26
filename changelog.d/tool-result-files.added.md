- **Hosts:** `FrameworkConfig.toolResultFiles` (`{ directory, maxTotalBytes? }`) keeps the whole text of a tool result over the
  inline cap as a plain file where no workspace mount takes it, a result cut by its share of a round and an error alike. The
  notice in the cut result names the file and the shell command (`tail -c … | head -c …`) that reads the elided part, so set it
  only where the agents have a shell of this account. The folder and its files are the account's alone (0700, 0600), Git
  ignores them, and past `maxTotalBytes` (200 MB) the oldest are removed. A write that fails is said in the notice, and the
  turn goes on. Without the option nothing changes. The tool result guard's withheld originals are not written there.

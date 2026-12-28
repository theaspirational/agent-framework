- **Agents:** `toolsets--act` also calls a tool of an MCPL server that is in your tool list. The list that a turn's requests
  carry is set when the turn begins, so a server connected during a turn can be used in that turn, not only from the next.
- **Hosts:** `toolLine(tool)` is exported: a tool's name, parameters and description as the toolsets' announcements list it.

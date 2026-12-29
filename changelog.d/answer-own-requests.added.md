- `McplServerConnection.answerRequests(methods)`: code that opens a connection itself answers requests by the server's
  own methods, as `server-request` events with a responder, where they were answered -32601. No server config names such
  methods, so a connection the framework opens is as it was, and a method the host handles can't be taken over.

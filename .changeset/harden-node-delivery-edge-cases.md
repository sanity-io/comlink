---
'@sanity/comlink': patch
---

Fix edge cases in node fetch, handshake and status handling:

- Stop waiting for a response to a `fetch` whose signal was aborted right after it was sent, instead of resolving it.
- Reject `fetch` calls that were still waiting to be sent when the node is stopped, instead of leaving them pending.
- Ignore handshakes from messages without a `source`, which previously crashed the node on its first response.
- Ignore handshakes with a sequence number that isn't a safe integer, which previously stopped all later messages from being delivered.
- Keep `fetch` timeouts longer than `setTimeout` supports waiting for a response, instead of failing immediately.
- Apply the `onStatus` filter to the current status it calls back with, and call back with the current status for every subscriber.

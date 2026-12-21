---
'@sanity/comlink': minor
---

Deliver messages reliably across iframe reloads, lost or reordered messages and re-handshakes

Messages sent with `post` and `fetch`, and responses to them, are now delivered exactly once and in order. Senders retain messages until the receiver acknowledges them and retransmit them with backoff, fetches aborted before they are sent are never sent, and connections recover when a node reloads, even with heartbeats disabled. Peers on earlier versions don't advertise reliable delivery during the handshake and are sent messages as before.

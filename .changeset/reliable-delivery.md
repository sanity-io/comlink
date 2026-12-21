---
'@sanity/comlink': minor
---

Reliable message delivery: messages posted through Channels and Nodes are now sequenced, retained until acknowledged by the receiving side, and retransmitted across reconnects, so messages are no longer silently lost when an iframe reloads while a connection still appears open — including when heartbeats are disabled. Receivers deliver messages to handlers exactly once and in send order despite dropped, duplicated, delayed or reordered packets, and `fetch()` requests issued while disconnected resolve after reconnecting instead of vanishing. Peers that predate reliable delivery are detected during the handshake and keep the previous send-once behavior. Pending queues are bounded (configurable via the new `delivery` option), and overflow is reported through a `delivery.dropped` internal event rather than dropped silently.

---
'@sanity/comlink': patch
---

Fix reliable-delivery edge cases found under adversarial testing:

- Prevent duplicate message delivery when a delayed handshake message from a replaced iframe or controller arrives before an in-flight acknowledgement completes.
- Stop and remove completed `requestMachine` child actors via `enqueue.stopChild` instead of retaining them and their message payloads indefinitely.
- Ignore non-object `MessageEvent.data` payloads in `listenFilter` instead of crashing and stopping `Connection` and `Node` actors.
- Only send `MSG_HANDSHAKE_ACK` when a handshake completes, not when disconnecting during `handshaking`.

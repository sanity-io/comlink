---
'@sanity/comlink': patch
---

Fix connections handshaking over and over, without delivering what nodes send, when several nodes in a window share a name. Visual Editing and the loaders each connect a node named `loaders`, for instance. Every node with the name now takes part in the session: messages are retained until each of them acknowledged them, and what each node sends is sequenced on its own.

---
'@sanity/comlink': patch
---

Fix more edge cases of reliable delivery:

- Ignore handshakes that advertise reliable delivery with a sequence number, protocol version or peer id that can't be used, instead of connecting without acknowledgements or stopping the actor.
- Deliver to a reloaded peer that first receives an outdated handshake, which previously never delivered anything sent after it.
- Reject a `fetch` made after the node was stopped, and resolve a `fetch` that is answered without data, instead of leaving them pending.
- Accept `responseTimeout` in the options of `fetch` on the `Node` type.
- Keep the channel id of messages when the compatibility map passed to `createListenLogic` removes it, which released versions of `@sanity/presentation-comlink` do when several listeners share a window, including the listeners of another copy of the library.
- Deliver what nodes without reliable delivery send while a connection handshakes again, instead of dropping it.

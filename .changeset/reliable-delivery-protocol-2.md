---
'@sanity/comlink': patch
---

Advertise version 2 of the reliable delivery protocol, and exchange messages without acknowledgements with the peers of 4.1.0 and 4.1.1, as with the releases before them. Those two releases handshake over and over when several nodes in a window share a name, and discard what they are sent when the compatibility actors of `@sanity/presentation-comlink` erase its channel id. Updating either side of a connection now restores delivery, and reliable delivery takes this release on both sides.

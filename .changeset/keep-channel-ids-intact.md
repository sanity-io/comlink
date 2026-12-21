---
'@sanity/presentation-comlink': patch
---

Fix the compatibility actors erasing the channel id of messages when several listeners share a window, which kept peers with reliable delivery from delivering and acknowledging them, including those of channels that don't use the compatibility actors.

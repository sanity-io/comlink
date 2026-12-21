---
'@sanity/comlink': patch
---

Keep a connection alive when `post()` or `fetch()` is given a payload that `postMessage` cannot clone, and send a snapshot of each payload so a later mutation cannot block delivery.

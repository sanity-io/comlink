---
'@sanity/comlink': patch
---

Keep a connection alive when `post()` or `fetch()` is given a payload that `postMessage` cannot clone, so later messages are still delivered.

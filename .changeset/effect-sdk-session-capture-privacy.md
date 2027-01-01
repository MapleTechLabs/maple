---
"@maple-dev/effect-sdk": patch
---

Session replay network events: a reused `XMLHttpRequest` no longer records a response under the URL of the request before it, and a request that started before consent was withdrawn is never recorded after consent is granted again.

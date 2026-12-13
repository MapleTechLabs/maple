---
"@maple/browser-session": patch
"@maple-dev/browser": patch
"@maple-dev/effect-sdk": patch
---

Apply the existing length limits to bigint values sent by JavaScript callers. Identity traits keep up to 256 decimal characters and event properties keep up to 1,024.

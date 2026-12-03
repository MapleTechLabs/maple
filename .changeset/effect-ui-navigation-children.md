---
"@maple-dev/effect-sdk": patch
---

Effect UI: Command and query spans started during a page load or navigation are its children again, so `pageload <Route>` and `navigate <Route>` spans export with their real duration. Effect UI starts every such span with `root: true`, which the navigation tracer used to skip.

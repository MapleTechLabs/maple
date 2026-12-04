---
"@maple-dev/effect-sdk": patch
---

Effect UI: a stream query no longer holds a page load or navigation open. Its span lasts as long as its stream, so a page with a stream query open (a theme, a sync engine's subscription) kept its navigation running until the 30s cap, marked `maple.navigation.interrupted`. The query now lets go of the navigation once its first value reaches the page, and the navigation ends when its other children go quiet. The stream's span is unchanged and still exports when the stream closes.

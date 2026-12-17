---
"@maple-dev/effect-sdk": patch
---

Effect UI: a page loaded in a background tab no longer holds its page load or navigation open to the 30s cap. A hidden tab paints no frame, so a Command waiting for one (a toast's enter, a transition) never ended and kept the navigation running, marked `maple.navigation.interrupted`. While the page is hidden, a Command now holds a navigation only once it has started traced work (a fetch or any other span); queries hold it as before. A navigation the page was hidden during carries `maple.navigation.hidden: true`, and a capped one names the children that still held it in `maple.navigation.pending`, leaving out any name the app's `dropSpanNames`, `dropSpanSubtrees` or `dropSpan` would keep from export.

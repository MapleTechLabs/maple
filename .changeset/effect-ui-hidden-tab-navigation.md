---
"@maple-dev/effect-sdk": patch
---

Effect UI: in a background tab, a Command waiting for a frame no longer holds the page load or navigation open to the 30s cap. A hidden tab paints no frame, so a Command waiting for one (a toast's enter, a transition) never ended and kept the navigation running, marked `maple.navigation.interrupted`. While the page is hidden, a Command now holds a navigation only once it has started traced work (a fetch or any other span); queries and other traced work still hold it, and can still reach the cap. A navigation the page was hidden during carries `maple.navigation.hidden: true`, and a capped one names the traced children that still held it in `maple.navigation.pending`. Names matching `dropSpanNames` or under `dropSpanSubtrees` are left out, no names are copied when a `dropSpan` predicate is set, and Commands with no traced work yet are only counted in `maple.navigation.pending_commands`.

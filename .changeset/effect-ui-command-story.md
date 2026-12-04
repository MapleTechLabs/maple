---
"@maple-dev/effect-sdk": minor
---

Effect UI: Command spans now say how the Command ended and what started it. `maple.effect_ui.command.outcome` is `Completed`, `Interrupted` (with `maple.effect_ui.command.interrupt_reason`, e.g. `switch` when a newer run replaced it) or `Failed`; `maple.effect_ui.command.result` names the message it sent back; `maple.effect_ui.command.wait` and `maple.effect_ui.command.outstanding` record a wait for refetches; `maple.effect_ui.source` and `maple.effect_ui.source_name` say where the issuing message came from (a `click`, another Command, a query). The messages a Command sends are events on its span, and other messages during a page load or navigation are events on that span, at most 50 per span. Only message tags, names and components are recorded, never message contents, models or props. A Command span now exports once the runtime logs its end, at its own end time.

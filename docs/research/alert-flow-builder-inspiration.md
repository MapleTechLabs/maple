# Alert flow builder: what other builders do well

2026-12-01. Research for the alert flow canvas (`apps/web/src/page/alerts/flows/editor`). Sources
are each product's public docs and Mobbin screens, read on that date. Linear, Vercel and Rootly are
not covered: nothing public describes a canvas builder of theirs in enough detail to learn from.

## Where the builder stood

- A step was added from a row of twelve buttons. It landed unwired in the middle of the canvas,
  and the person then had to drag an edge to it.
- A saved flow opened fitted to the pane, at about half size. No card text could be read.
- With nothing selected, the inspector showed the flow as an indented block of monospace text.
- Each output's name was written twice: on the card and again on its edge.
- A new flow opened on an empty canvas with one line of help in the inspector.
- At 390px the palette took most of the screen and the canvas was about 190px tall.

## What each product does that applies here

| Product                                                         | What it does well                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Datadog Workflow Automation                                     | Every step has a plus under it that opens the action catalog. A branch gets one plus per outcome. Two branches join by dragging a plus onto another step. Run history is a toggle on the same canvas, with the failing step linked.                                                         |
| n8n                                                             | A plus on a node's output, `N` or Tab to open a searchable node panel, and a node picked from the panel is wired to the selected node. `1` fits the workflow, `0` resets the zoom. An empty workflow shows "Add first step" and lists only triggers.                                        |
| Zapier                                                          | Plus signs on the canvas each place a new action at that spot, between steps or at the end of a path. Paths have names. The editor is a flow diagram with the step's details in a sidebar.                                                                                                  |
| Retool Workflows                                                | Dragging out of a block opens an "Add block" picker and wires the new block in. A block that is not wired shows a warning. Delete removes the selected block.                                                                                                                               |
| incident.io Workflows                                           | Not a canvas: trigger, conditions, delay and steps as cards read top to bottom. Each condition is a short chain of chips. "Add step" opens a drawer of steps in categories.                                                                                                                 |
| Temporal Web UI                                                 | The compact history view groups events and counts repeats on one line instead of drawing each. Pending work is drawn dashed. Filters show only failed or pending events.                                                                                                                    |
| PagerDuty Event Orchestration                                   | Rules are conditions plus actions with a catch-all at the end, so an event no rule matches is still handled and seen. Only the public schema was found, not the editor.                                                                                                                     |
| Twenty, Pipedrive, Customer.io, Plain, Loops, Langdock (Mobbin) | The step picker opens in the right panel, not as a popup over the canvas: a search field over steps grouped by kind, each with a one-line description. Edge labels name a branch's paths. A new workflow starts from a trigger list or a template. Cards show an icon, a kind and one line. |

## Ranked changes

1. **Add a step where it goes.** A plus under each free output and on each edge, opening a
   searchable picker in the inspector. The picked step is wired in. Built.
2. **Open readable.** Never fit below a readable zoom: open on the first step and pan. Keep
   "fit all" one key away. Built.
3. **A card that reads as a sentence.** Kind icon, label, then the clause as the prominent line,
   with the label not repeated in it. Built.
4. **An outline instead of the text block.** The steps in order, indented under each decision,
   each one a button that selects the step and brings it into view. Also the way to read and
   reach a flow on a phone. Built.
5. **A first-run state.** Start from a signal or a template on the canvas itself. Built.
6. **Keyboard.** `N` adds from the selected step, Escape closes, `0` and `1` for the two fits,
   `+` and `-` to zoom. Built.
7. **Name each output once.** On the card; the edge keeps only the backtest count. Built.
8. **Minimap.** Left out: with a readable zoom and the outline, a flow of at most 40 steps does
   not need one.
9. **Counts and failures in the run overlay as a filter** (Temporal's failed-only view). Later:
   the overlay already marks the path taken; a filter matters once runs fan out.
10. **Worst-case time to page per path**, shown on the action cards. Later: it needs the
    engine's wait and investigate caps summed along each path, which is a domain helper.
11. **A join affordance** (Datadog's drag a plus onto a step). Not needed: dragging from an
    output dot already joins paths.

## Sources

- Datadog: https://docs.datadoghq.com/actions/workflows/build/,
  https://docs.datadoghq.com/actions/workflows/actions/flow_control/,
  https://docs.datadoghq.com/actions/workflows/test_and_debug/
- n8n: https://docs.n8n.io/keyboard-shortcuts/, https://docs.n8n.io/courses/level-one/chapter-1/
- Zapier: https://zapier.com/blog/introducing-visual-editor/,
  https://zapier.com/blog/zap-editor-design-update/
- Retool: https://docs.retool.com/workflows/guides/blocks,
  https://docs.retool.com/workflows/reference/keyboard-shortcuts
- incident.io: https://docs.incident.io/workflows/getting-started
- Temporal: https://docs.temporal.io/web-ui,
  https://temporal.io/changelog/updated-event-history-timeline-view-is-now-available
- PagerDuty: https://github.com/PagerDuty/go-pagerduty/blob/main/event_orchestration.go
- Mobbin: Twenty https://mobbin.com/screens/9d22a2b6-d7b5-4a30-bdca-ac304b1da7b2,
  Pipedrive https://mobbin.com/screens/c878ffe9-29df-4eed-a916-eea99ad2b3cc,
  Customer.io https://mobbin.com/screens/eea60c2f-9308-4c84-b339-baf924ffa085,
  Plain https://mobbin.com/screens/77e1e0c8-64ca-4423-8802-97b13659984c,
  Loops https://mobbin.com/screens/df587240-fc54-4b3d-b3c0-62598abf6040,
  Langdock https://mobbin.com/screens/d4af1549-a606-46fa-9512-e9eb8e0f0d76

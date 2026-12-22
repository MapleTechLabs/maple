# Engineer Overview

The Overview at `/` adapts to the engineer and the workspace. Active alerts stay above
the layout. The analyst Overview is separate.

The fleet, timeline, impact and pulse explorations all gave engineers the same starting
point. They left cloud spend, infrastructure pressure and pull request reviews too hard
to find. We chose a personal layout with up to four suggested sections and a library of
nine sections. Telemetry keeps the original ingest totals and detailed charts available.

## Which sections show

- Start with synced cloud costs, reporting infrastructure, enabled GitHub reviews and
  services. Other signals and recent usage can bring in web analytics, error groups,
  agent sessions, deployments or telemetry. Respect deployment access and rollout.
- Rank by the number of distinct UTC days each area was visited in the last 14 days.
  A reload adds no weight. Workspace priority breaks ties, health first. **Why these sections?**
  explains the result while the layout is automatic.

## Where sections sit

The wide column holds what can say something is wrong: Services, Infrastructure health,
Error groups and Deployments. The rail beside it holds the rest, flat and split by
hairlines: Cloud cost, Code reviews, Web analytics and Agent sessions. Telemetry is a row
of charts under both. Below 56rem of page width the rail goes under the wide column. When
one column is empty there is no rail, and the cards of the other pair up.

A card stands as tall as it did with its answer on the last visit, so nothing moves while
answers land and no card keeps blank space. It grows when it has more to show. The heights
are kept in browser storage for one window width. A first visit has none, so it reserves
each card's usual height instead.

## Changing the layout

There is no edit mode. The controls sit on the cards and every change saves at once.
A card shows its reorder grip and its menu only while it is pointed at, holds
keyboard focus or has the menu open, so a card at rest is only its content. Touch
has no hover, so there the controls always show.

- Drag a card by its header to reorder it within its column. A bar shows where it lands:
  before the target in the top half of its box, after it in the bottom half. The grip takes
  the up and down arrow keys, and the card menu has **Move earlier** and **Move
  later**, which is also the way to reorder on touch.
- The card menu of Services, Cloud cost and Infrastructure health also picks what
  the card shows (for example **Needs attention**, **Slowest** or **Busiest**
  services). A view uses the data the card already loads.
- **Remove card** leaves **Undo** where the card was for ten seconds and moves focus
  to it. The last card cannot be removed. A card that is added or restored takes the
  focus on its reorder grip.
- A saved card the viewer may no longer see stays saved behind the visible ones and
  returns with the access. When no saved card is visible, the suggested layout shows.
- Reordering, adding and removing fix the order. Changing only a view keeps the
  automatic ranking. **Go back to suggested** drops the order and views, and offers the
  same Undo.
- **More for your Overview** lists the sections that are available and hidden. A
  click adds the card at the end.
- **Not set up yet** lists Cloud cost, Infrastructure health, Code reviews and Web
  analytics when their probe answered that nothing is connected, each with what it
  would show and a link to set it up. It follows the feature suggestions setting in
  the page menu. With suggestions off these sections are ordinary cards to add.
  An answer a failed lookup or a failed Reload left standing is not one: the section
  stays a card to add, and its card says the sources could not all be checked.
- Show at most one contextual suggestion. Previewing a budget or post-deploy check
  never changes workspace settings. Dismissal suppresses any replacement for the
  rest of the visit. The page menu can restore suggestions or turn them off.

## Why this model

The first customizer was a separate list, the second the 12-column grid editor from
custom dashboards behind an **Edit** button. Neither felt right, so five directions
were prototyped side by side on the real page (2026-12-13) and this one was picked:
controls in place, plus the setup group from the Library direction.

The equal cards of that version had three sizes, Small, Medium and Wide. The columns
replaced them (2026-12-22): every section had the same weight whatever it was for, and a
row was as tall as its tallest card. A saved size is ignored.

Rejected:

- **Grid editor (the previous model).** Free placement and resize handles are more
  than a nine-card page needs, and the Edit, Done and Cancel round trip made a small
  change feel like a task. It also reused dashboard gesture code that the Overview
  then had to keep in step.
- **Library panel as the whole model.** A side panel of every section with switches
  is good for finding sections but poor for arranging them: order and size are
  changed away from the thing they affect. Its **Not set up yet** group was kept.
- **Views.** Named layouts (On call, Cost review) add a concept to manage before
  anyone has asked for a second layout.
- **Pins.** Pinning single numbers from other pages makes a wall of unrelated
  figures and needs a pin control on every page before it is useful.

Limits of this version, each a possible follow-up: a section's health does not change its
place in the column; the tiles under **More for your Overview** describe a section
instead of showing its numbers, because hidden sections load nothing; SLOs and
uptime have no card yet; preferences do not sync between browsers.

## Storage

The layout, dismissed suggestions and recent area/day pairs live in browser storage
scoped by organization and user. Self-hosted installations use a shared local identity.
The activity history contains no URLs, searches or resource names. If storage is
blocked, changes last for the current visit. Layouts saved by the grid editor keep
their order and lose their grid positions.

With feature suggestions on, a saved layout still asks whether cost and reviews are
connected, so **Not set up yet** can list them. Their data is only loaded for cards
on the page.

## Measuring it

Because the layout lives only in the browser, product events are the only record of how
people use it. `overview_viewed` is sent once per visit, after the layout and the cost,
review and presence probes answer. It records the cards in order, whether the layout was
arranged, and what was offered as setup or as a card to add. `overview_layout_changed`
records each add, remove, move, drag, view change, Undo and reset.
`overview_suggestion_used` records previews, dismissals and the suggestions switch.
No event records a click on a card's content: read where the session went next instead.

The lab states `/lab/overview?item=personalized`, `customized` and `not-set-up` use
fixture data and make no preference writes.

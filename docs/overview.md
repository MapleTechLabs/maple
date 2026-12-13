# Engineer Overview

The Overview at `/` adapts to the engineer and the workspace. Active alerts stay above
the layout, including during customization. The analyst Overview is separate.

The fleet, timeline, impact and pulse explorations all gave engineers the same starting
point. They left cloud spend, infrastructure pressure and pull request reviews too hard
to find. We chose a personal layout with up to four suggested sections and a library of
nine sections. Telemetry keeps the original ingest totals and detailed charts available.

- Start with synced cloud costs, reporting infrastructure, enabled GitHub reviews and
  services. Other signals and recent usage can bring in web analytics, error groups,
  agent sessions, deployments or telemetry. Respect deployment access and rollout.
- Rank by the number of distinct UTC days each area was visited in the last 14 days.
  A reload adds no weight. Workspace priority breaks ties. **Why these sections?**
  explains the result.
- **Edit** opens the same 12-column grid used by custom dashboards. **Add widget**
  lists available Overview widgets. Drag the grip to move a widget or the bottom
  right corner to resize it. With the grip focused, press Space to pick up, use
  arrows to move or Shift + arrows to resize, then Space to drop or Escape to cancel.
  Narrow screens use up and down buttons and keep the desktop grid dimensions.
- **Done** saves the personal layout. **Cancel** discards the draft. Changing only
  the feature suggestions switch preserves automatic ranking. **Restore suggested
  layout** followed by **Done** resumes automatic ranking.
- Show at most one contextual suggestion. Previewing a budget or post-deploy check
  never changes workspace settings. Dismissal suppresses any replacement for the
  rest of the visit. The editor can restore suggestions or turn them off.

The layout, dismissed suggestions and recent area/day pairs live in browser storage
scoped by organization and user. Self-hosted installations use a shared local identity.
The activity history contains no URLs, searches or resource names. Preferences do
not sync between browsers. If storage is blocked, changes last for the current visit.

The lab state at `/lab/overview?item=personalized` uses fixture data and makes no
preference writes.

# Maple for iOS

A native SwiftUI client for Maple, reading the **v2 public API**. Four tabs
and a search tab, in the order the questions get asked (see [`PRODUCT.md`](PRODUCT.md)):

- **Overview**: is anything wrong right now? Status headline, open alerts with
  the rule's own last hour, services needing attention, what's new in 24h. A
  shift card leads the board when the organization has on-call schedules: on
  call now and until when, or the next shift. It opens **On call** (your shifts,
  who holds each schedule, coverage gaps), and a schedule row there opens the
  read-only **Schedule** screen with who covers the next 14 days. Someone on
  call, or within 7 days of a shift, is warned when a page would not reach
  this phone.
- **Services**: the list, and a detail that leads with a health verdict and
  its reason, one full-width scrubbable chart per golden signal (throughput,
  errors, latency percentiles), window aggregates, scoped alerts, the busiest
  operations re-rankable by failures / p95 / volume, and issues. It paints from
  one request, `GET /v2/services/{name}/overview`, which composes the summary,
  an all-signal timeseries and the operations server-side; alerts and issues
  arrive in a second pass.
- **Triage**: the triage hub, with incidents (with a "why" detail: what the rule
  saw, what changed on the service, likely cause, timeline) and error
  issues.
- **Explore**: traces, logs and read-only dashboards under one tab.
- **Search**: services, issues and trace ids; a 32-hex query opens that trace.

## Getting started

```bash
brew install xcodegen        # once
cd apps/ios && ./scripts/bootstrap.sh
```

That generates `Maple.xcodeproj` and opens it. On first run it also copies
`Config/Secrets.example.xcconfig` to `Config/Secrets.xcconfig` — put a Clerk
publishable key in there before running, or the app stops at launch with a
message telling you the same thing.

Which key depends on which API you point at:

| `MAPLE_API_BASE_URL`    | Clerk instance                | Key                                                            |
| ----------------------- | ----------------------------- | -------------------------------------------------------------- |
| `https://api.maple.dev` | production, `clerk.maple.dev` | `PUBLIC_CLERK_PUBLISHABLE_KEY` from `.env.local` (`pk_live_…`) |
| `http://localhost:3472` | dev                           | `CLERK_PUBLISHABLE_KEY` from `.env.local` (`pk_test_…`)        |

They are not interchangeable: the API verifies a token against its own Clerk
instance, so a `pk_test_` session against `api.maple.dev` is rejected.

Xcode will ask once to trust the swift-openapi-generator build-tool plugin.

`./scripts/typecheck.sh` typechecks the app and the widgets in seconds, without a build. It reads the
packages' modules from an earlier simulator build, so build once first, and again after a change
under `Packages/` or an Xcode update.

## Layout

```
project.yml                  XcodeGen source of truth; Maple.xcodeproj is generated + gitignored
Config/                      xcconfigs; Secrets.xcconfig is gitignored
Maple/App                    entry point, auth gate, build-time config, Route
Maple/Auth                   token provider, session state machine, org picker
Maple/DesignSystem           tokens, type scale, service colours, shared primitives
Maple/Features               Home, Services, Alerts (incidents), Issues, Explore, Search, OnCall
Maple/Components             LoadableView, formatting, Sparkline, alert formatting
Maple/Fixtures               FixtureAPI — the app without Clerk or a network
Maple/Widgets                publishes the widget's snapshot; background refresh
Maple/Resources/Fonts        Geist + Geist Mono (SIL OFL)
Widgets/                     the Home Screen / Lock Screen widget extension
Packages/MapleAPI            the generated API client — builds and tests with plain `swift test`
```

Everything that is worth unit-testing lives in `Packages/MapleAPI`, which has no
UIKit, no simulator, and no signing requirement. That is why CI runs
`swift test` there first: it fails in about a minute rather than after a full
app build.

## Push notifications

`Maple/Push` owns it. `PushRegistrar` asks for permission the first time an
incident is opened (or from the bell on Home), receives the APNs token via
`AppDelegate`, and keeps `PUT /v2/mobile_devices/{token}` in step with
(token, organization, permission, preferences) through one `.task(id:)` on the
tab root. Registration is per organization; sign-out unregisters. A tapped
notification lands on the incident (`AppNavigation.openIncident`).

A page (an escalation step reaching you) arrives in the `MAPLE_PAGE` category,
which `AppDelegate` registers at every launch with two actions. **Acknowledge**
runs in the background without unlocking the phone
(`PushRegistrar.acknowledgeFromNotification`), against the organization the page
names; if the request fails a second banner says so and opens the incident.
**Open incident** takes the same path as a tap. The category string is shared
with `PAGE_NOTIFICATION_CATEGORY` in `MobilePushService.ts`.

**Will a page reach this phone?** `PageReachability` (in `Packages/MapleAPI`,
with tests) takes what the phone knows (permission, banners, sound, Time
Sensitive, and whether the server holds its registration) and answers
`.reachable` or the one most severe problem with its fix: ask for permission,
open Maple's notification settings, or register again. `PushRegistrar` reads
those facts whenever the app comes to the front, so a fix made in the Settings
app shows on return. `PageReachabilityCard` draws the problem on Overview (under
the shift card) and at the top of On call, only for someone on call now or
within 7 days of a shift. The notification settings sheet shows it too, above
**Send a test page**, except a permission problem its Permission card already
states.

**Send a test page** (`POST /v2/mobile_devices/test_page`, `sendTestPage()`)
asks the server to page the caller's own phones the way a real page is
delivered, and one line under the button says what came of it. The push carries
`maple_kind: "test_page"`: it shows as a banner with its sound even with the app
open, and a tap opens the app and goes nowhere. The button is in the settings
sheet and at the bottom of On call, and each press is a `push.test_page` span.

The server side is `packages/backend/src/services/push` + `packages/backend/src/platform/Apns.ts`; it sends
only when `APNS_TEAM_ID` / `APNS_KEY_ID` / `APNS_PRIVATE_KEY` are set on the
alerting worker. `aps-environment` in the entitlements is `development` and
Xcode flips it for archives; the app reads whichever landed in the embedded
profile to pick the APNs host, and treats a missing profile (TestFlight and App Store
installs have none — Apple re-signs and strips it) as production. The simulator on Apple silicon does get a token, but
nothing is delivered to it from a Worker — registering from the simulator
leaves a row Apple rejects with `BadDeviceToken`, which disables it.

## The Lock Screen Live Activity

A **critical** incident raises a Live Activity — the card that sits on the Lock
Screen until the incident resolves, counting how long it has been going on. It
is declared in the same widget extension (`Widgets/IncidentActivityWidget.swift`)
but it is not on a timeline: what it shows is whatever the last APNs push said.

Three tokens are in play, which is the whole complexity of the feature:

| Token               | Who issues it             | What it does             |
| ------------------- | ------------------------- | ------------------------ |
| APNs device token   | iOS, once per install     | notifications            |
| push-to-start token | ActivityKit, per install  | **creates** an activity  |
| activity push token | ActivityKit, per activity | **updates and ends** one |

The push-to-start token means the phone never has to have opened the app for an
incident to appear: it rides along on the device registration, and the server
pushes to it directly. The activity's own token only exists once the activity is
running and is handed to the _app_, so `LiveActivityController` posts it back to
`PUT /v2/mobile_devices/{token}/live_activities/{incident_id}`. Without that
second token an activity would start and then freeze on the numbers it started
with. Because both ride on the device row, a phone that refused notification
permission gets no Live Activities either — the registration that carries the
start token never happens.

Server side, `MobilePushService.syncLiveActivities` starts on `trigger`, updates
on `renotify`, and ends on `resolve` with a resolved state that clears itself
after five minutes. The activity is sent **in addition to** the notification,
never instead of it.

The card carries a sparkline of the last twelve checks with the threshold ruled
off dashed — the shape answers what the number cannot, which is whether this is
still climbing. Two details make it honest: the current value is **appended** to
the series server-side, because `alert_checks` goes through the ingest pipeline
and the check that fired the push is usually not queryable yet; and the chart is
**not zero-anchored** here (`Sparkline(anchorsToZero: false)`), because at 30pt
tall a zero-anchored 2%→9% climb is a flat line. The checks are read lazily —
`IncidentPushEvent.recentValues` is an unevaluated Effect, so the warehouse query
happens only for a critical incident that has somewhere to draw itself.

Two shapes are wire contracts with no runtime error when they drift, so both are
pinned by tests in `MapleWidgetDataTests`:

- the **type name** `IncidentActivityAttributes`, which the start push names in
  `aps.attributes-type` (`LIVE_ACTIVITY_ATTRIBUTES_TYPE` on the server), and
- the **snake_case coding keys and epoch-second dates** in
  `IncidentActivityAttributes`. ActivityKit decodes with a plain `JSONDecoder`,
  whose default date strategy is Apple's 2001 reference date — an ISO-8601
  string does not decode, and a failed decode is silence, not an error.

### Answering from the card

While the incident is firing and nobody has it, the card and the expanded
Dynamic Island carry **Acknowledge**, with who the next escalation step pages and
a countdown to it. The button is `AcknowledgeIncidentIntent` (in
`MapleWidgetData`, which both targets link), a `LiveActivityIntent`: iOS performs
it in the app's process, where `IncidentActivityActions.acknowledge`, set in
`MapleApp.init`, sends the same request as the banner's Acknowledge with the same
20 second deadline and failure banner.

Who acknowledged and who is paged next are **not in the server's pushes**. The
app reads the incident and writes them into the content state
(`LiveActivityController.incidentChanged`): when a card starts, when the app
comes to the front, and with the answer to an Acknowledge. A content state
replaces the previous one whole, so a later push (a `renotify`) drops them again
and the card reads "Unacknowledged" with no countdown until the app next runs.
The card goes stale at the next page's time, and a stale card stops showing the
countdown: by then the step has run and nothing on the Lock Screen knows what it
did.

A page also starts the card on the paged person's phones
(`MobilePushService.pageMember`), so a warning incident that pages someone gets
one too. A critical incident already started one for everyone who asked for
critical incidents, so those phones are skipped, and the app takes a second card
for the same incident down again if both ever arrive.

Whether the button acts on a locked phone without Face ID is iOS's decision; the
intent asks for `.alwaysAllowed`. This needs checking on a device.

Live Activities render in the simulator but cannot receive pushes; verifying the
push path needs a device. `NSSupportsLiveActivities` is on the **app's**
Info.plist, not the extension's.

## The Home Screen widgets

A third widget, **Pages**, is described under [The Pages widget](#the-pages-widget) below,
and **On call** and **Schedule** under [The On call and Schedule widgets](#the-on-call-and-schedule-widgets).

`Widgets/` is a WidgetKit extension with two widgets:

- **Ongoing issues** — what the app's "Needs attention" filter returns over the
  last 24 hours, worst first (severity, then whether it is paging, then
  recency). Small, medium and large, plus all three Lock Screen accessories. A
  row taps through to that issue (`maple://issue/<id>`), the rest of the widget
  to the Errors list (`maple://issues`).
- **Throughput** — traffic over the last hour with its trend, error rate and
  p95, for the whole organization or for **one service the user picks in the
  widget itself** (long-press → Edit Widget → Service). That picker is an
  `AppIntentConfiguration`: `SelectServiceIntent` with a `ServiceEntity` whose
  query reads the published snapshot, so the choices are the services the app
  last saw — the extension queries nothing. Unset means the organization total,
  which is the useful default. Taps open the service (`maple://service/<name>`)
  or the Services tab.

Deep links are handled by `AppNavigation.open(_:)`, which owns both tab stacks.
Every widget must also be listed in `MapleWidgetBundle` — one that compiles but
is missing from that body never appears in the gallery, with no error anywhere.

**The extension fetches for itself.** It used to render only what the app had
published, which meant the Home Screen was as fresh as the app's last run — for
most people, hours. The provider was already being woken roughly hourly; it was
spending every one of those wake-ups re-rendering the same bytes.

It still holds no Clerk session: those tokens live one minute, and two
processes refreshing the same rotating refresh token is a way to sign the user
out. Instead the widget authenticates with a **device-bound credential**
(RFC 9449 DPoP):

- The app creates one P-256 key per organization, in the Secure Enclave where
  there is one and as a this-device-only software key where there is not (the
  simulator). It lives in its own keychain group, `com.maple.mobile.widget-keys`,
  shared with the extension; Clerk's group is not. Items are
  `AfterFirstUnlockThisDeviceOnly` so Lock Screen widgets can sign while locked.
- The app registers the public key with `PUT /v2/device_credentials/{installation_id}`
  (a `DPoP` proof signed by that key, plus an App Attest attestation when
  `DCAppAttestService.isSupported`), re-registers it a week before `expires_at`,
  rotates on 409 or near the 90-day hard cap, and deletes it on sign-out.
- The extension trades a proof for a one-hour token at `POST /v2/device_tokens`,
  caches it in memory and the App Group, and sends `Authorization: DPoP` with an
  `ath`-bound proof. `invalid_token` earns one new token; `invalid_device_credential`
  stops fetching and adds "open Maple" to the age line until the app registers again.

A stolen App Group copy is therefore useless off the phone. Against an API that
answers 404 to device credentials, the app falls back to the legacy `maple_ak_`
key (`PUT /v2/widget_credentials`: read-only, 14 days, re-minted with 4 left, kept
in a backup-excluded App Group directory), and deletes it once a device credential works.

The extension still does not link `MapleAPI`: it gets ~30MB and a few seconds,
and the generated client is 30k lines plus `OpenAPIRuntime`. The hand-written
client for that one endpoint is `WidgetSummaryFetcher`, and the whole module —
snapshots, ranking, store, formatters, fetch — is
`Packages/MapleAPI/Sources/MapleWidgetData`, covered by `swift test`.

The fetch **enriches** a timeline; it never gates one. `makeEntry` runs first and
would answer on its own, so a fetch that fails, times out, or never happens
costs nothing but freshness — the widget renders its last snapshot with an
honest age, which is what it did before it could fetch at all. The rules that
keep that true:

- 5s total budget, `waitsForConnectivity = false`. A killed provider costs a
  rebuild from a metered budget having rendered nothing.
- Snapshots are written to the App Group **before** the entries are built, so a
  provider killed on the way to rendering still leaves the data behind.
- One fetch covers both widgets, and `WidgetSummaryFetcher` coalesces: three
  pinned instances woken together make one request between them. A stamp written
  to the App Group before the request covers the app racing the extension.
- A 401 or 403 is **terminal**. A rolled credential answers 401 forever, and
  retrying every rebuild would spend the whole day's budget on failures. Only
  the app can lift it, by minting again — which it does, and then reloads.
- `refreshAfter` stays at 45 minutes. The date in a `TimelineReloadPolicy` is a
  floor, not a promise: asking four times as often does not get four times the
  rebuilds, it gets a widget that has spent its allotment by mid-afternoon.
  Repeated failures back off further (15m → 30m → 1h → 4h).

The extension links no telemetry, so a fetch that fails there fails in complete
silence — which is the exact shape of the bug this replaced. It records
`WidgetFetchState` into the App Group and `WidgetPublisher` drains it onto the
next `widget.refresh` span.

One organization costs **one request**: `GET /v2/widget_summary`, which returns
both surfaces in a payload sized for a Home Screen. It used to cost four —
issues, the service list, a `group_by: service` timeseries and an ungrouped one
— and the composition was the problem: a `BGAppRefreshTask` gets tens of
seconds, and four round-trips per organization is how a background round runs
out of them having written nothing.

That endpoint is deliberately its own scope family rather than a shaped view
over `/v2/error_issues` + `/v2/services` + `/v2/traces/timeseries`. An API key's
required scope is derived from the first path segment, so a credential scoped
`widget_summary:read` reaches exactly this endpoint — which is what will let a
device credential live on a phone without being an organization read key.

The wire carries bucket **counts** and the bucket length; `WidgetSummaryPayload`
divides them on the way into a snapshot, so the sparkline and the headline are
both "per second" and cannot disagree. It also carries the raw naming fields
(`exception_type`, `error_label`, `exception_message`) rather than a rendered
title: `WidgetIssueTitle` owns the fallback and the app's issue list uses it
too, so a title cannot resolve differently on the Home Screen than in the list.

The app still publishes, in a reduced role the extension cannot cover: it owns
the organization index (the picker, and how an unconfigured widget resolves),
mints and renews credentials, warms a newly placed widget so it renders
immediately rather than showing "Open Maple", and clears everything on sign-out.
Four things trigger it:

- the tabs appearing, and every return to the foreground (`RootView`),
- an organization switch — the counts belong to one org, so a switch republishes
  at once rather than leaving the previous org's numbers on the Home Screen,
- `BGAppRefreshTask` while the app is closed (`WidgetRefreshScheduler`), kept as
  a fallback for one release now that the widget refreshes itself,
- a push arriving (`AppDelegate`).

An incident also sends a **silent wake-up** (`content-available`, priority 5,
collapsed per organization) so the Home Screen does not wait for the next
scheduled rebuild at the one moment its numbers are most wrong. It is a hint,
never a guarantee: iOS throttles background pushes on an unpublished schedule,
and it only reaches phones that accepted notifications at all. The widget's own
refresh is the mechanism; this makes it timely. See
`MobilePushService.refreshWidgets`.

The widgets render their own age rather than implying the numbers are current:
past thirty minutes they dim and say "updated 2h ago". Sign-out clears both
snapshots and the credential, locally and server-side; the Home Screen outlives
the session.

Both targets carry the App Group entitlement. With automatic signing Xcode
creates the group on first build; a mismatch between the two entitlements files
and `IssuesSnapshotStore.appGroupIdentifier` is silent — the widget simply
renders "Open Maple" forever.

## The Pages widget

`Widgets/PagesWidget.swift` shows what is paging you (small, medium, and the
Lock Screen's rectangular and inline families) with **Acknowledge on the
widget**. It follows the organization the app last showed.

- **Read.** `GET /v2/widget_summary/pages`, through `WidgetPagesClient` and the
  same device credential the other widgets use. Values arrive formatted, so the
  extension carries no unit logic. The snapshot is `PagesSnapshot` in the App
  Group, per organization.
- **Acknowledge.** `AcknowledgePageIntent` is performed **in the extension**, not
  the app, so it signs `POST /v2/widget_summary/pages/{id}/acknowledge` with the
  device credential. That needs the `widget_summary:write` scope, which the
  server grants at registration and on the next refresh of a key registered
  before it existed. `DeviceCredentialRegistrar.isCurrent` refreshes once when
  the stored record has no scopes at all. A widget whose credential cannot
  acknowledge draws **Open** in place of the button, and a tap that did not
  land turns the button into **Open to answer** until the next read.
- **Staying current.** A widget is not live: it redraws when WidgetKit rebuilds
  its timeline (every five minutes while a page waits, twenty otherwise, iOS
  permitting), and when the app tells it to. `PagesWidgetPublisher` reads and
  reloads it when the app comes to the front, when a push arrives, and when an
  incident is answered on any of the app's screens. The countdown is a timer
  text and ticks on its own; an extra timeline entry just after it runs out
  takes it down.
- **Fixture mode** has no server and no credential. `PagesWidgetPublisher`
  writes the snapshot from the fixture incidents and marks it `isFixture`, which
  makes the widget draw the button a registered phone gets. A tap there cannot
  land, and shows "Open to answer".
- **Quiet.** With nothing paging and the owner on call, the quiet state adds
  their shift (`Platform primary until Mon 09:00`) from the on-call snapshot
  below. It reads that snapshot from the App Group and makes no request for it.

## The On call and Schedule widgets

`Widgets/OnCallWidget.swift` says where you stand: small (`3d 6h` left on this
shift and who is next, or the next shift and who has it before you), medium
(**On call now**: schedule, who, until, with `Nobody` in the warning colour),
and the Lock Screen's rectangular and inline families. It follows the
organization the app last showed. `Widgets/ScheduleWidget.swift` is one rotation
over the next seven days, medium only.

- **Read.** One request serves both: `GET /v2/widget_summary/oncall`, through
  `WidgetOnCallClient` and the same device credential (`widget_summary:read`).
  The snapshot is `OnCallSnapshot` in the App Group, per organization, cleared
  at sign-out with the others. An answer for another organization is refused,
  and a revoked credential is recorded and then not used again.
- **One read, many dates.** Everything the views say is a function on the
  snapshot that takes the date (`viewerState(at:)`, `tableRows(at:)`,
  `strip(for:at:)`, `scheduleLine(for:at:)`), covered by `WidgetOnCallTests`.
  `timelineDates(from:)` gives the timeline an entry at each handoff, each
  midnight, and each hour the coarse `3d 6h` drops, so a handoff shows on the
  widget when it happens. Inside the last day the time left is a timer text.
  A snapshot older than its own 14 day window draws "Open Maple" instead.
- **Wording.** `MapleWidgetData` cannot import `MapleAPI`, so `WidgetTime.span`,
  `remaining`, `lead` and `handoffTime` reproduce `IncidentWording.span`,
  `OnCallWording` and `Format.handoffTime`. The tests pin the same strings.
- **Picking a schedule.** `SelectScheduleIntent` with a `ScheduleEntity` whose
  query lists the schedules in the stored snapshot. Unset means the schedule
  the owner is on call for, else the first. A picked schedule is found in
  whichever organization's snapshot holds it, and one that was deleted says so.
- **Taps** open `maple://oncall` and `maple://schedule/<id>`, with the
  organization as the `org` query item like every other widget link.
- **Staying current.** `OnCallWidgetPublisher` reads and reloads both kinds when
  the app comes to the front (once a minute per organization at most) and on a
  switch of organization. The read's outcome goes on the `widget.refresh` span
  as `maple.app.widget.oncall.read.*`.
- **Fixture mode** writes the snapshot from `FixtureAPI.onCallOverview()`: four
  schedules, the fixture user on call for Platform primary.

## Running without a sign-in

Set `MAPLE_FIXTURES=1` in the scheme's environment (Product → Scheme → Edit →
Run → Arguments), or from the CLI:

```bash
SIMCTL_CHILD_MAPLE_FIXTURES=1 xcrun simctl launch booted com.maple.mobile
```

A simulator build for this needs an ad-hoc signature. The unsigned build CI makes
(`CODE_SIGNING_ALLOWED=NO`) has no Keychain entitlement, so it crashes at launch
with error -34018, in fixture mode too:

```bash
cd apps/ios && xcodegen generate && xcodebuild build -project Maple.xcodeproj -scheme Maple \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath .build/fixtures \
  -skipPackagePluginValidation -skipMacroValidation \
  CODE_SIGN_IDENTITY=- CODE_SIGNING_REQUIRED=NO &&
  xcrun simctl install booted .build/fixtures/Build/Products/Debug-iphonesimulator/Maple.app
```

A tool that opens the app itself cannot pass `SIMCTL_CHILD_`. Set the variable on
the simulator first. Quit Maple if it is running, because it only reads the
variable at launch, then let the tool open it:

```bash
xcrun simctl spawn booted launchctl setenv MAPLE_FIXTURES 1
```

When you are done, unset it and quit Maple again:

```bash
xcrun simctl spawn booted launchctl unsetenv MAPLE_FIXTURES
```

Add `MAPLE_FIXTURES_FAIL_EVERY=3` (any `n`) to make every nth request fail as
if offline — the way to see the error state, the "Couldn't refresh" strip, and
"Try again" without pulling the plug.

`FixtureAPI` then stands in for the network with one believable organization
(nine services, a critical incident, a warning, issues, four on-call
schedules with the fixture user on call for one), generated
relative to now so timestamps always read as current, and the session is pinned
to `.ready` without touching Clerk. This is how screens get built and
screenshotted; it is not a test double for logic — that stays in
`Packages/MapleAPI`.

In fixture mode "Send a test page" answers as one phone reached, and nothing
arrives. To look at the reachability warning without touching the simulator's
notification settings, open `maple://debug/reachability/<state>` in a Debug
build, with `denied`, `timesensitive`, `unregistered` or `ok`:

```bash
xcrun simctl openurl booted maple://debug/reachability/timesensitive
```

The state holds until the app quits; any other word returns to what the phone
really reports.

## The API client is generated

`Packages/MapleAPI/Sources/MapleAPI/openapi.json` is **generated and committed**.
Regenerate it from the repo root after any change to the v2 contract:

```bash
bun run ios:openapi
```

`bun run ios:openapi:check` runs in CI's `quality` shard and fails if the two
drift.

The script (`scripts/generate-ios-openapi.ts`) does more than dump the spec. The
full v2 document is 94 paths and 480+ schemas, and Effect's JSON-Schema output
uses three idioms that generate unusable Swift:

| Contract emits                    | Without normalization              | After     |
| --------------------------------- | ---------------------------------- | --------- |
| `anyOf: [T, null]`                | `Union_23` with `.value1: String?` | `String?` |
| `anyOf: [number, enum["NaN", …]]` | a struct wrapping a `Double`       | `Double`  |
| `allOf: [{minLength}, {pattern}]` | struct with `value1`/`value2`      | `String`  |

It also prunes to the operations the app calls, merges the per-annotation-site
copies of a domain enum (`_maple_AlertSignalType_2` → `_maple_AlertSignalType`)
so one wire enum is one Swift enum, and collapses every error response to a
single `MapleErrorEnvelope`. Result: ~75 schemas instead of 480.

Adding a screen means adding its `operationId` to `IOS_OPERATIONS` in that
script and re-running it. A removed or renamed operation makes the script exit
non-zero rather than silently shrinking the client.

## The organization constraint

The v2 API has **no organization header**. It reads the org from the Clerk
session token's active-organization claim, and rejects a token without one
(`"Active organization is required"`). Two consequences shape the app:

1. The tab bar exists only in `AuthPhase.ready`. Building it and hiding it would
   let its `.task` modifiers fire requests that 401.
2. Switching orgs means re-minting the token, not changing a header. After
   `setActive`, `ClerkTokenProvider.invalidate()` forces the next fetch past
   Clerk's own token cache, and `SessionController.dataGeneration` increments so
   every screen's `.task(id:)` cancels and reloads.

A 401 whose message mentions an active organization routes to the org picker,
not to sign-out — the user is still authenticated.

Memberships are fetched with `user.getOrganizationMemberships(page:pageSize:)`,
paging to the reported total. Do **not** read `user.organizationMemberships`:
it is an `Optional` populated from the client payload and can be absent or
partial, which previously auto-selected multi-org accounts into whichever
organization happened to be in that payload. The auto-select-when-one path only
runs against a verified list.

The switcher lives in the title slot on both tabs. The gate alone is not enough:
once an organization is active the gate is unreachable, so without it a
multi-org account is stuck.

## The environment axis

Everything on screen is scoped twice: by organization, and by **deployment
environment**. `EnvironmentController` owns the second, and it is deliberately
shaped like the first — one app-wide choice, a control next to the switcher, and
a change that invalidates every screen at once rather than each screen growing
its own filter.

Both axes travel together as `SessionController.DataScope`, which the list
screens key `.task(id:)` on and store on their models. The environment is part
of what a model _is_ rather than something pushed at it, because it is not
always known when a screen first builds: `EnvironmentController.load` restores a
stored selection and drops one the organization no longer has, and the second of
those can only happen once the network answers. Making it part of the scope
rebuilds the affected screens when it resolves, whatever order the tasks
happened to start in — and rebuilds nothing when it does not. The detail screens
stay keyed on `dataGeneration` alone; they are unfiltered, so an environment
change cannot alter what they show.

The mechanism is where they differ, and the difference is the thing to know:

- The **organization** travels in the session token, so every request carries it
  whether the endpoint knows about it or not.
- The **environment** is a query parameter or body field, **per endpoint**. So
  `MapleClient.scoped(toEnvironment:)` reaches the reads that declare one and
  silently does not reach the rest.

What it does not reach, and why:

| Read                                  | Behaviour                                                                                                                                            |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v2/services/{name}`             | Aggregates across environments by contract — service detail is unfiltered.                                                                           |
| `/v2/alerts/*`                        | No filter exists. A rule's `environments` is the scope it fires on, not a filter over rules.                                                         |
| `GET /v2/error_issues/service_counts` | No parameters at all. **The one visible seam:** with an environment selected, a Services row's metrics are filtered and its open-issue badge is not. |

The picker's options come from `GET /v2/environments`, not from unioning
`deployment_environments` across a page of services — that listing is capped by
its own `limit`, so an environment appearing only on the hundredth service would
never be offered. The blank environment is never returned: the warehouse DSL
reads `''` as "no filter", so offering it would hand back every environment
under a label claiming otherwise.

The selection persists in `UserDefaults.standard` **keyed per organization**.
A single key would carry "staging" into an organization that has no such
environment, where it filters every screen to nothing and looks like an outage;
a stored value the organization does not have falls back to all environments.

Widgets pin their own environment, the way they pin their own organization —
two widgets, two environments, both correct at once. That makes snapshots
per `(organization, environment)`: one slot per organization would let a
production widget and a staging widget overwrite each other on every publish,
each then rendering the other's numbers under its own label. The unfiltered slot
keeps the key it always had, so a widget placed before this shipped needs no
migration.

## Design system

`Maple/DesignSystem` ports the product's visual language rather than inventing a
native one — see `DESIGN.md` and `packages/ui/src/styles/tokens.css`.

- **`Tokens.swift`** holds the palette in OKLCH, the same numbers as the
  stylesheet, converted to sRGB at runtime so a token can be diffed against the
  CSS by eye. Light and dark both resolve from one declaration.
- **`Typography.swift`** — the defining choice is that **Geist Mono is the body
  font**, with proportional Geist reserved for page titles and empty states.
  That inversion does most of the identity work; don't undo it. The TTFs are
  instanced from the `@fontsource-variable` packages and shipped under
  `Maple/Resources/Fonts` with the SIL OFL licence.
- **`ServiceColor.swift`** reproduces `packages/ui/src/lib/colors.ts` bit for
  bit, including its 32-bit signed hash overflow, so a service is the same
  colour on the phone as in a browser tab.
- **`Primitives.swift`** carries the badge, health-dot, stat-tile, hairline, and
  detail-row patterns, plus the error-rate and latency tone thresholds from
  `latency-tone.ts` and `service-health.ts`.

Conventions worth keeping: hairline borders (never 2px), depth from tonal steps
rather than shadows, `tabularNumbers()` on every numeral, uppercase only for the
`SectionLabel` idiom, skeletons instead of spinners, and the amber primary at
most once per screen.

To change a colour, change it in `tokens.css` first and mirror it here.

## A note on Package.resolved

`Packages/MapleAPI/Package.resolved` is committed and holds every pin including
Clerk's, because `xcodebuild` resolves the app's dependencies through it. Running
a plain `swift test` in the package alone rewrites it to just the package's own
dependencies. Pass `--force-resolved-versions` and the file stays as committed.
Both versions are valid, but the committed superset is the reproducible one, so
don't commit the shrunken one if a run leaves it dirty.

The durable Clerk pin is `exactVersion` in `project.yml` — the app-level resolved
file lives inside the generated `.xcodeproj`, which is gitignored.

## Testing

```bash
# No simulator needed. The flag keeps Package.resolved as committed.
cd apps/ios/Packages/MapleAPI && swift test --force-resolved-versions
cd apps/ios && xcodegen generate && xcodebuild build -scheme Maple \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro'
```

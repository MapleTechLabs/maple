import { at } from "../../testing/indexed"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Layer, Array as Arr, DateTime } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { OrgId, StatusPageComponentId, StatusPageIncidentId, UptimeMonitorId } from "@maple/primitives"
import { DEFAULT_STATUS_PAGE_THEME, utcDay } from "@maple/domain/status-page"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend/testing/test-pglite"
import {
	DRAFT_PAGE_ID,
	draftComponentId,
	StatusPageSnapshotBuilder,
	toSnapshot,
	toStatusPageDraft,
	type SnapshotInput,
} from "./StatusPageSnapshotBuilder"
import {
	DAY_MS,
	newPageId,
	NOW,
	ORG,
	seedComponent,
	seedDaily,
	seedIncident,
	seedMonitor,
	seedPage,
	tableCounts,
} from "./status-page-test-support"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const COMPONENT = StatusPageComponentId.make("22222222-2222-4222-8222-222222222222")
const MONITOR = UptimeMonitorId.make("33333333-3333-4333-8333-333333333333")
const INCIDENT = StatusPageIncidentId.make("44444444-4444-4444-8444-444444444444")

const API_COMPONENT: SnapshotInput["components"][number] = {
	id: COMPONENT,
	name: "API",
	description: null,
	groupName: null,
	monitorId: MONITOR,
	manualStatus: null,
	showUptime: true,
	monitorStatus: "up",
}

const baseInput = (overrides: Partial<SnapshotInput> = {}): SnapshotInput => ({
	page: {
		id: newPageId(),
		name: "Acme",
		slug: "acme",
		orgKey: "acme1234",
		description: null,
		websiteUrl: null,
		logoUrl: null,
		logoDarkUrl: null,
		faviconUrl: null,
		supportUrl: null,
		privacyUrl: null,
		termsUrl: "https://acme.example/terms",
		theme: DEFAULT_STATUS_PAGE_THEME,
		showPoweredBy: true,
		breakGlassTokenSha256: null,
		visibility: "public",
		passwordHash: null,
		revision: 3,
		customDomain: null,
	},
	components: [API_COMPONENT],
	daily: [],
	incidents: [],
	updates: [],
	incidentComponents: [],
	nowMs: NOW,
	...overrides,
})

const incident = (overrides: Partial<SnapshotInput["incidents"][number]> = {}) => ({
	id: INCIDENT,
	kind: "incident" as const,
	title: "API errors",
	impact: "minor" as const,
	status: "investigating" as const,
	published: true,
	startedAt: NOW - 60_000,
	resolvedAt: null,
	scheduledStart: null,
	scheduledEnd: null,
	...overrides,
})

const componentWith = (overrides: Partial<SnapshotInput["components"][number]>) => [
	{ ...API_COMPONENT, ...overrides },
]

describe("toSnapshot", () => {
	it("maps a down monitor to a major outage", () => {
		const snapshot = toSnapshot(baseInput({ components: componentWith({ monitorStatus: "down" }) }))
		assert.strictEqual(snapshot.components[0]?.status, "major_outage")
	})

	it("applies a manual override when it is worse than the monitor", () => {
		const snapshot = toSnapshot(baseInput({ components: componentWith({ manualStatus: "degraded" }) }))
		assert.strictEqual(snapshot.components[0]?.status, "degraded")
	})

	it("applies an active incident's impact to the components it names", () => {
		const snapshot = toSnapshot(
			baseInput({
				incidents: [incident({ impact: "major" })],
				incidentComponents: [{ incidentId: INCIDENT, componentId: COMPONENT }],
			}),
		)
		assert.strictEqual(snapshot.components[0]?.status, "partial_outage")
		// The base leaves incidents out, so the edge can drop the impact when one resolves there.
		assert.strictEqual(snapshot.components[0]?.baseStatus, "operational")
		assert.deepStrictEqual(snapshot.incidents[0]?.componentIds, [COMPONENT])
	})

	it("leaves drafts and old resolved incidents off the page", () => {
		const snapshot = toSnapshot(
			baseInput({
				incidents: [
					incident({ published: false, impact: "critical" }),
					incident({
						id: StatusPageIncidentId.make("55555555-5555-4555-8555-555555555555"),
						status: "resolved",
						resolvedAt: NOW - 20 * DAY_MS,
					}),
				],
				incidentComponents: [{ incidentId: INCIDENT, componentId: COMPONENT }],
			}),
		)
		assert.deepStrictEqual(snapshot.incidents, [])
		assert.strictEqual(snapshot.components[0]?.status, "operational")
		// Past the listing window, the resolved one still marks its day in the calendar index.
		assert.deepStrictEqual(
			Arr.map(snapshot.incidentHistory, (entry) => entry.resolvedAt),
			[NOW - 20 * DAY_MS],
		)
	})

	it("indexes a year of published incidents and started maintenance, newest first, without updates", () => {
		const id = (n: number) => StatusPageIncidentId.make(`55555555-5555-4555-8555-55555555555${n}`)
		const snapshot = toSnapshot(
			baseInput({
				incidents: [
					incident({ id: id(0), title: "Open now", startedAt: NOW - 3_600_000 }),
					incident({
						id: id(1),
						title: "Spring outage",
						impact: "critical",
						status: "resolved",
						startedAt: NOW - 200 * DAY_MS,
						resolvedAt: NOW - 199 * DAY_MS,
					}),
					incident({
						id: id(2),
						title: "Too old",
						status: "resolved",
						startedAt: NOW - 400 * DAY_MS,
						resolvedAt: NOW - 366 * DAY_MS,
					}),
					incident({
						id: id(3),
						kind: "maintenance",
						title: "Not started",
						status: "scheduled",
						startedAt: NOW + DAY_MS,
						scheduledEnd: NOW + 2 * DAY_MS,
					}),
					incident({ id: id(4), title: "Draft", published: false }),
				],
				updates: [
					{
						id: "u-old",
						incidentId: id(1),
						status: "resolved",
						body: "Fixed",
						source: "dashboard",
						overlayEntryId: null,
						createdAt: NOW - 199 * DAY_MS,
					},
				],
				// An incident too old to list still names its components, for the bars it marks.
				incidentComponents: [{ incidentId: id(1), componentId: COMPONENT }],
			}),
		)
		assert.deepStrictEqual(snapshot.incidentHistory, [
			{
				id: id(0),
				title: "Open now",
				kind: "incident",
				impact: "minor",
				startedAt: NOW - 3_600_000,
				resolvedAt: null,
				componentIds: [],
			},
			{
				id: id(1),
				title: "Spring outage",
				kind: "incident",
				impact: "critical",
				startedAt: NOW - 200 * DAY_MS,
				resolvedAt: NOW - 199 * DAY_MS,
				componentIds: [COMPONENT],
			},
		])
		assert.deepStrictEqual(
			Arr.map(snapshot.incidents, (listed) => listed.title),
			["Not started", "Open now"],
		)
	})

	it("lists upcoming maintenance without affecting status", () => {
		const snapshot = toSnapshot(
			baseInput({
				incidents: [
					incident({ kind: "maintenance", status: "scheduled", scheduledEnd: NOW + DAY_MS }),
				],
				incidentComponents: [{ incidentId: INCIDENT, componentId: COMPONENT }],
			}),
		)
		assert.strictEqual(snapshot.incidents.length, 1)
		assert.strictEqual(snapshot.components[0]?.status, "operational")
	})

	it("marks the components of in-progress maintenance as under maintenance", () => {
		const snapshot = toSnapshot(
			baseInput({
				incidents: [
					incident({ kind: "maintenance", status: "in_progress", scheduledEnd: NOW + DAY_MS }),
				],
				incidentComponents: [{ incidentId: INCIDENT, componentId: COMPONENT }],
			}),
		)
		assert.strictEqual(snapshot.incidents.length, 1)
		assert.strictEqual(snapshot.components[0]?.status, "maintenance")
		assert.strictEqual(snapshot.components[0]?.baseStatus, "operational")
	})

	it("fills 365 days of bars", () => {
		const today = utcDay(NOW)
		const snapshot = toSnapshot(
			baseInput({
				daily: [
					{
						monitorId: MONITOR,
						day: today,
						checks: 10,
						failures: 1,
						downChecks: 0,
					},
					{
						monitorId: MONITOR,
						day: utcDay(NOW - DAY_MS),
						checks: 20,
						failures: 0,
						downChecks: 0,
					},
				],
			}),
		)
		const days = snapshot.components[0]?.days ?? []
		assert.strictEqual(days.length, 365)
		assert.deepStrictEqual(days.at(-1), { day: today, checks: 10, failures: 1, downChecks: 0 })
		assert.deepStrictEqual(days[0], {
			day: utcDay(NOW - 364 * DAY_MS),
			checks: 0,
			failures: 0,
			downChecks: 0,
		})
	})

	it("gives components without a monitor or with hidden uptime no bars, but still marks monitored ones", () => {
		const hidden = toSnapshot(baseInput({ components: componentWith({ showUptime: false }) }))
		const unmonitored = toSnapshot(baseInput({ components: componentWith({ monitorId: null }) }))
		assert.deepStrictEqual(hidden.components[0]?.days, [])
		assert.deepStrictEqual(unmonitored.components[0]?.days, [])
		assert.isTrue(hidden.components[0]?.monitored)
		assert.isFalse(unmonitored.components[0]?.monitored)
	})

	it("links break-glass updates to their entries and names the entry that opened an incident", () => {
		const update = (
			id: string,
			at: number,
			source: "break_glass" | "dashboard",
			entry: string | null,
		) => ({
			id,
			incidentId: INCIDENT,
			status: "investigating" as const,
			body: id,
			source,
			overlayEntryId: entry,
			createdAt: at,
		})
		const opened = toSnapshot(
			baseInput({
				incidents: [incident()],
				updates: [
					update("later", NOW - 1_000, "dashboard", null),
					update("first", NOW - 60_000, "break_glass", "entry-1"),
				],
			}),
		)
		assert.strictEqual(opened.incidents[0]?.openedByOverlayEntryId, "entry-1")
		// An imported entry keeps its overlay id, so the feed does not show it twice after import.
		assert.deepStrictEqual(
			Arr.map(at(opened.incidents, 0).updates, (u) => [u.id, u.overlayEntryId]),
			[
				["later", null],
				["entry-1", "entry-1"],
			],
		)
		const followedUp = toSnapshot(
			baseInput({
				incidents: [incident()],
				updates: [
					update("first", NOW - 60_000, "dashboard", null),
					update("later", NOW - 1_000, "break_glass", "entry-2"),
				],
			}),
		)
		assert.isNull(followedUp.incidents[0]?.openedByOverlayEntryId)
	})
})

describe("StatusPageSnapshotBuilder.build", () => {
	it.effect("reads a page from Postgres into its snapshot", () => {
		const testDb = createTestDb(trackedDbs)
		const pageId = newPageId()
		const monitorId = crypto.randomUUID()
		const downComponent = crypto.randomUUID()
		const manualComponent = crypto.randomUUID()
		return Effect.gen(function* () {
			yield* seedPage(testDb, { id: pageId, slug: "acme-build", revision: 4 })
			yield* seedMonitor(testDb, { id: monitorId, status: "down" })
			yield* seedDaily(testDb, {
				monitorId,
				day: utcDay(NOW),
				checks: 5,
				failures: 2,
				downChecks: 1,
				lastCheckAt: NOW - 30_000,
			})
			yield* seedDaily(testDb, {
				monitorId,
				day: utcDay(NOW - 300 * DAY_MS),
				checks: 7,
				failures: 0,
				downChecks: 0,
				lastCheckAt: NOW - 300 * DAY_MS,
			})
			yield* seedComponent(testDb, {
				id: manualComponent,
				pageId,
				name: "Docs",
				position: 1,
				manualStatus: "degraded",
			})
			yield* seedComponent(testDb, { id: downComponent, pageId, name: "API", position: 0, monitorId })
			yield* seedIncident(testDb, {
				id: SecureRandom.uuidV4Unsafe(),
				pageId,
				title: "Draft",
				status: "investigating",
				published: false,
				startedAt: NOW - 1000,
				componentIds: [manualComponent],
			})
			yield* seedIncident(testDb, {
				id: SecureRandom.uuidV4Unsafe(),
				pageId,
				title: "Docs slow",
				impact: "critical",
				status: "identified",
				startedAt: NOW - 2000,
				componentIds: [manualComponent],
			})
			yield* seedIncident(testDb, {
				id: SecureRandom.uuidV4Unsafe(),
				pageId,
				title: "Old outage",
				impact: "major",
				status: "resolved",
				startedAt: NOW - 120 * DAY_MS,
				resolvedAt: NOW - 120 * DAY_MS + 3_600_000,
				componentIds: [downComponent],
			})
			yield* seedIncident(testDb, {
				id: SecureRandom.uuidV4Unsafe(),
				pageId,
				title: "Upgrade",
				kind: "maintenance",
				impact: "none",
				status: "scheduled",
				startedAt: NOW + DAY_MS,
				scheduledStart: NOW + DAY_MS,
				scheduledEnd: NOW + 2 * DAY_MS,
				componentIds: [downComponent],
			})
			const otherPage = newPageId()
			yield* seedPage(testDb, { id: otherPage, slug: "other-build" })
			yield* seedIncident(testDb, {
				id: SecureRandom.uuidV4Unsafe(),
				pageId: otherPage,
				title: "Other page",
				status: "resolved",
				startedAt: NOW - 10 * DAY_MS,
				resolvedAt: NOW - 10 * DAY_MS,
			})

			const builder = yield* StatusPageSnapshotBuilder
			const snapshot = yield* builder.build(pageId, NOW)
			assert.strictEqual(snapshot.revision, 4)
			assert.deepStrictEqual(snapshot.page.theme, DEFAULT_STATUS_PAGE_THEME)
			assert.deepStrictEqual(
				Arr.map(snapshot.components, (c) => [c.name, c.status, c.days.length]),
				[
					["API", "major_outage", 365],
					["Docs", "major_outage", 0],
				],
			)
			// Upcoming maintenance is listed but not indexed; both still name their components.
			assert.deepStrictEqual(
				Arr.map(snapshot.incidents, (i) => [i.title, i.updates.length, i.componentIds]),
				[
					["Upgrade", 1, [downComponent]],
					["Docs slow", 1, [manualComponent]],
				],
			)
			assert.deepStrictEqual(
				Arr.map(snapshot.incidentHistory, (entry) => [entry.title, entry.impact, entry.componentIds]),
				[
					["Docs slow", "critical", [manualComponent]],
					["Old outage", "major", [downComponent]],
				],
			)
			assert.strictEqual(snapshot.components[0]?.days[64]?.checks, 7)
			assert.deepStrictEqual(
				Arr.map(snapshot.components, (c) => c.monitored),
				[true, false],
			)

			const missing = yield* Effect.exit(builder.build(newPageId(), NOW))
			assert.isTrue(Exit.isFailure(missing))
		}).pipe(Effect.provide(StatusPageSnapshotBuilder.layer.pipe(Layer.provide(testDb.layer))))
	})

	it.effect("indexes incidents back to the first bar day, not the day before it", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const builder = yield* StatusPageSnapshotBuilder
			const pageId = newPageId()
			yield* seedPage(testDb, { id: pageId, slug: "cutoff-page" })
			const firstDayStart = NOW - (NOW % DAY_MS) - 364 * DAY_MS
			const seedResolved = (title: string, resolvedAt: number) =>
				seedIncident(testDb, {
					id: crypto.randomUUID(),
					pageId,
					title,
					status: "resolved",
					startedAt: resolvedAt - 60_000,
					resolvedAt,
				})
			yield* seedResolved("On the first day", firstDayStart + 60_000)
			yield* seedResolved("The day before", firstDayStart - 60_000)
			const snapshot = yield* builder.build(pageId, NOW)
			assert.deepStrictEqual(
				Arr.map(snapshot.incidentHistory, (entry) => entry.title),
				["On the first day"],
			)
		}).pipe(Effect.provide(StatusPageSnapshotBuilder.layer.pipe(Layer.provide(testDb.layer))))
	})

	it.effect("keeps an old open incident even when more resolved incidents than the cap are newer", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const builder = yield* StatusPageSnapshotBuilder
			const pageId = newPageId()
			yield* seedPage(testDb, { id: pageId, slug: "busy-page" })
			yield* seedIncident(testDb, {
				id: SecureRandom.uuidV4Unsafe(),
				pageId,
				title: "Long-running",
				status: "identified",
				startedAt: NOW - 200 * DAY_MS,
			})
			yield* Effect.forEach(
				Array.from({ length: 501 }, (_, index) => index),
				(index) =>
					seedIncident(testDb, {
						id: crypto.randomUUID(),
						pageId,
						title: `Blip ${index}`,
						status: "resolved",
						startedAt: NOW - (index + 1) * 60_000,
						resolvedAt: NOW - (index + 1) * 60_000 + 1_000,
					}),
				{ discard: true },
			)
			const snapshot = yield* builder.build(pageId, NOW)
			assert.isTrue(Arr.some(snapshot.incidents, (incident) => incident.title === "Long-running"))
			// Resolve it now: as the most recently resolved, it stays indexed despite its old start.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`UPDATE status_page_incidents SET status = 'resolved', resolved_at = $1 WHERE title = 'Long-running'`,
					[DateTime.formatIso(DateTime.makeUnsafe(NOW))],
				),
			)
			const after = yield* builder.build(pageId, NOW + 1_000)
			assert.isTrue(Arr.some(after.incidentHistory, (entry) => entry.title === "Long-running"))
		}).pipe(Effect.provide(StatusPageSnapshotBuilder.layer.pipe(Layer.provide(testDb.layer))))
	})

	it.effect("reads the probe pulse across orgs, or for one org only when asked", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const builder = yield* StatusPageSnapshotBuilder
			const ours = SecureRandom.uuidV4Unsafe()
			const theirs = SecureRandom.uuidV4Unsafe()
			yield* seedMonitor(testDb, { id: ours, status: "up" })
			yield* seedMonitor(testDb, { id: theirs, status: "up", orgId: "org_other" })
			const daily = (monitorId: string, lastCheckAt: number, orgId: string = ORG) =>
				seedDaily(testDb, {
					monitorId,
					day: utcDay(NOW),
					checks: 1,
					failures: 0,
					downChecks: 0,
					lastCheckAt,
					orgId,
				})
			yield* daily(ours, NOW - 600_000)
			yield* daily(theirs, NOW - 1_000, "org_other")

			assert.strictEqual(yield* builder.probesSeenAt(NOW), NOW - 1_000)
			assert.strictEqual(yield* builder.probesSeenAt(NOW, ORG), NOW - 600_000)
			// Another org's fresh probe never vouches for a silent org.
			assert.strictEqual(yield* builder.probesSeenAt(NOW, OrgId.make("org_silent")), null)
		}).pipe(Effect.provide(StatusPageSnapshotBuilder.layer.pipe(Layer.provide(testDb.layer))))
	})
})

describe("toStatusPageDraft", () => {
	it("falls back for a blank name, an invalid slug, an unreadable theme and non-https links", () => {
		const draft = toStatusPageDraft({
			name: "  ",
			slug: "Not A Slug",
			website_url: "javascript:alert(1)",
			privacy_url: "https://acme.example/privacy",
			favicon_url: "http://acme.example/favicon.png",
			support_url: "https://acme.example/help",
			theme: { appearance: "light", text: "#777777", background: "#ffffff" },
			components: [{ name: " API ", group: " " }],
		})
		assert.strictEqual(draft.page.name, "Status page")
		assert.strictEqual(draft.page.slug, "preview")
		assert.deepStrictEqual(draft.page.theme, DEFAULT_STATUS_PAGE_THEME)
		assert.isNull(draft.page.websiteUrl)
		assert.strictEqual(draft.page.privacyUrl, "https://acme.example/privacy")
		assert.isNull(draft.page.faviconUrl)
		assert.strictEqual(draft.page.supportUrl, "https://acme.example/help")
		assert.deepStrictEqual(draft.components, [
			{
				name: "API",
				description: null,
				groupName: null,
				monitorId: null,
				manualStatus: null,
				showUptime: true,
			},
		])
	})

	it("keeps a valid slug and a readable theme", () => {
		const draft = toStatusPageDraft({
			name: "Acme",
			slug: "acme-status",
			theme: { preset: "midnight", accent: "#A5B4FC" },
			components: [],
		})
		assert.strictEqual(draft.page.slug, "acme-status")
		assert.deepStrictEqual(draft.page.theme, {
			...DEFAULT_STATUS_PAGE_THEME,
			preset: "midnight",
			accent: "#a5b4fc",
		})
	})
})

describe("StatusPageSnapshotBuilder.buildDraft", () => {
	const draftOf = (components: ReadonlyArray<{ name: string; monitor_id?: UptimeMonitorId }>) =>
		toStatusPageDraft({ name: "Acme", slug: "acme-preview", components })

	it.effect("builds bars and statuses from the org's real monitor data, in request order", () => {
		const testDb = createTestDb(trackedDbs)
		const monitorId = UptimeMonitorId.make(crypto.randomUUID())
		return Effect.gen(function* () {
			yield* seedMonitor(testDb, { id: monitorId, status: "down" })
			yield* seedDaily(testDb, {
				monitorId,
				day: utcDay(NOW),
				checks: 10,
				failures: 4,
				downChecks: 4,
				lastCheckAt: NOW - 30_000,
			})
			yield* seedDaily(testDb, {
				monitorId,
				day: utcDay(NOW - DAY_MS),
				checks: 8,
				failures: 0,
				downChecks: 0,
				lastCheckAt: NOW - DAY_MS,
			})
			const builder = yield* StatusPageSnapshotBuilder
			const snapshot = yield* builder.buildDraft(
				ORG,
				draftOf([{ name: "Docs" }, { name: "API", monitor_id: monitorId }]),
				NOW,
			)
			assert.strictEqual(snapshot.pageId, DRAFT_PAGE_ID)
			assert.strictEqual(snapshot.revision, 0)
			assert.isNull(snapshot.breakGlassTokenSha256)
			assert.deepStrictEqual(snapshot.incidents, [])
			assert.deepStrictEqual(
				Arr.map(snapshot.components, (c) => [c.id, c.name, c.status, c.monitored]),
				[
					[draftComponentId(0), "Docs", "operational", false],
					[draftComponentId(1), "API", "major_outage", true],
				],
			)
			const days = snapshot.components[1]?.days ?? []
			assert.lengthOf(days, 365)
			assert.deepStrictEqual(days.at(-1), {
				day: utcDay(NOW),
				checks: 10,
				failures: 4,
				downChecks: 4,
			})
			assert.deepStrictEqual(days.at(-2), {
				day: utcDay(NOW - DAY_MS),
				checks: 8,
				failures: 0,
				downChecks: 0,
			})
		}).pipe(Effect.provide(StatusPageSnapshotBuilder.layer.pipe(Layer.provide(testDb.layer))))
	})

	it.effect("refuses another org's monitor", () => {
		const testDb = createTestDb(trackedDbs)
		const foreign = UptimeMonitorId.make(crypto.randomUUID())
		return Effect.gen(function* () {
			yield* seedMonitor(testDb, { id: foreign, status: "down", orgId: "org_somebody_else" })
			const builder = yield* StatusPageSnapshotBuilder
			const error = yield* Effect.flip(
				builder.buildDraft(ORG, draftOf([{ name: "API", monitor_id: foreign }]), NOW),
			)
			assert.strictEqual(error._tag, "@maple/http/errors/StatusPageValidationError")
			assert.include(error.message, "upm_")
		}).pipe(Effect.provide(StatusPageSnapshotBuilder.layer.pipe(Layer.provide(testDb.layer))))
	})

	it.effect("writes nothing", () => {
		const testDb = createTestDb(trackedDbs)
		const pageId = newPageId()
		const monitorId = UptimeMonitorId.make(crypto.randomUUID())
		return Effect.gen(function* () {
			yield* seedPage(testDb, { id: pageId, slug: "acme-existing", revision: 2 })
			yield* seedMonitor(testDb, { id: monitorId, status: "up" })
			yield* seedComponent(testDb, {
				id: SecureRandom.uuidV4Unsafe(),
				pageId,
				name: "API",
				position: 0,
				monitorId,
			})
			const before = yield* tableCounts(testDb)
			const builder = yield* StatusPageSnapshotBuilder
			yield* builder.buildDraft(ORG, draftOf([{ name: "API", monitor_id: monitorId }]), NOW)
			assert.deepStrictEqual(yield* tableCounts(testDb), before)
			assert.strictEqual((yield* builder.build(pageId, NOW)).revision, 2)
		}).pipe(Effect.provide(StatusPageSnapshotBuilder.layer.pipe(Layer.provide(testDb.layer))))
	})
})

import { at } from "@maple/backend-testing/indexed"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Layer, Array as Arr } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { OrgId, StatusPageComponentId, StatusPageIncidentId, UptimeMonitorId } from "@maple/primitives"
import { DEFAULT_STATUS_PAGE_THEME, utcDay } from "@maple/domain/status-page"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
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
} from "./status-page-test-support"

const freshDb = useFreshTestDb()

const COMPONENT = StatusPageComponentId.make("22222222-2222-4222-8222-222222222222")
const MONITOR = UptimeMonitorId.make("33333333-3333-4333-8333-333333333333")
const INCIDENT = StatusPageIncidentId.make("44444444-4444-4444-8444-444444444444")

const API_COMPONENT: SnapshotInput["components"][number] = {
	id: COMPONENT,
	name: "API",
	description: null,
	groupName: null,
	monitorId: MONITOR,
	monitorSinceDay: null,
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
	componentDaily: [],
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

it("toSnapshot", () => {
	// maps a down monitor to a major outage
	const snapshot = toSnapshot(baseInput({ components: componentWith({ monitorStatus: "down" }) }))
	assert.strictEqual(snapshot.components[0]?.status, "major_outage")

	// links break-glass updates to their entries and names the entry that opened an incident
	const update = (id: string, at: number, source: "break_glass" | "dashboard", entry: string | null) => ({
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

describe("StatusPageSnapshotBuilder.build", () => {
	it.effect("reads a page from Postgres into its snapshot", () => {
		const testDb = freshDb()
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

	it.effect("reads the probe pulse across orgs, or for one org only when asked", () => {
		const testDb = freshDb()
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
				savedId: null,
				name: "API",
				description: null,
				groupName: null,
				monitorId: null,
				manualStatus: null,
				showUptime: true,
			},
		])
	})
})

describe("StatusPageSnapshotBuilder.buildDraft", () => {
	const draftOf = (components: ReadonlyArray<{ name: string; monitor_id?: UptimeMonitorId }>) =>
		toStatusPageDraft({ name: "Acme", slug: "acme-preview", components })

	it.effect("builds bars and statuses from the org's real monitor data, in request order", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const monitorId = UptimeMonitorId.make(SecureRandom.uuidV4Unsafe())
				yield* Effect.gen(function* () {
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
			}
			{
				// refuses another org's monitor
				const testDb = freshDb()
				const foreign = UptimeMonitorId.make(SecureRandom.uuidV4Unsafe())
				yield* Effect.gen(function* () {
					yield* seedMonitor(testDb, { id: foreign, status: "down", orgId: "org_somebody_else" })
					const builder = yield* StatusPageSnapshotBuilder
					const error = yield* Effect.flip(
						builder.buildDraft(ORG, draftOf([{ name: "API", monitor_id: foreign }]), NOW),
					)
					assert.strictEqual(error._tag, "@maple/http/errors/StatusPageValidationError")
					assert.include(error.message, "upm_")
				}).pipe(Effect.provide(StatusPageSnapshotBuilder.layer.pipe(Layer.provide(testDb.layer))))
			}
		}),
	)
})

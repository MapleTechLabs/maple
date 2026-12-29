import { Effect, Option, Result, Schema, Array as Arr, String as Str } from "effect"
import { assert, describe, expect, it } from "vitest"
import { StatusPageComponentId, StatusPageId } from "@maple/primitives"
import {
	applyOverlay,
	incidentTransitionIssue,
	statusFitsKind,
	isStatusPageImageDataUrl,
	STATUS_PAGE_MAX_IMAGE_BYTES,
	contrastRatio,
	customDomainIssue,
	normalizeCustomDomain,
	StatusPageCustomDomainHostname,
	DEFAULT_STATUS_PAGE_THEME,
	decodeStatusPageSnapshotJson,
	DEFAULT_STATUS_PAGE_AUTO_INCIDENT_TEMPLATE,
	renderAutoIncident,
	resolveStatusPageTheme,
	STATUS_PAGE_TITLE_MAX_LENGTH,
	type StatusPageTheme,
	themeContrastIssue,
	isListedIncident,
	classifyDay,
	deriveComponentStatus,
	fillDays,
	lastDays,
	overallStatus,
	overlayIncidentId,
	pageFreshness,
	statusPageAddress,
	statusPageOrgKey,
	STATUS_PAGE_STALE_AFTER_MS,
	StatusPageThemePreset,
	type StatusPageOverlayEntry,
	type StatusPageSnapshot,
	uptimePercent,
} from "./status-page"

const API = StatusPageComponentId.make("22222222-2222-4222-8222-222222222222")
const NOW = Date.UTC(2026, 9, 28, 12)

const snapshot = (overrides: Partial<StatusPageSnapshot> = {}): StatusPageSnapshot => ({
	schemaVersion: 1,
	pageId: StatusPageId.make("11111111-1111-4111-8111-111111111111"),
	revision: 3,
	generatedAt: NOW,
	page: {
		name: "Acme",
		slug: "acme",
		orgKey: "",
		description: null,
		websiteUrl: null,
		logoUrl: null,
		logoDarkUrl: null,
		faviconUrl: null,
		supportUrl: null,
		theme: DEFAULT_STATUS_PAGE_THEME,
		showPoweredBy: true,
		privacyUrl: null,
		termsUrl: null,
		customDomain: null,
		visibility: "public",
	},
	breakGlassTokenSha256: null,
	passwordHash: null,
	components: [
		{
			id: API,
			name: "API",
			description: null,
			group: null,
			status: "operational",
			baseStatus: "operational",
			showUptime: true,
			monitored: true,
			days: [{ day: "2026-10-28", checks: 10, failures: 0, downChecks: 0 }],
		},
	],
	incidents: [],
	incidentHistory: [],
	...overrides,
})

it("statusPageOrgKey", async () => {
	// `printf %s <id> | shasum -a 256`, first 12 hex digits: hosted addresses must never move.
	// derives stable keys from organization IDs
	for (const [orgId, key] of [
		["org_2abcDEF123", "18cf636952b0"],
		["org_é", "448e40b16da8"],
		["", "e3b0c44298fc"],
	] as const) {
		expect(await Effect.runPromise(statusPageOrgKey(orgId)), String(orgId)).toBe(key)
	}

	// prefixes the slug with the org key
	expect(await Effect.runPromise(statusPageAddress("org_2abcDEF123", "status"))).toBe("18cf636952b0/status")
})

describe("isStatusPageImageDataUrl", () => {
	/** Base64 that decodes to exactly `bytes` bytes. */
	const payloadOf = (bytes: number): string => {
		const rest = bytes % 3
		const whole = Str.repeat(Math.floor(bytes / 3))("AAAA")
		return rest === 0 ? whole : rest === 1 ? `${whole}AA==` : `${whole}AAA=`
	}

	it("takes an image up to the cap and refuses one byte over, whatever its type", () => {
		for (const type of ["image/png", "image/svg+xml", "image/vnd.microsoft.icon"]) {
			expect(
				isStatusPageImageDataUrl(`data:${type};base64,${payloadOf(STATUS_PAGE_MAX_IMAGE_BYTES)}`),
			).toBe(true)
			expect(
				isStatusPageImageDataUrl(`data:${type};base64,${payloadOf(STATUS_PAGE_MAX_IMAGE_BYTES + 1)}`),
			).toBe(false)
		}
	})
})

describe("deriveComponentStatus", () => {
	it("is a major outage while the monitor is down, whatever the override says", () => {
		expect(
			deriveComponentStatus({ monitorStatus: "down", manualStatus: "degraded", incidentStatuses: [] }),
		).toBe("major_outage")
	})
})

describe("bars", () => {
	const bar = (checks: number, failures: number, downChecks: number) => ({
		day: "2026-10-28",
		checks,
		failures,
		downChecks,
	})

	it("classifies days based on the incident history", () => {
		for (const [label, day, incident, expected] of [
			["no checks", bar(0, 0, 0), "operational", "none"],
			["clean checks", bar(1440, 0, 0), "operational", "ok"],
			["a few scattered failed checks", bar(1431, 4, 0), "operational", "ok"],
			["failed checks short of 5%", bar(1000, 49, 0), "operational", "ok"],
			["5% of checks failed without going down", bar(1000, 50, 0), "operational", "degraded"],
			["a minute of downtime", bar(1424, 9, 1), "operational", "degraded"],
			["downtime short of 1% of the day", bar(1000, 9, 9), "operational", "degraded"],
			["downtime of 1% of the day", bar(1000, 10, 10), "operational", "down"],
			["a minor incident on a clean day", bar(1440, 0, 0), "degraded", "degraded"],
			["a minor incident with an outage's downtime", bar(1000, 50, 50), "degraded", "down"],
			["a major incident on a clean day", bar(1440, 0, 0), "partial_outage", "down"],
			["a critical incident on a day without checks", bar(0, 0, 0), "major_outage", "down"],
			["maintenance on a clean day", bar(1440, 0, 0), "maintenance", "maintenance"],
			["downtime during maintenance", bar(1000, 300, 300), "maintenance", "maintenance"],
			["maintenance on a day without checks", bar(0, 0, 0), "maintenance", "maintenance"],
		] as const) {
			expect.soft(classifyDay(day, incident), label).toBe(expected)
		}

		// reports uptime as the share of checks that neither failed nor ran while down
		expect
			.soft(
				uptimePercent([
					{ day: "2026-10-27", checks: 100, failures: 0, downChecks: 0 },
					{ day: "2026-10-28", checks: 100, failures: 2, downChecks: 1 },
				]),
			)
			.toBe(99)
		// A passing check taken while the monitor recovers still counts against the day.
		expect.soft(uptimePercent([{ day: "2026-10-28", checks: 100, failures: 1, downChecks: 4 }])).toBe(96)
		expect.soft(uptimePercent([])).toBeNull()

		// fills a window of days ending today, oldest first, with empty days where nothing ran
		const days = lastDays(NOW, 3)
		expect.soft(days).toEqual(["2026-10-26", "2026-10-27", "2026-10-28"])
		expect.soft(fillDays(days, [{ day: "2026-10-27", checks: 4, failures: 0, downChecks: 0 }])).toEqual([
			{ day: "2026-10-26", checks: 0, failures: 0, downChecks: 0 },
			{ day: "2026-10-27", checks: 4, failures: 0, downChecks: 0 },
			{ day: "2026-10-28", checks: 0, failures: 0, downChecks: 0 },
		])
	})
})

it("decodeStatusPageSnapshotJson", () => {
	{
		// reads a snapshot published before themes existed with the default theme
		// JSON drops the undefined theme, as an old snapshot never had one.
		const legacy = JSON.stringify({
			...snapshot(),
			page: { ...snapshot().page, theme: undefined, brandColor: "#123456" },
		})
		const decoded = decodeStatusPageSnapshotJson(legacy)
		expect.soft(Option.isSome(decoded)).toBe(true)
		expect.soft(Option.getOrThrow(decoded).page.theme).toEqual(DEFAULT_STATUS_PAGE_THEME)
	}
	{
		// reads a snapshot published before footer links and the incident index with neither
		const legacy = JSON.stringify({
			...snapshot(),
			incidentHistory: undefined,
			page: { ...snapshot().page, privacyUrl: undefined, termsUrl: undefined },
		})
		const decoded = Option.getOrThrow(decodeStatusPageSnapshotJson(legacy))
		expect.soft(decoded.incidentHistory).toEqual([])
		expect.soft([decoded.page.privacyUrl, decoded.page.termsUrl]).toEqual([null, null])
	}
})

describe("pageFreshness", () => {
	const beat = (at: number, probesSeenAt: number | null = at) => ({ at, probesSeenAt })

	it("says delayed when the publisher stops, and ignores probes on a page with no monitors", () => {
		const later = NOW + STATUS_PAGE_STALE_AFTER_MS + 1
		expect(pageFreshness({ snapshot: snapshot(), heartbeat: null, nowMs: later })._tag).toBe("delayed")
		// A just-published page cannot vouch for its monitors without a probe time.
		expect(pageFreshness({ snapshot: snapshot(), heartbeat: null, nowMs: NOW })._tag).toBe("delayed")
		expect(pageFreshness({ snapshot: snapshot(), heartbeat: beat(NOW, null), nowMs: NOW })._tag).toBe(
			"delayed",
		)
		// A monitored component that hides its bars still counts as monitored.
		const hidden = snapshot({
			components: Arr.map(snapshot().components, (component) => ({
				...component,
				showUptime: false,
				days: [],
			})),
		})
		expect(pageFreshness({ snapshot: hidden, heartbeat: beat(NOW, 0), nowMs: NOW })._tag).toBe("delayed")
		const manualOnly = snapshot({
			components: Arr.map(snapshot().components, (component) => ({
				...component,
				monitored: false,
				days: [],
			})),
		})
		expect(
			pageFreshness({ snapshot: manualOnly, heartbeat: beat(NOW, 0), nowMs: NOW + 60_000 })._tag,
		).toBe("live")
	})
})

describe("applyOverlay", () => {
	it("opens an incident from a break-glass entry, follows later entries for it, and marks components", () => {
		const opened = {
			id: "e1",
			at: NOW + 1_000,
			incidentId: null,
			title: "API errors",
			status: "investigating" as const,
			impact: "major" as const,
			body: "We are looking into elevated errors.",
			componentIds: [API],
		}
		const followUp = {
			...opened,
			id: "e2",
			at: NOW + 2_000,
			incidentId: overlayIncidentId("e1"),
			title: null,
			status: "identified" as const,
			body: "A bad deploy; rolling back.",
			componentIds: [],
		}
		// Stored out of order on purpose: entries apply by time.
		const merged = applyOverlay(snapshot(), { entries: [followUp, opened] })
		expect(merged.incidents).toHaveLength(1)
		const incident = merged.incidents[0]
		assert.isDefined(incident)
		expect(incident.title).toBe("API errors")
		expect(incident?.status).toBe("identified")
		expect(Arr.map(incident?.updates, (update) => update.body)).toEqual([
			"A bad deploy; rolling back.",
			"We are looking into elevated errors.",
		])
		expect(merged.components[0]?.status).toBe("partial_outage")
		expect(overallStatus(merged)).toBe("partial_outage")
	})

	const criticalIncident = {
		id: "inc-1",
		kind: "incident" as const,
		title: "Checkout down",
		impact: "critical" as const,
		status: "identified" as const,
		startedAt: NOW,
		resolvedAt: null,
		scheduledStart: null,
		scheduledEnd: null,
		componentIds: [API],
		openedByOverlayEntryId: null,
		updates: [],
	}
	const note = (overrides: Partial<StatusPageOverlayEntry> = {}): StatusPageOverlayEntry => ({
		id: "e9",
		at: NOW + 1_000,
		incidentId: "inc-1",
		title: null,
		status: null,
		impact: null,
		body: "Still working on it.",
		componentIds: [],
		...overrides,
	})

	it("skips entries the snapshot already imported, and routes follow-ups to the incident they opened", () => {
		const imported = {
			...criticalIncident,
			id: "db-uuid",
			openedByOverlayEntryId: "e1",
			updates: [
				{
					id: "u1",
					status: "identified" as const,
					body: "Imported.",
					at: NOW,
					source: "break_glass" as const,
					overlayEntryId: "e1",
				},
			],
		}
		const merged = applyOverlay(snapshot({ incidents: [imported] }), {
			entries: [
				note({ id: "e1", incidentId: null, title: "Checkout down", body: "Imported." }),
				note({ id: "e2", incidentId: overlayIncidentId("e1"), status: "resolved" }),
			],
		})
		expect(merged.incidents).toHaveLength(1)
		expect(Arr.map(Arr.getUnsafe(merged.incidents, 0)?.updates, (update) => update.body)).toEqual([
			"Still working on it.",
			"Imported.",
		])
		expect(merged.incidents[0]?.status).toBe("resolved")
	})
})

describe("contrastRatio", () => {
	it("matches known WCAG pairs", () => {
		expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5)
		expect(contrastRatio("#777777", "#ffffff")).toBeCloseTo(4.48, 2)
		expect(contrastRatio("#767676", "#ffffff")).toBeCloseTo(4.54, 2)
		expect(contrastRatio("#ffffff", "#777777")).toBe(contrastRatio("#777777", "#ffffff"))
	})
})

describe("resolveStatusPageTheme", () => {
	const theme = { ...DEFAULT_STATUS_PAGE_THEME }

	it("tints the status banner visibly in every preset and mode while text on it stays AA", () => {
		{
			const themes: ReadonlyArray<StatusPageTheme> = [
				...Arr.map(StatusPageThemePreset.literals, (preset) => ({ ...theme, preset })),
				// A custom pale card with mid-grey text: the tint backs off to stay readable.
				{ ...theme, appearance: "light", card: "#ffffff", text: "#595959" },
			]
			const tints = Arr.flatMap(themes, (t) => {
				const resolved = resolveStatusPageTheme(t)
				return Arr.flatMap([resolved.light, resolved.dark], (tokens) =>
					Arr.map(
						[
							tokens.okTint,
							tokens.degradedTint,
							tokens.partialTint,
							tokens.majorTint,
							tokens.maintTint,
						],
						(tint) => ({ tint, fg: tokens.fg, card: tokens.card }),
					),
				)
			})
			expect.soft(tints).toHaveLength((StatusPageThemePreset.literals.length + 1) * 10)
			for (const { tint, fg, card } of tints) {
				expect.soft(contrastRatio(fg, tint)).toBeGreaterThanOrEqual(4.5)
				expect.soft(tint).not.toBe(card)
			}
		}
		{
			// auto applies the accent but ignores the colour overrides
			const resolved = resolveStatusPageTheme({
				...theme,
				accent: "#1D4ED8",
				background: "#123456",
				text: "#fedcba",
			})
			expect.soft(resolved.appearance).toBe("auto")
			// A deep blue reads on white, not on near-black, so only the light mode takes it.
			expect.soft(resolved.light.link).toBe("#1d4ed8")
			expect.soft(resolved.dark.link).toBe(resolved.dark.fg)
			expect.soft(resolved.light.bg).toBe(resolveStatusPageTheme(theme).light.bg)
			expect.soft(resolved.dark.fg).toBe(resolveStatusPageTheme(theme).dark.fg)
		}
		{
			// a forced appearance replaces that mode's colours only
			const resolved = resolveStatusPageTheme({
				...theme,
				appearance: "dark",
				background: "#101820",
				text: "#f0f0f0",
				card: "#18222c",
				border: "#2a3440",
			})
			expect.soft(resolved.dark).toMatchObject({
				bg: "#101820",
				fg: "#f0f0f0",
				card: "#18222c",
				line: "#2a3440",
			})
			expect.soft(resolved.light.bg).toBe(resolveStatusPageTheme(theme).light.bg)
		}
	})
})

describe("theme readability", () => {
	const theme = (overrides: Partial<StatusPageTheme>): StatusPageTheme => ({
		...DEFAULT_STATUS_PAGE_THEME,
		...overrides,
	})

	it("keeps muted text readable when a custom text colour only just passes", () => {
		const resolved = resolveStatusPageTheme(
			theme({ appearance: "light", text: "#767676", background: "#ffffff", card: "#ffffff" }),
		)
		expect(contrastRatio(resolved.light.muted, resolved.light.bg)).toBeGreaterThanOrEqual(4.5)
		expect(contrastRatio(resolved.light.muted, resolved.light.card)).toBeGreaterThanOrEqual(4.5)
	})
})

it("themeContrastIssue", () => {
	{
		// flags #777777 text on a white background at 4.48:1
		const issue = themeContrastIssue({
			...DEFAULT_STATUS_PAGE_THEME,
			appearance: "light",
			background: "#ffffff",
			text: "#777777",
		})
		expect.soft(issue).toContain("4.48:1")
	}
	{
		// flags text that is readable on the background but not on cards
		const issue = themeContrastIssue({
			...DEFAULT_STATUS_PAGE_THEME,
			appearance: "light",
			text: "#595959",
			card: "#888888",
		})
		expect.soft(issue).toMatch(/^Text on cards/u)
	}
	{
		// flags a card that keeps text readable but washes out the status labels
		// Black text reads on #7a7a7a, but the preset's green and red on it fall near 1.3:1.
		const issue = themeContrastIssue({
			...DEFAULT_STATUS_PAGE_THEME,
			appearance: "light",
			text: "#000000",
			card: "#7a7a7a",
		})
		expect.soft(issue).toMatch(/^Status labels/u)
	}

	// accepts #767676 on white, just over the line
	expect
		.soft(
			themeContrastIssue({
				...DEFAULT_STATUS_PAGE_THEME,
				appearance: "light",
				background: "#ffffff",
				text: "#767676",
				card: "#ffffff",
			}),
		)
		.toBeNull()
})

describe("isListedIncident", () => {
	const NOW = Date.UTC(2026, 9, 1)
	const maintenance = {
		published: true,
		kind: "maintenance",
		status: "scheduled",
		resolvedAt: null,
	} as const

	it("lists scheduled maintenance until its window ends, then hides it though it was never resolved", () => {
		expect(isListedIncident({ ...maintenance, scheduledEnd: NOW + 60_000 }, NOW)).toBe(true)
		expect(isListedIncident({ ...maintenance, scheduledEnd: NOW - 60_000 }, NOW)).toBe(false)
	})
})

describe("custom domain hostnames", () => {
	const decode = Schema.decodeUnknownResult(StatusPageCustomDomainHostname)

	it("refuses apexes, IPs, URLs, wildcards, Maple's and Cloudflare's names", () => {
		for (const hostname of [
			"",
			"acme.com",
			"acme.co.uk",
			"acme.com.au",
			"acme.github.io",
			"10.0.0.1",
			"https://status.acme.com",
			"status.acme.com/path",
			"*.acme.com",
			"-status.acme.com",
			"status..acme.com",
			"status.maple.dev",
			"acme.status-pr-12.maple.dev",
			"my-worker.acme.workers.dev",
			"status.localhost",
			`${Str.repeat(64)("a")}.acme.com`,
		])
			assert.isNotNull(customDomainIssue(normalizeCustomDomain(hostname)), hostname)
		assert.isTrue(Result.isFailure(decode("status.maple.dev")))
	})
})

it("assigns each status to exactly one lifecycle", () => {
	for (const [status, incident] of [
		["investigating", true],
		["identified", true],
		["monitoring", true],
		["resolved", true],
		["scheduled", false],
		["in_progress", false],
		["completed", false],
	] as const) {
		expect(statusFitsKind("incident", status), String(status)).toBe(incident)
		expect(statusFitsKind("maintenance", status), String(status)).toBe(!incident)
	}
})

describe("incidentTransitionIssue", () => {
	const now = 1_000_000
	const window = (start: number, end: number) => ({ scheduledStart: start, scheduledEnd: end, now })

	it("reopens maintenance only into a status its window still allows", () => {
		const ended = window(now - 2000, now - 1000)
		assert.isNotNull(incidentTransitionIssue("maintenance", "completed", "scheduled", ended))
		assert.isNotNull(incidentTransitionIssue("maintenance", "completed", "in_progress", ended))
		const running = window(now - 1000, now + 1000)
		assert.isNotNull(incidentTransitionIssue("maintenance", "in_progress", "scheduled", running))
		assert.isNull(incidentTransitionIssue("maintenance", "completed", "in_progress", running))
		assert.isNull(
			incidentTransitionIssue("maintenance", "completed", "scheduled", window(now + 1000, now + 2000)),
		)
		// Staying in progress past the end is fine when auto-complete is off.
		assert.isNull(incidentTransitionIssue("maintenance", "in_progress", "in_progress", ended))
		assert.isNull(incidentTransitionIssue("maintenance", "in_progress", "completed", ended))
	})
})

describe("renderAutoIncident", () => {
	it("names the component as typed, and never exceeds the title an edit accepts", () => {
		const template = DEFAULT_STATUS_PAGE_AUTO_INCIDENT_TEMPLATE
		expect(renderAutoIncident(template, "API $&").title).toBe("API $& is down")
		expect(renderAutoIncident(template, Str.repeat(120)("a")).title).toHaveLength(
			STATUS_PAGE_TITLE_MAX_LENGTH,
		)
	})
})

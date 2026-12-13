import { Number as Num, Effect, Option, Result, Schema, Array as Arr, String as Str } from "effect"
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
	isCustomDomainChallengeRecord,
	normalizeCustomDomain,
	slugFromName,
	StatusPageCustomDomainHostname,
	DEFAULT_STATUS_PAGE_THEME,
	decodeStatusPageSnapshotJson,
	resolveStatusPageTheme,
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
	sha256Base64Url,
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

describe("statusPageOrgKey", () => {
	// `printf %s <id> | shasum -a 256`, first 12 hex digits: hosted addresses must never move.
	it.each([
		["org_2abcDEF123", "18cf636952b0"],
		["org_é", "448e40b16da8"],
		["", "e3b0c44298fc"],
	])("keys %j as the SHA-256 hex prefix", async (orgId, key) => {
		expect(await Effect.runPromise(statusPageOrgKey(orgId))).toBe(key)
	})

	it("prefixes the slug with the org key", async () => {
		expect(await Effect.runPromise(statusPageAddress("org_2abcDEF123", "status"))).toBe(
			"18cf636952b0/status",
		)
	})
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

	it("refuses other types and broken base64", () => {
		expect(isStatusPageImageDataUrl("data:text/html;base64,PHNjcmlwdD4=")).toBe(false)
		expect(isStatusPageImageDataUrl("data:image/png;base64,abc")).toBe(false)
		expect(isStatusPageImageDataUrl("data:image/png;base64,")).toBe(false)
		expect(isStatusPageImageDataUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(true)
	})
})

describe("deriveComponentStatus", () => {
	it("is a major outage while the monitor is down, whatever the override says", () => {
		expect(
			deriveComponentStatus({ monitorStatus: "down", manualStatus: "degraded", incidentStatuses: [] }),
		).toBe("major_outage")
	})

	it("takes the worst of the override and active incidents when the monitor is up", () => {
		expect(
			deriveComponentStatus({
				monitorStatus: "up",
				manualStatus: "maintenance",
				incidentStatuses: ["degraded"],
			}),
		).toBe("degraded")
		expect(deriveComponentStatus({ monitorStatus: null, manualStatus: null, incidentStatuses: [] })).toBe(
			"operational",
		)
	})
})

describe("bars", () => {
	const bar = (checks: number, failures: number, downChecks: number) => ({
		day: "2026-10-28",
		checks,
		failures,
		downChecks,
	})

	it.each([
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
	] as const)("classifies %s", (_, day, incident, expected) => {
		expect(classifyDay(day, incident)).toBe(expected)
	})

	it("reports uptime as the share of checks that neither failed nor ran while down", () => {
		expect(
			uptimePercent([
				{ day: "2026-10-27", checks: 100, failures: 0, downChecks: 0 },
				{ day: "2026-10-28", checks: 100, failures: 2, downChecks: 1 },
			]),
		).toBe(99)
		// A passing check taken while the monitor recovers still counts against the day.
		expect(uptimePercent([{ day: "2026-10-28", checks: 100, failures: 1, downChecks: 4 }])).toBe(96)
		expect(uptimePercent([])).toBeNull()
	})

	it("fills a window of days ending today, oldest first, with empty days where nothing ran", () => {
		const days = lastDays(NOW, 3)
		expect(days).toEqual(["2026-10-26", "2026-10-27", "2026-10-28"])
		expect(fillDays(days, [{ day: "2026-10-27", checks: 4, failures: 0, downChecks: 0 }])).toEqual([
			{ day: "2026-10-26", checks: 0, failures: 0, downChecks: 0 },
			{ day: "2026-10-27", checks: 4, failures: 0, downChecks: 0 },
			{ day: "2026-10-28", checks: 0, failures: 0, downChecks: 0 },
		])
	})
})

describe("decodeStatusPageSnapshotJson", () => {
	it("reads a snapshot published before themes existed with the default theme", () => {
		// JSON drops the undefined theme, as an old snapshot never had one.
		const legacy = JSON.stringify({
			...snapshot(),
			page: { ...snapshot().page, theme: undefined, brandColor: "#123456" },
		})
		const decoded = decodeStatusPageSnapshotJson(legacy)
		expect(Option.isSome(decoded)).toBe(true)
		expect(Option.getOrThrow(decoded).page.theme).toEqual(DEFAULT_STATUS_PAGE_THEME)
	})

	it("reads a snapshot published before footer links and the incident index with neither", () => {
		const legacy = JSON.stringify({
			...snapshot(),
			incidentHistory: undefined,
			page: { ...snapshot().page, privacyUrl: undefined, termsUrl: undefined },
		})
		const decoded = Option.getOrThrow(decodeStatusPageSnapshotJson(legacy))
		expect(decoded.incidentHistory).toEqual([])
		expect([decoded.page.privacyUrl, decoded.page.termsUrl]).toEqual([null, null])
	})
})

describe("pageFreshness", () => {
	const beat = (at: number, probesSeenAt: number | null = at) => ({ at, probesSeenAt })

	it("stays live on a quiet healthy page long after its last publish, while the sweep and probes run", () => {
		const later = NOW + 60 * 60_000
		expect(
			pageFreshness({ snapshot: snapshot(), heartbeat: beat(later - 30_000), nowMs: later })._tag,
		).toBe("live")
	})

	it("says delayed when the probes stop, even though the publisher still beats", () => {
		const stale = NOW - STATUS_PAGE_STALE_AFTER_MS - 1
		expect(pageFreshness({ snapshot: snapshot(), heartbeat: beat(NOW, stale), nowMs: NOW })).toEqual({
			_tag: "delayed",
			updatedAt: stale,
		})
	})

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

	it("stops marking components once the incident is resolved", () => {
		const merged = applyOverlay(snapshot(), {
			entries: [
				{
					id: "e1",
					at: NOW,
					incidentId: null,
					title: "Blip",
					status: "resolved",
					impact: "critical",
					body: "Recovered.",
					componentIds: [API],
				},
			],
		})
		expect(merged.incidents[0]?.resolvedAt).toBe(NOW)
		expect(overallStatus(merged)).toBe("operational")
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

	it("keeps an incident's status and impact when an update leaves them unchanged", () => {
		const merged = applyOverlay(snapshot({ incidents: [criticalIncident] }), { entries: [note()] })
		expect(merged.incidents[0]?.impact).toBe("critical")
		expect(merged.incidents[0]?.status).toBe("identified")
		expect(merged.components[0]?.status).toBe("major_outage")
	})

	it("lowers components again when the overlay resolves an incident the snapshot already applied", () => {
		const applied = snapshot({
			incidents: [criticalIncident],
			components: Arr.map(snapshot().components, (component) => ({
				...component,
				status: "major_outage" as const,
			})),
		})
		const merged = applyOverlay(applied, { entries: [note({ status: "resolved" })] })
		expect(merged.components[0]?.status).toBe("operational")
		expect(overallStatus(merged)).toBe("operational")
	})

	it("ignores an incident status posted to maintenance", () => {
		const maintenance = {
			...criticalIncident,
			kind: "maintenance" as const,
			status: "in_progress" as const,
		}
		const merged = applyOverlay(snapshot({ incidents: [maintenance] }), {
			entries: [note({ status: "investigating" })],
		})
		expect(merged.incidents[0]?.status).toBe("in_progress")
		expect(merged.components[0]?.status).toBe("maintenance")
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

describe("sha256Base64Url", () => {
	it("matches the known digest of a value, without padding", async () => {
		expect(await sha256Base64Url("abc")).toBe("ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0")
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

	it("keeps text on every preset's brand fill readable at AA", () => {
		const fills = Arr.flatMap(StatusPageThemePreset.literals, (preset) => {
			const resolved = resolveStatusPageTheme({ ...theme, preset })
			return Arr.map([resolved.light, resolved.dark], (tokens) =>
				contrastRatio(tokens.primaryFg, tokens.primary),
			)
		})
		expect(Num.ReducerMin.combineAll(fills)).toBeGreaterThanOrEqual(4.5)
	})

	it("fills the brand colour with a custom accent, with readable text on it", () => {
		for (const accent of ["#a5b4fc", "#1e3a8a"]) {
			const resolved = resolveStatusPageTheme({ ...theme, accent })
			expect(resolved.light.primary).toBe(accent)
			expect(contrastRatio(resolved.light.primaryFg, accent)).toBeGreaterThanOrEqual(4.5)
		}
	})

	it("tints the status banner visibly in every preset and mode while text on it stays AA", () => {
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
		expect(tints).toHaveLength((StatusPageThemePreset.literals.length + 1) * 10)
		for (const { tint, fg, card } of tints) {
			expect(contrastRatio(fg, tint)).toBeGreaterThanOrEqual(4.5)
			expect(tint).not.toBe(card)
		}
	})

	it("auto applies the accent but ignores the colour overrides", () => {
		const resolved = resolveStatusPageTheme({
			...theme,
			accent: "#1D4ED8",
			background: "#123456",
			text: "#fedcba",
		})
		expect(resolved.appearance).toBe("auto")
		// A deep blue reads on white, not on near-black, so only the light mode takes it.
		expect(resolved.light.link).toBe("#1d4ed8")
		expect(resolved.dark.link).toBe(resolved.dark.fg)
		expect(resolved.light.bg).toBe(resolveStatusPageTheme(theme).light.bg)
		expect(resolved.dark.fg).toBe(resolveStatusPageTheme(theme).dark.fg)
	})

	it("a forced appearance replaces that mode's colours only", () => {
		const resolved = resolveStatusPageTheme({
			...theme,
			appearance: "dark",
			background: "#101820",
			text: "#f0f0f0",
			card: "#18222c",
			border: "#2a3440",
		})
		expect(resolved.dark).toMatchObject({
			bg: "#101820",
			fg: "#f0f0f0",
			card: "#18222c",
			line: "#2a3440",
		})
		expect(resolved.light.bg).toBe(resolveStatusPageTheme(theme).light.bg)
	})

	it("keeps the preset's status colours whatever the overrides", () => {
		const base = resolveStatusPageTheme({ ...theme, preset: "midnight", appearance: "light" })
		const custom = resolveStatusPageTheme({
			...theme,
			preset: "midnight",
			appearance: "light",
			accent: "#ff0000",
			background: "#eeeeee",
		})
		expect(custom.light.ok).toBe(base.light.ok)
		expect(custom.light.major).toBe(base.light.major)
	})

	it("presets differ and carry radius and font", () => {
		const paper = resolveStatusPageTheme({ ...theme, preset: "paper", radius: "lg", font: "serif" })
		expect(paper.light.bg).not.toBe(resolveStatusPageTheme(theme).light.bg)
		expect(paper.radiusPx).toBeGreaterThan(resolveStatusPageTheme(theme).radiusPx)
		expect(paper.fontStack).toContain("serif")
		expect(resolveStatusPageTheme({ ...theme, radius: "none" }).radiusPx).toBe(0)
	})
})

describe("theme readability", () => {
	const theme = (overrides: Partial<StatusPageTheme>): StatusPageTheme => ({
		...DEFAULT_STATUS_PAGE_THEME,
		...overrides,
	})

	it("drops an accent that would be unreadable on a mode's background, keeping it where it reads", () => {
		// Light lavender reads on the dark background but not on the light one.
		const resolved = resolveStatusPageTheme(theme({ accent: "#a5b4fc" }))
		expect(resolved.dark.link).toBe("#a5b4fc")
		expect(resolved.light.link).toBe(resolved.light.fg)
		// Carried over to Paper (light), it falls back instead of rendering at 1.88:1.
		const paper = resolveStatusPageTheme(
			theme({ preset: "paper", appearance: "light", accent: "#a5b4fc" }),
		)
		expect(contrastRatio(paper.light.link, paper.light.bg)).toBeGreaterThanOrEqual(4.5)
	})

	it("uses the accent for the site name and footer only where it reads, else the muted colour", () => {
		const resolved = resolveStatusPageTheme(theme({ appearance: "light", accent: "#a5b4fc" }))
		expect(resolved.light.secondary).toBe(resolved.light.muted)
		expect(resolveStatusPageTheme(theme({ appearance: "dark", accent: "#a5b4fc" })).dark.secondary).toBe(
			"#a5b4fc",
		)
	})

	it("re-derives muted text when only the card colour changes and the preset grey no longer reads", () => {
		const resolved = resolveStatusPageTheme(theme({ appearance: "light", card: "#d4d4d4" }))
		expect(contrastRatio(resolved.light.muted, "#d4d4d4")).toBeGreaterThanOrEqual(4.5)
	})

	it("keeps muted text readable when a custom text colour only just passes", () => {
		const resolved = resolveStatusPageTheme(
			theme({ appearance: "light", text: "#767676", background: "#ffffff", card: "#ffffff" }),
		)
		expect(contrastRatio(resolved.light.muted, resolved.light.bg)).toBeGreaterThanOrEqual(4.5)
		expect(contrastRatio(resolved.light.muted, resolved.light.card)).toBeGreaterThanOrEqual(4.5)
	})

	it("keeps every preset's status text readable on its background and cards", () => {
		const presets = StatusPageThemePreset.literals
		const worst = Arr.flatMap(presets, (preset) => {
			const resolved = resolveStatusPageTheme(theme({ preset }))
			return Arr.flatMap([resolved.light, resolved.dark], (tokens) =>
				Arr.map([tokens.ok, tokens.degraded, tokens.partial, tokens.major], (colour) =>
					Num.ReducerMin.combine(
						contrastRatio(colour, tokens.bg),
						contrastRatio(colour, tokens.card),
					),
				),
			)
		})
		expect(Num.ReducerMin.combineAll(worst)).toBeGreaterThanOrEqual(4.5)
	})
})

describe("themeContrastIssue", () => {
	const presets = StatusPageThemePreset.literals
	const appearances = ["auto", "light", "dark"] as const

	it("passes every preset in every appearance", () => {
		const issues = Arr.flatMap(presets, (preset) =>
			Arr.map(appearances, (appearance) =>
				themeContrastIssue({ ...DEFAULT_STATUS_PAGE_THEME, preset, appearance }),
			),
		)
		expect(Arr.filter(issues, (issue) => issue !== null)).toEqual([])
	})

	it("flags #777777 text on a white background at 4.48:1", () => {
		const issue = themeContrastIssue({
			...DEFAULT_STATUS_PAGE_THEME,
			appearance: "light",
			background: "#ffffff",
			text: "#777777",
		})
		expect(issue).toContain("4.48:1")
	})

	it("flags text that is readable on the background but not on cards", () => {
		const issue = themeContrastIssue({
			...DEFAULT_STATUS_PAGE_THEME,
			appearance: "light",
			text: "#595959",
			card: "#888888",
		})
		expect(issue).toMatch(/^Text on cards/u)
	})

	it("flags a card that keeps text readable but washes out the status labels", () => {
		// Black text reads on #7a7a7a, but the preset's green and red on it fall near 1.3:1.
		const issue = themeContrastIssue({
			...DEFAULT_STATUS_PAGE_THEME,
			appearance: "light",
			text: "#000000",
			card: "#7a7a7a",
		})
		expect(issue).toMatch(/^Status labels/u)
	})

	it("accepts #767676 on white, just over the line", () => {
		expect(
			themeContrastIssue({
				...DEFAULT_STATUS_PAGE_THEME,
				appearance: "light",
				background: "#ffffff",
				text: "#767676",
				card: "#ffffff",
			}),
		).toBeNull()
	})

	it("ignores unreadable overrides in auto, where they do not apply", () => {
		expect(
			themeContrastIssue({ ...DEFAULT_STATUS_PAGE_THEME, background: "#ffffff", text: "#fefefe" }),
		).toBeNull()
	})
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

	it("never lists a draft", () => {
		expect(
			isListedIncident(
				{
					published: false,
					kind: "incident",
					status: "investigating",
					scheduledEnd: null,
					resolvedAt: null,
				},
				NOW,
			),
		).toBe(false)
	})
})

describe("custom domain hostnames", () => {
	const decode = Schema.decodeUnknownResult(StatusPageCustomDomainHostname)

	it("stores one spelling: trimmed, lower-cased, no trailing dot", () => {
		assert.strictEqual(normalizeCustomDomain("  Status.ACME.com. "), "status.acme.com")
		assert.deepStrictEqual(Result.getOrNull(decode(" Status.Acme.com ")), "status.acme.com")
	})

	it("takes a subdomain, punycode included", () => {
		for (const hostname of [
			"status.acme.com",
			"status.acme.co.uk",
			"xn--bcher-kva.acme.io",
			"a-b.c-d.example.org",
		])
			assert.isNull(customDomainIssue(hostname), hostname)
	})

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

	it("tells the record that proves a claim from the other records a domain lists", () => {
		assert.isTrue(
			isCustomDomainChallengeRecord({ type: "TXT", name: "_maple-challenge.status.acme.com" }),
		)
		for (const record of [
			{ type: "TXT", name: "_cf-custom-hostname.status.acme.com" },
			{ type: "TXT", name: "_acme-challenge.status.acme.com" },
			{ type: "CNAME", name: "_maple-challenge.status.acme.com" },
			{ type: "CNAME", name: "status.acme.com" },
		] as const)
			assert.isFalse(isCustomDomainChallengeRecord(record), record.name)
	})
})

describe("slugFromName", () => {
	it("keeps accented letters as their base letter instead of splitting them with hyphens", () => {
		expect(slugFromName("Crème Brûlée")).toBe("creme-brulee")
		expect(slugFromName("Über Status")).toBe("uber-status")
	})

	it("collapses punctuation and trims hyphens at the ends", () => {
		expect(slugFromName("  Acme Status! ")).toBe("acme-status")
	})
})

it.each([
	["investigating", true],
	["identified", true],
	["monitoring", true],
	["resolved", true],
	["scheduled", false],
	["in_progress", false],
	["completed", false],
] as const)("assigns %s to exactly one status page lifecycle", (status, incident) => {
	expect(statusFitsKind("incident", status)).toBe(incident)
	expect(statusFitsKind("maintenance", status)).toBe(!incident)
})

describe("incidentTransitionIssue", () => {
	const now = 1_000_000
	const window = (start: number, end: number) => ({ scheduledStart: start, scheduledEnd: end, now })
	const none = { scheduledStart: null, scheduledEnd: null, now }

	it("lets an incident step back and reopen, but not take a maintenance status", () => {
		assert.isNull(incidentTransitionIssue("incident", "monitoring", "investigating", none))
		assert.isNull(incidentTransitionIssue("incident", "resolved", "identified", none))
		assert.isNotNull(incidentTransitionIssue("incident", "investigating", "completed", none))
	})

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

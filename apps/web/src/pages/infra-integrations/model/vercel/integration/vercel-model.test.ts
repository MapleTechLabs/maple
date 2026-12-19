import { describe, expect, it } from "vitest"
import { Array as Arr } from "effect"
import { VercelDrainStatus, VercelIntegrationStatus } from "@maple/domain/http"
import {
	DEFAULT_VERCEL_DRAFT,
	drainState,
	settingsPatch,
	stoppedByDraft,
	vercelHealthChip,
	vercelIssues,
	type VercelDraft,
} from "./vercel-model"

const drain = (status: VercelDrainStatus["status"], lastError: string | null = null) =>
	new VercelDrainStatus({ id: `drn_${status}`, status, lastError })

type StatusFields = ConstructorParameters<typeof VercelIntegrationStatus>[0]

const connected = ({
	drains,
	...overrides
}: Partial<Omit<StatusFields, "drains">> & { readonly drains?: Partial<StatusFields["drains"]> } = {}) =>
	new VercelIntegrationStatus({
		connected: true,
		team: { id: "team_1", slug: "acme", name: "Acme" },
		projectScope: "all",
		projectIds: [],
		samplingRate: 1,
		logsEnabled: true,
		tracesEnabled: true,
		aiGatewayEnabled: true,
		speedInsightsEnabled: false,
		webAnalyticsEnabled: false,
		auditLogEnabled: false,
		drains: {
			logs: drain("enabled"),
			traces: drain("enabled"),
			aiGateway: drain("enabled"),
			speedInsights: null,
			webAnalytics: null,
			auditLog: null,
			...drains,
		},
		projects: [],
		authFailed: false,
		connectedAt: 1,
		lastSuccessAt: 2,
		lastError: null,
		...overrides,
	})

const names = new Map([
	["prj_a", "web"],
	["prj_b", "docs"],
	["prj_c", "api"],
])

describe("settingsPatch", () => {
	it("ignores a reordered project list", () => {
		const saved: VercelDraft = {
			...DEFAULT_VERCEL_DRAFT,
			projectScope: "some",
			projectIds: ["prj_a", "prj_b"],
		}
		expect(settingsPatch(saved, { ...saved, projectIds: ["prj_b", "prj_a"] })).toEqual({})
	})
})

describe("stoppedByDraft", () => {
	it("names the projects dropped when narrowing from all", () => {
		const draft: VercelDraft = { ...DEFAULT_VERCEL_DRAFT, projectScope: "some", projectIds: ["prj_a"] }
		expect(stoppedByDraft(DEFAULT_VERCEL_DRAFT, draft, names)).toEqual([
			"Projects no longer forwarded: docs, api",
		])
	})
})

describe("vercelIssues", () => {
	it("reports only the token while it is rejected", () => {
		const issues = vercelIssues(
			connected({
				authFailed: true,
				drains: { logs: drain("missing"), traces: null, aiGateway: null },
			}),
		)
		expect(Arr.map(issues, (issue) => issue.fix)).toEqual(["token"])
	})
})

describe("vercelHealthChip", () => {
	it("leads with a rejected token, then counts the drains that need attention", () => {
		expect(
			vercelHealthChip(connected({ authFailed: true, drains: { logs: drain("errored") } })).label,
		).toBe("Token rejected")
		expect(vercelHealthChip(connected({ drains: { logs: drain("errored") } })).label).toBe(
			"Connected · 1 drain needs attention",
		)
		expect(
			vercelHealthChip(connected({ drains: { logs: drain("errored"), traces: drain("disabled") } }))
				.label,
		).toBe("Connected · 2 drains need attention")
	})
})

describe("drainState", () => {
	it("names an errored drain with Vercel's error, and a missing one as missing", () => {
		expect(drainState(true, drain("errored", "401 Unauthorized"))).toEqual({
			label: "errored: 401 Unauthorized",
			tone: "crit",
		})
		expect(drainState(true, null)).toEqual({ label: "missing on Vercel", tone: "crit" })
		expect(drainState(true, drain("disabled")).tone).toBe("warn")
		expect(drainState(true, drain("enabled")).label).toBe("live")
	})
})

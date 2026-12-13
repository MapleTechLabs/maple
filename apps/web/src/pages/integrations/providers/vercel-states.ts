/** Vercel's card, dialog and header states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import type * as Policy from "@maple/domain/policy"
import { VercelDiscoverResponse, VercelIntegrationStatus, VercelTeam } from "@maple/domain/http"
import { Number as Num, Array as Arr, Schema, String as Str } from "effect"
import type { VercelDraft } from "../../infra-integrations/model/vercel/integration/vercel-model"
import { FAILURE, MEMBER } from "../detail/piece-states"
import { ABSENT, INTEGRATIONS_NOW } from "../fixture-data"

type StatusEncoded = typeof VercelIntegrationStatus.Encoded
type Drain = NonNullable<StatusEncoded["drains"]["logs"]>

const live = (id: string): Drain => ({ id, status: "enabled", lastError: null })

const deployment = (projectId: string, msAgo: number) => ({
	id: `dpl_${projectId}`,
	projectId,
	url: `${projectId}.vercel.app`,
	target: "production",
	state: "READY",
	branch: "main",
	commitSha: "a1b2c3d",
	commitMessage: "Ship it",
	creator: "ada",
	createdAt: Num.subtract(INTEGRATIONS_NOW, msAgo),
	buildingAt: null,
	readyAt: null,
	errorCode: null,
	errorMessage: null,
	inspectorUrl: null,
})

const project = (
	id: string,
	name: string,
	framework: string | null,
	forwarded: boolean,
	msAgo: number | null,
) => ({
	id,
	name,
	framework,
	forwarded,
	productionDeployment: msAgo === null ? null : deployment(id, msAgo),
	latestDeployment: null,
})

const PROJECTS = [
	project("prj_web", "web", "nextjs", true, 3_600_000),
	project("prj_docs", "docs", "astro", true, Num.multiply(86_400_000, 3)),
	project("prj_api", "api", null, true, null),
	project("prj_admin", "admin", "nextjs", true, 7_200_000),
]

export const ACME_TEAM = { id: "team_acme", slug: "acme", name: "Acme", plan: "pro" }

/** A connected status: three drains live on four projects, with `fields` over it. */
export const vercelStatus = (fields: Partial<StatusEncoded>): VercelIntegrationStatus =>
	Schema.decodeSync(VercelIntegrationStatus)({
		...Schema.encodeSync(VercelIntegrationStatus)(ABSENT.vercel),
		connected: true,
		team: ACME_TEAM,
		aiGatewayEnabled: true,
		drains: {
			logs: live("drn_logs"),
			traces: live("drn_traces"),
			aiGateway: live("drn_ai"),
			speedInsights: null,
			webAnalytics: null,
			auditLog: null,
		},
		projects: PROJECTS,
		connectedAt: Num.subtract(INTEGRATIONS_NOW, Num.multiply(86_400_000, 2)),
		lastSuccessAt: Num.subtract(INTEGRATIONS_NOW, 300_000),
		...fields,
	})

/** Healthy: three drains live on every project, synced five minutes ago. */
export const VERCEL_CONNECTED = vercelStatus({})

/** Connected a minute ago: nothing synced, no projects listed, drains not checked yet. */
export const VERCEL_FIRST_SYNC = vercelStatus({
	connectedAt: Num.subtract(INTEGRATIONS_NOW, 60_000),
	lastSuccessAt: null,
	projects: [],
	drains: {
		logs: { id: "drn_logs", status: "unknown", lastError: null },
		traces: { id: "drn_traces", status: "unknown", lastError: null },
		aiGateway: { id: "drn_ai", status: "unknown", lastError: null },
		speedInsights: null,
		webAnalytics: null,
		auditLog: null,
	},
})

/** Two of four projects picked, a quarter of logs and traces, Speed Insights on; no plan read. */
export const VERCEL_SOME = vercelStatus({
	team: { id: "team_acme", slug: "acme", name: "Acme" },
	projectScope: "some",
	projectIds: ["prj_web", "prj_api"],
	samplingRate: 0.25,
	speedInsightsEnabled: true,
	drains: {
		logs: live("drn_logs"),
		traces: live("drn_traces"),
		aiGateway: live("drn_ai"),
		speedInsights: live("drn_si"),
		webAnalytics: null,
		auditLog: null,
	},
	projects: Arr.map(PROJECTS, (entry) => ({
		...entry,
		forwarded: entry.id === "prj_web" || entry.id === "prj_api",
	})),
})

/** Every drain problem at once: failing, refused (no id), disabled, deleted, and one never made. */
export const VERCEL_ISSUES = vercelStatus({
	speedInsightsEnabled: true,
	webAnalyticsEnabled: true,
	auditLogEnabled: true,
	drains: {
		logs: { id: "drn_logs", status: "errored", lastError: "401 Unauthorized from the ingest endpoint" },
		traces: { id: "drn_traces", status: "disabled", lastError: null },
		aiGateway: live("drn_ai"),
		speedInsights: {
			id: null,
			status: "errored",
			lastError: "Speed Insights is not enabled for this team",
		},
		webAnalytics: { id: "drn_wa", status: "missing", lastError: null },
		auditLog: null,
	},
})

export const VERCEL_REJECTED = vercelStatus({ authFailed: true })

export const team = (id: string, name: string, plan: string | null): VercelTeam =>
	Schema.decodeSync(VercelTeam)({ id, slug: Str.toLowerCase(name), name, plan })

export const TEAMS: ReadonlyArray<VercelTeam> = [
	team("team_acme", "Acme", "pro"),
	team("team_side", "Side", "hobby"),
	team("team_labs", "Labs", null),
]

type Pickable = VercelDiscoverResponse["projects"][number]

const pickable = (id: string, name: string, framework: string | null): Pickable => ({ id, name, framework })

export const PICKABLE: ReadonlyArray<Pickable> = [
	pickable("prj_web", "web", "nextjs"),
	pickable("prj_docs", "docs", "astro"),
	pickable("prj_api", "api", null),
]

/** More than eight: the list gets its search. */
export const MANY_PICKABLE: ReadonlyArray<Pickable> = Arr.map(
	["web", "web-admin", "docs", "api", "billing", "marketing", "status", "blog", "storybook", "edge"],
	(name) => pickable(`prj_${name}`, name, name === "docs" ? "astro" : "nextjs"),
)

/** The configure dialog as a case leaves it: which step, what was typed, picked and answered. */
export type VercelConfigureCase = Readonly<{
	target: "connect" | "configure" | "token"
	token?: string
	teams?: ReadonlyArray<VercelTeam>
	/** The picked team's id. */
	team?: string
	projects?: ReadonlyArray<Pickable>
	draft?: Partial<VercelDraft>
	projectQuery?: string
	error?: string
	isLookingUp?: boolean
	isSaving?: boolean
	/** "Forward less from Vercel?" open over the settings. */
	isConfirmOpen?: boolean
}>

export type VercelCase = Readonly<{
	/** The status answer; absent: still loading. */
	status?: Readonly<{ ok: VercelIntegrationStatus }> | Readonly<{ failed: typeof FAILURE }>
	grants?: ReadonlyArray<Policy.Permission>
	isReapplying?: boolean
	dialog?: "open" | "pending"
	configure?: VercelConfigureCase
}>

const ok = (value: VercelIntegrationStatus) => ({ ok: value })
const TOKEN = "vcp_0123456789abcdef"
const DISCOVERED = { token: TOKEN, teams: [TEAMS[0] ?? team("team_acme", "Acme", "pro")], team: "team_acme" }

export const VERCEL_STATES: ReadonlyArray<readonly [string, VercelCase]> = [
	["loading", {}],
	["failed", { status: { failed: FAILURE } }],
	["not-connected", { status: ok(ABSENT.vercel) }],
	["not-connected-member", { status: ok(ABSENT.vercel), grants: MEMBER }],
	["connected", { status: ok(VERCEL_CONNECTED) }],
	["first-sync", { status: ok(VERCEL_FIRST_SYNC) }],
	["some-projects", { status: ok(VERCEL_SOME) }],
	["issues", { status: ok(VERCEL_ISSUES) }],
	["reapplying", { status: ok(VERCEL_ISSUES), isReapplying: true }],
	["rejected", { status: ok(VERCEL_REJECTED) }],
	["member", { status: ok(VERCEL_ISSUES), grants: MEMBER }],
	["disconnect-open", { status: ok(VERCEL_SOME), dialog: "open" }],
	["disconnect-pending", { status: ok(VERCEL_CONNECTED), dialog: "pending" }],
	["connect-token", { status: ok(ABSENT.vercel), configure: { target: "connect" } }],
	["connect-token-short", { status: ok(ABSENT.vercel), configure: { target: "connect", token: "abc" } }],
	["connect-token-ready", { status: ok(ABSENT.vercel), configure: { target: "connect", token: TOKEN } }],
	[
		"connect-looking-up",
		{ status: ok(ABSENT.vercel), configure: { target: "connect", token: TOKEN, isLookingUp: true } },
	],
	[
		"connect-token-refused",
		{
			status: ok(ABSENT.vercel),
			configure: { target: "connect", token: TOKEN, error: "Vercel didn't accept this token." },
		},
	],
	[
		"connect-teams",
		{ status: ok(ABSENT.vercel), configure: { target: "connect", token: TOKEN, teams: TEAMS } },
	],
	[
		"connect-team-picked",
		{
			status: ok(ABSENT.vercel),
			configure: {
				target: "connect",
				token: TOKEN,
				teams: TEAMS,
				team: "team_side",
				error: "Vercel answered 500",
			},
		},
	],
	[
		"connect-settings",
		{ status: ok(ABSENT.vercel), configure: { target: "connect", ...DISCOVERED, projects: PICKABLE } },
	],
	[
		"connect-settings-picked",
		{
			status: ok(ABSENT.vercel),
			configure: {
				target: "connect",
				token: TOKEN,
				teams: TEAMS,
				team: "team_acme",
				projects: MANY_PICKABLE,
				projectQuery: "web",
				draft: { projectScope: "some", projectIds: ["prj_web", "prj_docs"], samplingRate: 0.1 },
			},
		},
	],
	[
		"connect-settings-none-match",
		{
			status: ok(ABSENT.vercel),
			configure: {
				target: "connect",
				...DISCOVERED,
				projects: MANY_PICKABLE,
				projectQuery: "zzz",
				draft: { projectScope: "some" },
			},
		},
	],
	[
		"connect-settings-hobby",
		{
			status: ok(ABSENT.vercel),
			configure: { target: "connect", token: TOKEN, teams: TEAMS, team: "team_side", projects: [] },
		},
	],
	[
		"connect-settings-no-drain",
		{
			status: ok(ABSENT.vercel),
			configure: {
				target: "connect",
				...DISCOVERED,
				projects: PICKABLE,
				draft: { logsEnabled: false, tracesEnabled: false, aiGatewayEnabled: false },
			},
		},
	],
	[
		"connect-saving",
		{
			status: ok(ABSENT.vercel),
			configure: { target: "connect", ...DISCOVERED, projects: PICKABLE, isSaving: true },
		},
	],
	[
		"connect-refused",
		{
			status: ok(ABSENT.vercel),
			configure: {
				target: "connect",
				...DISCOVERED,
				projects: PICKABLE,
				error: "Drains need a Pro or Enterprise team.",
			},
		},
	],
	["configure", { status: ok(VERCEL_SOME), configure: { target: "configure" } }],
	[
		"configure-changed",
		{
			status: ok(VERCEL_CONNECTED),
			configure: { target: "configure", draft: { webAnalyticsEnabled: true } },
		},
	],
	[
		"configure-no-project",
		{
			status: ok(VERCEL_CONNECTED),
			configure: { target: "configure", draft: { projectScope: "some", projectIds: [] } },
		},
	],
	[
		"configure-confirm",
		{
			status: ok(VERCEL_CONNECTED),
			configure: {
				target: "configure",
				draft: {
					logsEnabled: false,
					projectScope: "some",
					projectIds: ["prj_web"],
					samplingRate: 0.5,
				},
				isConfirmOpen: true,
			},
		},
	],
	[
		"configure-confirm-saving",
		{
			status: ok(VERCEL_CONNECTED),
			configure: {
				target: "configure",
				draft: { tracesEnabled: false },
				isConfirmOpen: true,
				isSaving: true,
			},
		},
	],
	[
		"configure-refused",
		{
			status: ok(VERCEL_CONNECTED),
			configure: { target: "configure", draft: { samplingRate: 0.5 }, error: "Vercel answered 403" },
		},
	],
	["token", { status: ok(VERCEL_REJECTED), configure: { target: "token" } }],
	[
		"token-saving",
		{ status: ok(VERCEL_REJECTED), configure: { target: "token", token: TOKEN, isSaving: true } },
	],
]

/** The header's status line and actions while connected (the Foldkit page draws them beside the title). */
export type VercelHeaderCase = Readonly<{
	status: VercelIntegrationStatus
	grants?: ReadonlyArray<Policy.Permission>
	isSyncing?: boolean
}>

export const VERCEL_HEADER_STATES: ReadonlyArray<readonly [string, VercelHeaderCase]> = [
	["connected", { status: VERCEL_CONNECTED }],
	["no-plan", { status: VERCEL_SOME }],
	["first-sync", { status: VERCEL_FIRST_SYNC }],
	["issues", { status: VERCEL_ISSUES }],
	["rejected", { status: VERCEL_REJECTED }],
	["syncing", { status: VERCEL_CONNECTED, isSyncing: true }],
	["member", { status: VERCEL_CONNECTED, grants: MEMBER }],
]

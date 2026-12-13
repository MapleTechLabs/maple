/**
 * `/sources/new`'s states: the picker, a push platform's form and token, and each data integration's
 * steps. The Foldkit baselines, the Effect UI parity test and the lab draw each.
 */
import { V2SourceWithSecret, type V2Source } from "@maple/domain/http/v2"
import { Array as Arr, Schema } from "effect"
import type { PushSourcePlatform } from "@maple/primitives"
import type { FlowStage } from "../../integrations/model/flow"
import type { DataIntegration } from "../../../route/data-integrations"
import { PS_DATABASES, PS_LIVE } from "../../integrations/providers/planetscale-states"
import { ALL_ABSENT, type StatusAnswers } from "../../integrations/hub-states"
import { RAILWAY_CONNECTED } from "../../integrations/detail/piece-states"
import { CF_LIVE } from "../../integrations/providers/cloudflare-fixtures-data"
import { GCP_HEALTHY } from "../../integrations/providers/gcp-data"
import { awsStatus, RECEIVING } from "../../integrations/providers/aws-states"
import { VERCEL_CONNECTED } from "../../integrations/providers/vercel-states"
import { SUPABASE_CONNECTED } from "../../integrations/providers/supabase-states"
import { GITHUB_STATUSES } from "../../integrations/providers/github-states"
import { TARGETS } from "../../integrations/providers/prometheus-states"
import { encodedSource, fixtureSource, SOURCES } from "../fixture-data"

export type ConnectCase = Readonly<{
	/** The page, or onboarding's drawer (Done instead of links away). */
	host?: "page" | "drawer"
	/** The session's grants: still reading, a member without `sources:manage`, or every one. */
	grants?: "loading" | "member"
	search?: string
	platform?: PushSourcePlatform
	integration?: DataIntegration
	/** The integrations module's status answers; absent ones stay loading. */
	statuses?: StatusAnswers
	/** The sources list: answered with these, or still loading. */
	list?: ReadonlyArray<V2Source> | "loading"
	stage?: FlowStage
	/** The push form: name typed, advanced open, a create in flight. */
	name?: string
	isAdvancedOpen?: boolean
	isSaving?: boolean
	/** A source was created: waiting for its first data, or receiving. */
	created?: "waiting" | "receiving"
	/** WarpStream: a target was added in this visit. */
	hasAddedTarget?: boolean
}>

const ok = <A>(value: A) => ({ ok: value })

/** One source per integration, as a connect leaves behind (Cloudflare's two accounts list). */
const integrationSource = (index: number, platform: string, name: string) =>
	fixtureSource(index, { platform, kind: "integration", name, integration_id: `int_${platform}` })

export const CONNECT_SOURCES: ReadonlyArray<V2Source> = [
	...SOURCES,
	integrationSource(40, "cloudflare", "Cloudflare: acme"),
	integrationSource(41, "cloudflare", "Cloudflare: acme-staging"),
	integrationSource(42, "railway", "Railway"),
	integrationSource(43, "vercel", "Vercel"),
	integrationSource(44, "planetscale", "PlanetScale"),
	integrationSource(45, "gcp", "Google Cloud"),
	integrationSource(46, "aws", "AWS"),
	integrationSource(47, "supabase", "Supabase"),
	integrationSource(48, "github", "GitHub"),
	integrationSource(49, "prometheus", "Prometheus"),
]

/** Each integration's connected answers: the statuses its flow reads. */
export const CONNECTED = {
	cloudflare: { ...ALL_ABSENT, cloudflare: ok(CF_LIVE) },
	prometheus: { ...ALL_ABSENT, scrapeTargets: ok(TARGETS) },
	warpstream: { ...ALL_ABSENT, scrapeTargets: ok(TARGETS) },
	planetscale: { ...ALL_ABSENT, planetscale: ok(PS_LIVE), planetscaleDatabases: ok(PS_DATABASES) },
	gcp: { ...ALL_ABSENT, gcp: ok(GCP_HEALTHY) },
	aws: { ...ALL_ABSENT, aws: ok(awsStatus([RECEIVING])) },
	railway: { ...ALL_ABSENT, railway: ok(RAILWAY_CONNECTED) },
	vercel: { ...ALL_ABSENT, vercel: ok(VERCEL_CONNECTED) },
	supabase: { ...ALL_ABSENT, supabase: ok(SUPABASE_CONNECTED) },
	github: { ...ALL_ABSENT, github: ok(GITHUB_STATUSES.connected) },
} satisfies Readonly<Record<DataIntegration, StatusAnswers>>

/** The integrations whose flow has a Choose data step. */
const WITH_CHOOSE: ReadonlyArray<DataIntegration> = [
	"cloudflare",
	"prometheus",
	"warpstream",
	"planetscale",
	"gcp",
	"aws",
	"supabase",
	"github",
]

const integrationStates = (integration: DataIntegration): ReadonlyArray<readonly [string, ConnectCase]> => {
	const base = { integration, list: CONNECT_SOURCES } as const
	const connected = {
		...base,
		statuses: CONNECTED[integration],
		hasAddedTarget: integration === "warpstream",
	}
	return [
		[`${integration}-loading`, { ...base, list: "loading" }],
		[`${integration}-connect`, { ...base, statuses: ALL_ABSENT }],
		[`${integration}-connected`, connected],
		...(Arr.contains(WITH_CHOOSE, integration)
			? [[`${integration}-choose`, { ...connected, stage: "choose" }] as const]
			: []),
		[`${integration}-live`, { ...connected, stage: "live" }],
	]
}

const INTEGRATIONS: ReadonlyArray<DataIntegration> = [
	"cloudflare",
	"prometheus",
	"warpstream",
	"planetscale",
	"gcp",
	"aws",
	"railway",
	"vercel",
	"supabase",
	"github",
]

/** The create's answer; `receiving` is the same source once its first data arrived. */
export const createdSource = (receiving: boolean) =>
	Schema.decodeSync(V2SourceWithSecret)({
		...encodedSource(10, {
			name: "Node.js",
			last_used_at: receiving ? "2026-11-06T11:59:00.000Z" : null,
			rolled_at: "2026-10-01T00:00:00.000Z",
			health: { status: "pending", last_data_at: null, problem: null, resources: null },
		}),
		secret: "maple_src_Q7xZa8Kt7pQ2wR5vN0sL3dJ6hM4gY9dW1",
	})

export const CONNECT_STATES: ReadonlyArray<readonly [string, ConnectCase]> = [
	["grants-loading", { grants: "loading" }],
	["member", { grants: "member", platform: "nodejs" }],
	["picker", {}],
	["picker-answered", { statuses: CONNECTED.cloudflare }],
	["picker-search", { statuses: ALL_ABSENT, search: "node" }],
	["picker-search-none", { statuses: ALL_ABSENT, search: "zzz" }],
	["push-list-loading", { platform: "nodejs", list: "loading" }],
	["push", { platform: "nodejs", list: CONNECT_SOURCES }],
	["push-kubernetes", { platform: "kubernetes", list: CONNECT_SOURCES }],
	["push-browser", { platform: "browser", list: CONNECT_SOURCES }],
	["push-unnamed", { platform: "nodejs", list: CONNECT_SOURCES, name: "" }],
	["push-advanced", { platform: "nodejs", list: CONNECT_SOURCES, isAdvancedOpen: true }],
	["push-saving", { platform: "nodejs", list: CONNECT_SOURCES, isSaving: true }],
	["push-created", { platform: "nodejs", list: CONNECT_SOURCES, created: "waiting" }],
	["push-receiving", { platform: "nodejs", list: CONNECT_SOURCES, created: "receiving" }],
	["drawer-push", { host: "drawer", platform: "nodejs", list: CONNECT_SOURCES }],
	["drawer-created", { host: "drawer", platform: "nodejs", list: CONNECT_SOURCES, created: "waiting" }],
	[
		"drawer-live",
		{
			host: "drawer",
			integration: "railway",
			list: CONNECT_SOURCES,
			statuses: CONNECTED.railway,
			stage: "live",
		},
	],
	...Arr.flatMap(INTEGRATIONS, integrationStates),
	// Repositories opening pull requests without review: the busiest ticked to review.
	[
		"github-choose-review",
		{
			integration: "github",
			list: CONNECT_SOURCES,
			statuses: { ...ALL_ABSENT, github: ok(GITHUB_STATUSES.reviewable) },
			stage: "choose",
		},
	],
]

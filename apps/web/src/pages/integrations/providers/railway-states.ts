/** Railway's card states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import { RailwayIntegrationStatus } from "@maple/domain/http"
import { Number as Num, Schema } from "effect"
import { FAILURE, RAILWAY_CONNECTED } from "../detail/piece-states"
import { ABSENT, INTEGRATIONS_NOW } from "../fixture-data"

const environment = (
	name: string,
	fields: Readonly<{ lastSyncedAt: number | null; lastError: string | null }>,
) => ({
	projectId: `proj_${name}`,
	projectName: "storefront",
	environmentId: `env_${name}`,
	environmentName: name,
	serviceCount: 4,
	enabled: true,
	...fields,
})

const withStatus = (fields: Partial<typeof RailwayIntegrationStatus.Encoded>) =>
	Schema.decodeSync(RailwayIntegrationStatus)({
		...Schema.encodeSync(RailwayIntegrationStatus)(RAILWAY_CONNECTED),
		...fields,
	})

/** Three environments: synced, failing, and waiting for a first sync. */
export const RAILWAY_ENVIRONMENTS = withStatus({
	environments: [
		environment("production", { lastSyncedAt: Num.subtract(INTEGRATIONS_NOW, 300_000), lastError: null }),
		environment("staging", { lastSyncedAt: null, lastError: "Railway answered 403 for this project" }),
		environment("preview", { lastSyncedAt: null, lastError: null }),
	],
})

export const RAILWAY_LAST_ERROR = withStatus({ lastError: "Railway's API timed out" })

export const RAILWAY_AUTH_FAILED = withStatus({
	authFailed: true,
	environments: [
		environment("production", { lastSyncedAt: Num.subtract(INTEGRATIONS_NOW, 300_000), lastError: null }),
	],
})

export const RAILWAY_TOKEN = "rw_live_0123456789abcdef"
export const RAILWAY_REFUSAL = "Railway rejected that token."

export type RailwayCase = Readonly<{
	/** The status answer; absent: still loading. */
	status?: Readonly<{ ok: RailwayIntegrationStatus }> | Readonly<{ failed: typeof FAILURE }>
	/** Update credential opened. */
	isRotating?: boolean
	/** A valid token typed, or one too short. */
	typed?: "valid" | "short"
	/** The typed token sent, or sent and refused. */
	submit?: "pending" | "refused"
	isSyncing?: boolean
	dialog?: "open" | "pending"
}>

export const RAILWAY_STATES: ReadonlyArray<readonly [string, RailwayCase]> = [
	["loading", {}],
	["failed", { status: { failed: FAILURE } }],
	["not-connected", { status: { ok: ABSENT.railway } }],
	["connected", { status: { ok: RAILWAY_CONNECTED } }],
	["environments", { status: { ok: RAILWAY_ENVIRONMENTS } }],
	["last-error", { status: { ok: RAILWAY_LAST_ERROR } }],
	["auth-failed", { status: { ok: RAILWAY_AUTH_FAILED } }],
	["auth-failed-typed", { status: { ok: RAILWAY_AUTH_FAILED }, typed: "valid" }],
	["rotating", { status: { ok: RAILWAY_CONNECTED }, isRotating: true }],
	["rotating-short", { status: { ok: RAILWAY_CONNECTED }, isRotating: true, typed: "short" }],
	[
		"submitting",
		{ status: { ok: RAILWAY_CONNECTED }, isRotating: true, typed: "valid", submit: "pending" },
	],
	["refused", { status: { ok: RAILWAY_CONNECTED }, isRotating: true, typed: "valid", submit: "refused" }],
	["syncing", { status: { ok: RAILWAY_CONNECTED }, isSyncing: true }],
	["disconnect-open", { status: { ok: RAILWAY_CONNECTED }, dialog: "open" }],
	["disconnect-pending", { status: { ok: RAILWAY_CONNECTED }, dialog: "pending" }],
]

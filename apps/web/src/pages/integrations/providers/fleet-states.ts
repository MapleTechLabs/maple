/** Fleet's card states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import type * as Policy from "@maple/domain/policy"
import { FleetIntegrationStatus } from "@maple/domain/http"
import { Number as Num, Schema } from "effect"
import { FAILURE, MEMBER } from "../detail/piece-states"
import { ABSENT, INTEGRATIONS_NOW } from "../fixture-data"

const fleet = (fields: Partial<typeof FleetIntegrationStatus.Encoded>) =>
	Schema.decodeSync(FleetIntegrationStatus)({
		...Schema.encodeSync(FleetIntegrationStatus)(ABSENT.fleet),
		...fields,
	})

export const FLEET_CONNECTED = fleet({
	connected: true,
	baseUrl: "https://fleet.acme.dev",
	organizationName: "Acme",
	apiUserName: "Maple",
	apiUserRole: "observer",
	serverVersion: "4.62.1",
	licenseTier: "premium",
	connectedAt: Num.subtract(INTEGRATIONS_NOW, 86_400_000),
	lastSyncedAt: Num.subtract(INTEGRATIONS_NOW, 120_000),
})

export const FLEET_WAITING = fleet({
	connected: true,
	baseUrl: "https://fleet.acme.dev",
	apiUserRole: null,
	connectedAt: Num.subtract(INTEGRATIONS_NOW, 60_000),
})

export const FLEET_AUTH_FAILED = fleet({
	...Schema.encodeSync(FleetIntegrationStatus)(FLEET_CONNECTED),
	authFailed: true,
})
export const FLEET_FAILING = fleet({
	...Schema.encodeSync(FleetIntegrationStatus)(FLEET_CONNECTED),
	lastError: "Fleet answered 502 Bad Gateway",
})
export const FLEET_ADMIN_ROLE = fleet({
	...Schema.encodeSync(FleetIntegrationStatus)(FLEET_CONNECTED),
	apiUserRole: "admin",
	licenseTier: "free",
})

export const FLEET_URL = "https://fleet.acme.dev"
export const FLEET_TOKEN = "fleet-token-0123456789"
export const FLEET_ERROR = "Fleet rejected that token."

export type FleetCase = Readonly<{
	status?: Readonly<{ ok: FleetIntegrationStatus }> | Readonly<{ failed: typeof FAILURE }>
	grants?: ReadonlyArray<Policy.Permission>
	dialog?: "open"
	/** The form typed in: the URL alone, or both fields (a valid request). */
	typed?: "url" | "both"
	/** After typing both: submitted, or the server's refusal. */
	submit?: "pending" | "failed"
	/** Update token opened on a healthy connection. */
	isReplacing?: boolean
}>

export const FLEET_STATES: ReadonlyArray<readonly [string, FleetCase]> = [
	["loading", {}],
	["failed", { status: { failed: FAILURE } }],
	["not-connected", { status: { ok: ABSENT.fleet } }],
	["not-connected-member", { status: { ok: ABSENT.fleet }, grants: MEMBER }],
	["typed-url", { status: { ok: ABSENT.fleet }, typed: "url" }],
	["typed", { status: { ok: ABSENT.fleet }, typed: "both" }],
	["submitting", { status: { ok: ABSENT.fleet }, typed: "both", submit: "pending" }],
	["refused", { status: { ok: ABSENT.fleet }, typed: "both", submit: "failed" }],
	["connected", { status: { ok: FLEET_CONNECTED } }],
	["connected-member", { status: { ok: FLEET_CONNECTED }, grants: MEMBER }],
	["waiting", { status: { ok: FLEET_WAITING } }],
	["auth-failed", { status: { ok: FLEET_AUTH_FAILED } }],
	["auth-failed-member", { status: { ok: FLEET_AUTH_FAILED }, grants: MEMBER }],
	["failing", { status: { ok: FLEET_FAILING } }],
	["admin-role", { status: { ok: FLEET_ADMIN_ROLE } }],
	["replacing", { status: { ok: FLEET_CONNECTED }, isReplacing: true }],
	["disconnect-open", { status: { ok: FLEET_CONNECTED }, dialog: "open" }],
]

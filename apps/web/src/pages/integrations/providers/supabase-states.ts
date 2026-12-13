/** Supabase's card states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import * as Policy from "@maple/domain/policy"
import { SupabaseIntegrationStatus } from "@maple/domain/http"
import { SupabaseProjectRef } from "@maple/primitives"
import { Number as Num, Array as Arr, Schema } from "effect"
import { SupabaseProjectRow } from "../../infra-integrations/model/supabase/model"
import { FAILURE, MEMBER } from "../detail/piece-states"
import { ABSENT, INTEGRATIONS_NOW } from "../fixture-data"

const project = (
	ref: string,
	name: string,
	fields: Partial<{
		status: string
		metricsEnabled: boolean
		logsEnabled: boolean
		logsLastPolledAt: number | null
		logsError: string | null
		logDrainEnabled: boolean
		logDrainError: string | null
		logDrains: ReadonlyArray<{ toMaple: boolean; managedByMaple: boolean; name: string }>
	}>,
) => ({
	ref,
	name,
	region: "eu-central-1",
	status: fields.status ?? "ACTIVE_HEALTHY",
	metricsEnabled: fields.metricsEnabled ?? true,
	logDrainEnabled: fields.logDrainEnabled ?? false,
	logDrainError: fields.logDrainError ?? null,
	logDrainSourceId: null,
	logDrains: Arr.map(fields.logDrains ?? [], (drain, index) => ({
		id: `drain_${index}`,
		name: drain.name,
		backendType: "otlp",
		destination: null,
		toMaple: drain.toMaple,
		managedByMaple: drain.managedByMaple,
	})),
	logDrainsCheckedAt: null,
	logsEnabled: fields.logsEnabled ?? false,
	logsLastPolledAt: fields.logsLastPolledAt ?? null,
	logsError: fields.logsError ?? null,
	lastSeenAt: Num.subtract(INTEGRATIONS_NOW, 3_600_000),
})

export const STOREFRONT_REF = Schema.decodeSync(SupabaseProjectRef)("abcdefghijklmnopqrst")

const PROJECTS = [
	project(STOREFRONT_REF, "storefront", {
		logsEnabled: true,
		logsLastPolledAt: Num.subtract(INTEGRATIONS_NOW, 60_000),
	}),
	project("bcdefghijklmnopqrstu", "analytics", {
		logDrainEnabled: true,
		logDrains: [{ name: "maple", toMaple: true, managedByMaple: true }],
	}),
	project("cdefghijklmnopqrstuv", "archive", { status: "INACTIVE", metricsEnabled: false }),
	project("defghijklmnopqrstuvw", "billing", {
		status: "COMING_UP",
		logsEnabled: true,
		logsError: "Supabase answered 429",
		logDrains: [{ name: "otel-out", toMaple: true, managedByMaple: false }],
	}),
]

const connected = (fields: Partial<typeof SupabaseIntegrationStatus.Encoded>) =>
	Schema.decodeSync(SupabaseIntegrationStatus)({
		...Schema.encodeSync(SupabaseIntegrationStatus)(ABSENT.supabase),
		connected: true,
		organization: { id: "org_1", slug: "acme", name: "Acme" },
		connectedAt: Num.subtract(INTEGRATIONS_NOW, 86_400_000),
		lastDiscoveryAt: Num.subtract(INTEGRATIONS_NOW, 600_000),
		projects: PROJECTS,
		...fields,
	})

export const SUPABASE_CONNECTED = connected({})
export const SUPABASE_EMPTY = connected({ projects: [] })
export const SUPABASE_REVOKED = connected({ revoked: true })
export const SUPABASE_DISCOVERY_ERROR = connected({ lastDiscoveryError: "Supabase's API timed out" })
export const SUPABASE_NOT_CONFIGURED = Schema.decodeSync(SupabaseIntegrationStatus)({
	...Schema.encodeSync(SupabaseIntegrationStatus)(ABSENT.supabase),
	configured: false,
})

const row = (projectRef: string, fields: Partial<SupabaseProjectRow>): SupabaseProjectRow =>
	Schema.decodeSync(SupabaseProjectRow)({
		projectRef,
		cpuAvg: 0.2,
		cpuMax: 0.4,
		memoryAvg: 0.3,
		memoryMax: 0.5,
		memoryTotal: 1_000_000_000,
		diskUsedMax: 0.2,
		diskSize: 8_000_000_000,
		dbSize: 500_000_000,
		connectionsAvg: 10,
		connectionsMax: 20,
		maxConnections: 100,
		requests: 400,
		requestsPerMinute: 7,
		errors5xx: 0,
		issueCount: 0,
		lastSeen: "2026-11-08 11:59:30",
		...fields,
	})

export const SUPABASE_ROWS: ReadonlyArray<SupabaseProjectRow> = [
	row(STOREFRONT_REF, {}),
	row("bcdefghijklmnopqrstu", { cpuMax: 0.95 }),
]

export type SupabaseCase = Readonly<{
	/** The status answer; absent: still loading. */
	status?: Readonly<{ ok: SupabaseIntegrationStatus }> | Readonly<{ failed: typeof FAILURE }>
	/** The last hour's metrics rows; absent: still loading. */
	metrics?: Readonly<{ ok: ReadonlyArray<SupabaseProjectRow> }> | Readonly<{ failed: typeof FAILURE }>
	grants?: ReadonlyArray<Policy.Permission>
	isStarting?: boolean
	isSyncing?: boolean
	/** Storefront's Metrics switch turned off and saving, or the Logs feature flipped and saving. */
	saving?: "switch" | "feature"
	dialog?: "open" | "pending"
}>

export const SUPABASE_STATES: ReadonlyArray<readonly [string, SupabaseCase]> = [
	["loading", {}],
	["failed", { status: { failed: FAILURE } }],
	["not-configured", { status: { ok: SUPABASE_NOT_CONFIGURED } }],
	["not-connected", { status: { ok: ABSENT.supabase } }],
	["empty", { status: { ok: SUPABASE_EMPTY }, metrics: { ok: [] } }],
	["checking", { status: { ok: SUPABASE_CONNECTED } }],
	["projects", { status: { ok: SUPABASE_CONNECTED }, metrics: { ok: SUPABASE_ROWS } }],
	["metrics-failed", { status: { ok: SUPABASE_CONNECTED }, metrics: { failed: FAILURE } }],
	["member", { status: { ok: SUPABASE_CONNECTED }, metrics: { ok: SUPABASE_ROWS }, grants: MEMBER }],
	["revoked", { status: { ok: SUPABASE_REVOKED }, metrics: { ok: SUPABASE_ROWS } }],
	["reconnecting", { status: { ok: SUPABASE_REVOKED }, metrics: { ok: SUPABASE_ROWS }, isStarting: true }],
	["discovery-error", { status: { ok: SUPABASE_DISCOVERY_ERROR }, metrics: { ok: SUPABASE_ROWS } }],
	["syncing", { status: { ok: SUPABASE_CONNECTED }, metrics: { ok: SUPABASE_ROWS }, isSyncing: true }],
	[
		"switch-saving",
		{ status: { ok: SUPABASE_CONNECTED }, metrics: { ok: SUPABASE_ROWS }, saving: "switch" },
	],
	[
		"feature-saving",
		{ status: { ok: SUPABASE_CONNECTED }, metrics: { ok: SUPABASE_ROWS }, saving: "feature" },
	],
	[
		"disconnect-open",
		{ status: { ok: SUPABASE_CONNECTED }, metrics: { ok: SUPABASE_ROWS }, dialog: "open" },
	],
	[
		"disconnect-pending",
		{ status: { ok: SUPABASE_CONNECTED }, metrics: { ok: SUPABASE_ROWS }, dialog: "pending" },
	],
]

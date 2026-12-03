/** The Data platform tab's fixtures: a connected cluster, its schema diff, an apply run and the totals. */
import {
	BillingCustomer,
	OrgClickHouseApplySchemaStatus,
	OrgClickHouseSchemaDiffResponse,
	OrgClickHouseSettingsResponse,
} from "@maple/domain/http"
import { Schema } from "effect"

/** An org holding the bring-your-own-cloud add-on: the tab is open to it. */
export const byocCustomer = () =>
	new BillingCustomer({
		id: "org_parity",
		subscriptions: [],
		flags: {
			bringyourowncloud: {
				id: "flag_1",
				planId: null,
				expiresAt: null,
				featureId: "bringyourowncloud",
			},
		},
	})

type SettingsOptions = Readonly<{ configured?: boolean; failing?: boolean }>

export const clickHouseSettings = (options: SettingsOptions = {}) =>
	Schema.decodeSync(OrgClickHouseSettingsResponse)(
		(options.configured ?? true)
			? {
					configured: true,
					chUrl: "https://ch.acme.test:8443",
					chUser: "maple_writer",
					chDatabase: "maple",
					syncStatus: options.failing === true ? "error" : "connected",
					lastSyncAt: "2026-11-20T11:56:00.000Z",
					lastSyncError: options.failing === true ? "Code: 516. Authentication failed" : null,
					schemaVersion: "3f9a1c2b7d4e5f60718293a4",
				}
			: {
					configured: false,
					chUrl: null,
					chUser: null,
					chDatabase: null,
					syncStatus: null,
					lastSyncAt: null,
					lastSyncError: null,
					schemaVersion: null,
				},
	)

export const schemaDiff = (inSync = false) =>
	Schema.decodeSync(OrgClickHouseSchemaDiffResponse)({
		expectedSchemaVersion: "3f9a1c2b7d4e5f60718293a4",
		appliedSchemaVersion: inSync ? "3f9a1c2b7d4e5f60718293a4" : "1a2b3c4d5e6f708192a3b4c5",
		entries: inSync
			? [
					{ status: "up_to_date", name: "logs", kind: "table" },
					{ status: "up_to_date", name: "traces", kind: "table" },
				]
			: [
					{ status: "missing", name: "errors_by_service_60s", kind: "table" },
					{
						status: "drifted",
						name: "traces",
						kind: "table",
						columnDrifts: [
							{ kind: "missing", column: "SampleRate", expectedType: "Float64" },
							{
								kind: "type_mismatch",
								column: "Duration",
								expectedType: "UInt64",
								actualType: "Int64",
							},
						],
					},
					{
						status: "wrong_kind",
						name: "errors_by_service_60s_mv",
						kind: "materialized_view",
						actualKind: "table",
					},
					{ status: "up_to_date", name: "logs", kind: "table" },
					{ status: "up_to_date", name: "metrics_sum", kind: "table" },
				],
	})

type StatusOptions = Readonly<{ status?: "running" | "succeeded" | "failed"; skipped?: boolean }>

export const applyStatus = (options: StatusOptions = {}) =>
	Schema.decodeSync(OrgClickHouseApplySchemaStatus)({
		status: options.status ?? "succeeded",
		phase: options.status === "running" ? "Running migrations" : null,
		currentMigration: options.status === "running" ? 42 : null,
		stepsTotal: options.status === "running" ? 6 : null,
		stepsDone: options.status === "running" ? 2 : null,
		appliedVersions: [],
		skipped:
			options.skipped === true
				? [{ id: "errors_by_service_60s_mv", reason: "a table holds the name" }]
				: [],
		errorMessage: options.status === "failed" ? "Code: 60. Table maple.traces does not exist" : null,
		startedAt: null,
		finishedAt: null,
	})

export const usageTotals = () => ({
	logs: 1_284_000,
	traces: 3_912_400,
	metrics: 640_200,
	dataSize: 52_400_000_000,
})

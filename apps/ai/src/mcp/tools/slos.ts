/**
 * SLOs: a target share of good entry-point spans for one service over a rolling window, with a
 * hidden burn-rate alert rule. Anyone may read them; writes need `alerts:manage`, like the REST routes.
 */
import { Effect, Order, Result, Schema, Array as Arr, Option } from "effect"
import { type SloConfigRow, type SloListRow } from "@maple/mcp-outputs"
import type { AlertDestinationId } from "@maple/primitives"
import * as Policy from "@maple/domain/policy"
import { SlosService } from "@maple/backend-alerting/slos/SlosService"
import { McpInvalidInputError, McpUnavailableError, type McpToolRegistrar } from "./types"
import { CurrentMcpTenant } from "../tenant"
import { warehouseReadToMcpHandlers } from "../lib/map-warehouse-error"
import * as P from "../lib/params"
import { doc, type NextCall } from "../lib/tool-doc"
import {
	buildSli,
	burn,
	anyTierHolding,
	BURN_TIER_TEXT,
	burningTier,
	decodeWindowDays,
	percent,
	resolveSlo,
	SLI_KINDS,
	sliSummary,
	toMcpSloError,
	toSloConfigRow,
	toSloStatusRow,
	windowLabel,
	worstWindow,
} from "../lib/slos"

/** The family every SLO write runs under. */
const TOOL = "manage_slo"

const canManage = (tool: string) =>
	Effect.gen(function* () {
		const tenant = yield* CurrentMcpTenant
		yield* Policy.check(
			tenant.permissions,
			"slos:manage",
			(denial) =>
				new McpUnavailableError({
					message: `${tool} changes the organization's SLOs and their burn-rate alerts. ${denial.message}`,
					capability: "org_admin",
				}),
		)
		return tenant
	})

const decodeDestinations = (raw: ReadonlyArray<string> | undefined, parameter: string) =>
	raw === undefined
		? Effect.undefined
		: Effect.forEach(raw, P.decodeResourceId("alertDestination", parameter))

/** The alerting fields a caller sent; undefined when none. */
const alertingInput = Effect.fnUntraced(function* (params: {
	readonly alerting_enabled?: boolean | undefined
	readonly critical_destination_ids?: ReadonlyArray<string> | undefined
	readonly warning_destination_ids?: ReadonlyArray<string> | undefined
}) {
	const critical: ReadonlyArray<AlertDestinationId> | undefined = yield* decodeDestinations(
		params.critical_destination_ids,
		"critical_destination_ids",
	)
	const warning: ReadonlyArray<AlertDestinationId> | undefined = yield* decodeDestinations(
		params.warning_destination_ids,
		"warning_destination_ids",
	)
	if (params.alerting_enabled === undefined && critical === undefined && warning === undefined) {
		return undefined
	}
	return {
		...Option.match(Option.fromUndefinedOr(params.alerting_enabled), {
			onNone: () => undefined,
			onSome: (alerting_enabled) => ({ enabled: alerting_enabled }),
		}),
		...Option.match(Option.fromUndefinedOr(critical), {
			onNone: () => undefined,
			onSome: (critical) => ({ criticalDestinationIds: critical }),
		}),
		...Option.match(Option.fromUndefinedOr(warning), {
			onNone: () => undefined,
			onSome: (warning) => ({ warningDestinationIds: warning }),
		}),
	}
})

const destinationsCell = (ids: ReadonlyArray<string>) => (ids.length === 0 ? "none" : Arr.join(ids, ", "))

const configFields = (row: typeof SloConfigRow.Type) =>
	doc.fields([
		["Name", row.name],
		["Id", row.id],
		["Service", row.serviceName],
		["Environments", row.environments.length === 0 ? "all" : Arr.join(row.environments, ", ")],
		["SLI", sliSummary(row)],
		["Target", `${row.targetPercent}% over ${row.windowDays} days`],
		["Description", row.description ?? undefined],
		["Burn alerts", row.alerting.enabled ? "on" : "off"],
		["Critical notifies", destinationsCell(row.alerting.criticalDestinationIds)],
		["Warning notifies", destinationsCell(row.alerting.warningDestinationIds)],
		["Alert rule", row.alerting.alertRuleId ?? "none"],
	])

const ruleNext = (row: typeof SloConfigRow.Type): ReadonlyArray<NextCall> =>
	row.alerting.alertRuleId === null
		? []
		: [
				doc.next(
					"get_incident_timeline",
					{ rule_id: row.alerting.alertRuleId },
					`the burn-rate incidents of "${row.name}"`,
				),
			]

const renderMutation = (title: string, row: typeof SloConfigRow.Type) => ({
	title,
	notices: row.alerting.enabled
		? []
		: [
				"Burn-rate alerts are off: nothing pages. manage_slo action=update alerting_enabled=true turns them on.",
			],
	blocks: [configFields(row), doc.text(BURN_TIER_TEXT)],
	next: [doc.next("inspect_slo", { slo: row.name }, `where "${row.name}" stands now`)],
})

const BURNING_ORDER = { critical: 0, warning: 1 } as const
const rank = (row: typeof SloListRow.Type) => (row.burning === null ? 2 : BURNING_ORDER[row.burning])
/** Breaching tiers first (critical, then warning), then the least budget left. */
const LIST_ORDER = Order.combine(
	Order.mapInput(Order.Number, rank),
	Order.mapInput(
		Order.Number,
		(row: typeof SloListRow.Type) => row.budgetRemaining ?? Number.POSITIVE_INFINITY,
	),
)

const sloParameters = {
	description: P.optionalText("What the SLO promises, for people reading it"),
	environments: P.optionalList(
		"Deployment environments whose spans count (e.g. production). Omit or [] for every environment",
	),
	threshold_ms: P.optionalNumber(
		"latency SLI only: a span is good when faster than this, one of 50, 100, 250, 500, 1000, 2500, 5000, 10000",
	),
	window_days: P.optionalNumber("Rolling window the error budget covers: 7, 28 or 30 days (default 30)"),
	alerting_enabled: P.optionalFlag("Whether the SLO's burn-rate alert fires (default true)"),
	critical_destination_ids: P.optionalResourceIdList(
		"alertDestination",
		"Alert destinations paged by the critical (fast burn) tier; list_alert_destinations lists them",
	),
	warning_destination_ids: P.optionalResourceIdList(
		"alertDestination",
		"Alert destinations ticketed by the warning (slow burn) tier; a critical incident notifies them too",
	),
} as const

export function registerSloTools(server: McpToolRegistrar) {
	server.define({
		name: "list_slos",
		title: "List SLOs",
		description:
			"Every SLO with its current SLI, error budget left and the worst burn rate over the 5m, 30m, 1h, 2h, 6h and 24h windows. SLOs whose burn-rate alert tier is breaching come first (critical, then warning), then the least budget left. inspect_slo shows one SLO's windows and alerting.",
		parameters: Schema.Struct({
			service: P.service("Only SLOs on this service (exact `service.name`)"),
		}),
		aliases: P.SERVICE_ALIASES,
		hints: { readOnly: true, destructive: false, idempotent: true },
		permission: "telemetry:read",
		scopeFamily: "slos",
		phrases: ["Checking SLOs"],
		handler: Effect.fn("McpTool.listSlos")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const service = yield* SlosService
			const slos = yield* service.list(tenant.orgId).pipe(Effect.mapError(toMcpSloError("list_slos")))
			const shown = Arr.filter(
				slos,
				(slo) => params.service === undefined || slo.serviceName === params.service,
			)
			// One batched read for every SLO; if it fails, the list still shows each SLO's config.
			const statuses = yield* service.statuses(tenant).pipe(
				Effect.map((read) => new Map(Arr.map(read, (row) => [row.slo.id, row.status] as const))),
				Effect.tapError((error) =>
					Effect.andThen(
						Effect.annotateCurrentSpan({ "maple.slo.status_error": error._tag }),
						Effect.logWarning("list_slos could not read SLO statuses", error.message),
					),
				),
				Effect.result,
			)
			const rows = Arr.map(shown, (slo): typeof SloListRow.Type => {
				const status = Result.isSuccess(statuses) ? statuses.success.get(slo.id) : undefined
				if (status === undefined) {
					return {
						...toSloConfigRow(slo),
						sli: null,
						budgetRemaining: null,
						worstBurnRate: null,
						worstBurnWindow: null,
						burning: null,
						holding: false,
						// The model gets what to do next; the raw error is in the log and on the span.
						statusError: Result.isFailure(statuses)
							? "The status read failed; inspect_slo reads one SLO's status on its own"
							: "No status read",
					}
				}
				const worst = worstWindow(status.burnWindows)
				return {
					...toSloConfigRow(slo),
					sli: status.sli,
					budgetRemaining: status.budgetRemaining,
					worstBurnRate: worst?.burnRate ?? null,
					worstBurnWindow: worst === undefined ? null : windowLabel(worst.windowMinutes),
					burning: burningTier(status.burnWindows, slo.targetPercent),
					holding: anyTierHolding(status.burnWindows, slo.targetPercent),
					statusError: null,
				}
			})
			const sorted = Arr.sort(rows, LIST_ORDER)
			yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "result.rowCount": sorted.length })
			return {
				slos: sorted,
				total: sorted.length,
				...Option.match(Option.fromUndefinedOr(params.service), {
					onNone: () => undefined,
					onSome: (service) => ({ serviceFilter: service }),
				}),
			}
		}),
		render: (output) => ({
			title: "SLOs",
			scope: [["Service", output.serviceFilter]],
			notices: Arr.map(
				Arr.filter(output.slos, (row) => row.statusError !== null),
				(row) => `Could not read the status of "${row.name}": ${row.statusError ?? ""}`,
			),
			...(output.slos.length === 0
				? {
						empty: {
							message:
								output.serviceFilter === undefined
									? "This organization has no SLOs."
									: "No SLO is set on this service.",
							hints: ["manage_slo action=create adds one (org admins and engineers only)."],
						},
					}
				: undefined),
			blocks:
				output.slos.length === 0
					? []
					: [
							doc.table(
								[
									"Name",
									"Service",
									"SLI",
									"Target",
									"Current",
									"Budget left",
									"Worst burn",
									"Burning",
								],
								Arr.map(output.slos, (row) => [
									row.name,
									row.serviceName,
									sliSummary(row),
									`${row.targetPercent}% / ${row.windowDays}d`,
									percent(row.sli),
									percent(row.budgetRemaining, 1),
									row.worstBurnWindow === null
										? "-"
										: `${burn(row.worstBurnRate)} (${row.worstBurnWindow})`,
									row.burning ??
										(row.holding ? "holding (no events, or too few to judge)" : "-"),
								]),
							),
						],
			next: Arr.map(
				Arr.filter(output.slos, (row) => row.burning !== null || row.holding).slice(0, 3),
				(row) => doc.next("inspect_slo", { slo: row.name }, `the burn windows of "${row.name}"`),
			),
		}),
	})

	server.define({
		name: "inspect_slo",
		title: "Inspect SLO",
		description:
			"One SLO in full: its config (service, environments, SLI, target, window), where it stands now (total and good events, SLI, error budget left, the burn rate of each window from 5m to 24h and which alert tier breaches) and its burn-rate alerting (on or off, destinations per tier, alert rule id).",
		parameters: Schema.Struct({
			slo: P.text("The SLO's name or id (list_slos lists them)"),
		}),
		hints: { readOnly: true, destructive: false, idempotent: true },
		permission: "telemetry:read",
		scopeFamily: "slos",
		phrases: ["Inspecting an SLO"],
		handler: Effect.fn("McpTool.inspectSlo")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const service = yield* SlosService
			const slo = yield* resolveSlo("inspect_slo", tenant.orgId, params.slo)
			yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "maple.slo.id": slo.id })
			const status = yield* service.status(tenant, slo.id).pipe(
				Effect.catchTags({
					"@maple/http/errors/SloNotFoundError": (error) =>
						Effect.fail(toMcpSloError("inspect_slo")(error)),
					"@maple/http/errors/SloPersistenceError": (error) =>
						Effect.fail(toMcpSloError("inspect_slo")(error)),
				}),
				Effect.catchTags(warehouseReadToMcpHandlers("inspect_slo")),
			)
			return { slo: toSloConfigRow(slo), status: toSloStatusRow(status, slo.targetPercent) }
		}),
		render: (output) => {
			const breached = Arr.filter(output.status.tiers, (tier) => tier.breached)
			return {
				title: `SLO: ${output.slo.name}`,
				notices: [
					...Arr.map(
						breached,
						(tier) =>
							`The ${tier.severity} tier is breaching: ${tier.longWindow} and ${tier.shortWindow} both burn at ${tier.factor}x or more.`,
					),
					...Arr.map(
						Arr.filter(output.status.tiers, (tier) => tier.state === "hold"),
						(tier) => {
							const short = Arr.findFirst(
								output.status.burnWindows,
								(window) => window.window === tier.shortWindow,
							)
							const reason = Option.exists(short, (window) => window.total > 0)
								? `too few events or failures in the last ${tier.longWindow} to judge`
								: `no events in the last ${tier.shortWindow}`
							return `The ${tier.severity} tier is holding its state: ${reason}, so an open incident stays open.`
						},
					),
					...(output.status.budgetRemaining <= 0 ? ["The error budget is spent."] : []),
					...(output.status.total === 0
						? [`No entry-point spans from ${output.slo.serviceName} in the window yet.`]
						: []),
				],
				blocks: [
					configFields(output.slo),
					doc.fields([
						["As of", output.status.asOf],
						["Events", `${output.status.good} good of ${output.status.total}`],
						["SLI", percent(output.status.sli)],
						["Budget left", percent(output.status.budgetRemaining, 1)],
					]),
					doc.table(
						["Window", "Events", "Good", "Burn rate"],
						Arr.map(output.status.burnWindows, (window) => [
							window.window,
							String(window.total),
							String(window.good),
							burn(window.burnRate),
						]),
					),
					doc.table(
						["Tier", "Fires at", "Windows", "Breaching"],
						Arr.map(output.status.tiers, (tier) => [
							tier.severity,
							`${tier.factor}x`,
							`${tier.longWindow} and ${tier.shortWindow}`,
							tier.state === "breach" ? "yes" : tier.state === "hold" ? "holding" : "no",
						]),
					),
				],
				next: [
					...ruleNext(output.slo),
					doc.next(
						"diagnose_service",
						{
							service: output.slo.serviceName,
							// The tool reads one environment; an SLO over several is diagnosed across all.
							environment:
								output.slo.environments.length === 1 ? output.slo.environments[0] : undefined,
						},
						`what is wrong with ${output.slo.serviceName}`,
					),
				],
			}
		},
	})

	server
		.family({
			name: "manage_slo",
			title: "Manage SLO",
			description:
				"Create, change or delete an SLO: an availability or latency objective on one service's entry-point spans, with burn-rate alerts. Org admins and engineers only.",
			phrases: ["Managing an SLO"],
			scopeFamily: "slos",
		})
		.action("create", {
			description: `Define an SLO on one service's entry-point spans. sli=availability counts spans that are not errors as good; sli=latency counts spans faster than threshold_ms. target_percent is the good share to hold (50 to 99.999, e.g. 99.9) over window_days. ${BURN_TIER_TEXT}`,
			parameters: Schema.Struct({
				name: P.text("A label for the SLO, unique among the org's SLOs"),
				service: P.text("The service whose entry-point spans count (exact `service.name`)"),
				sli: P.oneOf(SLI_KINDS, "What makes a span good: not an error, or faster than threshold_ms"),
				target_percent: P.number("Target share of good spans in percent, 50 to 99.999 (e.g. 99.9)"),
				...sloParameters,
			}),
			aliases: P.SERVICE_ALIASES,
			hints: { readOnly: false, destructive: false, idempotent: false },
			permission: "slos:manage",
			handler: Effect.fn("McpTool.createSlo")(function* (params) {
				const tenant = yield* canManage(TOOL)
				const service = yield* SlosService
				const sli = yield* buildSli(params.sli, params.threshold_ms)
				const windowDays = yield* decodeWindowDays(params.window_days)
				const alerting = yield* alertingInput(params)
				const created = yield* service
					.create(tenant.orgId, {
						name: params.name,
						serviceName: params.service,
						sli,
						targetPercent: params.target_percent,
						...Option.match(Option.fromUndefinedOr(params.description), {
							onNone: () => undefined,
							onSome: (description) => ({ description }),
						}),
						...Option.match(Option.fromUndefinedOr(params.environments), {
							onNone: () => undefined,
							onSome: (environments) => ({ environments }),
						}),
						...Option.match(Option.fromUndefinedOr(windowDays), {
							onNone: () => undefined,
							onSome: (windowDays) => ({ windowDays }),
						}),
						...Option.match(Option.fromUndefinedOr(alerting), {
							onNone: () => undefined,
							onSome: (alerting) => ({ alerting }),
						}),
						createdBy: tenant.userId,
					})
					.pipe(Effect.mapError(toMcpSloError(TOOL)))
				yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "maple.slo.id": created.id })
				return { action: "created" as const, slo: toSloConfigRow(created) }
			}),
			render: (output) => renderMutation("SLO created", output.slo),
		})
		.action("update", {
			description:
				"Change an SLO: its name, description, service, environments, SLI, target, window, or its burn-rate alerting (alerting_enabled, destinations per tier). Fields left out keep their value. Changing threshold_ms alone keeps a latency SLI.",
			parameters: Schema.Struct({
				slo: P.text("The SLO's name or id (list_slos lists them)"),
				name: P.optionalText("A new name"),
				service: P.service("A new service (exact `service.name`)"),
				sli: P.optionalOneOf(SLI_KINDS, "A new SLI: not an error, or faster than threshold_ms"),
				target_percent: P.optionalNumber("A new target share of good spans in percent, 50 to 99.999"),
				...sloParameters,
				clear_description: P.optionalFlag("Remove the SLO's description"),
			}),
			aliases: P.SERVICE_ALIASES,
			hints: { readOnly: false, destructive: false, idempotent: true },
			permission: "slos:manage",
			handler: Effect.fn("McpTool.updateSlo")(function* (params) {
				const tenant = yield* canManage(TOOL)
				const service = yield* SlosService
				const current = yield* resolveSlo(TOOL, tenant.orgId, params.slo)
				yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "maple.slo.id": current.id })
				const sliKind =
					params.sli ?? (params.threshold_ms === undefined ? undefined : current.sli._tag)
				const sli = sliKind === undefined ? undefined : yield* buildSli(sliKind, params.threshold_ms)
				const windowDays = yield* decodeWindowDays(params.window_days)
				const alerting = yield* alertingInput(params)
				const updated = yield* service
					.update(tenant.orgId, current.id, {
						...Option.match(Option.fromUndefinedOr(params.name), {
							onNone: () => undefined,
							onSome: (name) => ({ name }),
						}),
						...(params.clear_description === true
							? { description: null }
							: Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(params.description), (description) => ({
										description,
									})),
								)),
						...Option.match(Option.fromUndefinedOr(params.service), {
							onNone: () => undefined,
							onSome: (service) => ({ serviceName: service }),
						}),
						...Option.match(Option.fromUndefinedOr(params.environments), {
							onNone: () => undefined,
							onSome: (environments) => ({ environments }),
						}),
						...Option.match(Option.fromUndefinedOr(sli), {
							onNone: () => undefined,
							onSome: (sli) => ({ sli }),
						}),
						...Option.match(Option.fromUndefinedOr(params.target_percent), {
							onNone: () => undefined,
							onSome: (target_percent) => ({ targetPercent: target_percent }),
						}),
						...Option.match(Option.fromUndefinedOr(windowDays), {
							onNone: () => undefined,
							onSome: (windowDays) => ({ windowDays }),
						}),
						...Option.match(Option.fromUndefinedOr(alerting), {
							onNone: () => undefined,
							onSome: (alerting) => ({ alerting }),
						}),
						updatedBy: tenant.userId,
					})
					.pipe(Effect.mapError(toMcpSloError(TOOL)))
				return { action: "updated" as const, slo: toSloConfigRow(updated) }
			}),
			render: (output) => renderMutation("SLO updated", output.slo),
		})
		.action("delete", {
			description:
				"Delete an SLO and its burn-rate alert rule. Irreversible; requires confirm=true. To silence it instead, action=update with alerting_enabled=false.",
			parameters: Schema.Struct({
				slo: P.text("The SLO's name or id"),
				confirm: P.flag("Must be true. There is no undo."),
			}),
			hints: { readOnly: false, destructive: true, idempotent: false },
			permission: "slos:manage",
			handler: Effect.fn("McpTool.deleteSlo")(function* (params) {
				// A member is refused before being asked to confirm, as create and update are.
				const tenant = yield* canManage(TOOL)
				if (params.confirm !== true) {
					return yield* new McpInvalidInputError({
						message: `Deletion not confirmed. Re-call manage_slo action=delete with confirm=true to delete "${params.slo}", or silence it with manage_slo action=update alerting_enabled=false.`,
						parameter: "confirm",
					})
				}
				const service = yield* SlosService
				const slo = yield* resolveSlo(TOOL, tenant.orgId, params.slo)
				yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "maple.slo.id": slo.id })
				yield* service.delete(tenant.orgId, slo.id).pipe(Effect.mapError(toMcpSloError(TOOL)))
				return { deleted: true, id: slo.id, name: slo.name }
			}),
			render: (output) => ({
				title: "SLO deleted",
				blocks: [doc.text(`Deleted "${output.name}" (${output.id}) and its burn-rate alert rule.`)],
				next: [doc.next("list_slos", {}, "the SLOs that remain")],
			}),
		})
}

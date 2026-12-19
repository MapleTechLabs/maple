import { Array as Arr, DateTime, Effect, Number as Num } from "effect"
import {
	InvestigationProbe,
	investigationLimits,
	CreateProbe,
	ProbeScope,
	StopProbe,
	VerifyProbe,
	type ProbeConfiguration,
} from "@maple/domain/http/probes"
import { decisionBlocker } from "./probe-decision"
import { compareCaptures, matchingCaptures } from "./probe-comparison"
import { ProbeService } from "@maple/backend/services/org/ProbeService"
import { CurrentMcpTenant } from "../tenant"
import { toMcpHttpError } from "../lib/map-http-error"
import { doc, type ToolDoc } from "../lib/tool-doc"
import * as Policy from "@maple/domain/policy"
import { CH, warehouseDateTime } from "@maple/query-engine"
import { WarehouseExecutor } from "@maple/query-engine/observability"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { McpInvalidInputError, McpAuthInvalidError, type McpToolRegistrar } from "./types"

const render = ({ service, environment, snapshot }: ProbeConfiguration): ToolDoc => ({
	title: snapshot.target === null ? "No Active Probe" : "Probe Configuration",
	scope: [
		["Service", service],
		["Environment", environment],
	],
	blocks: [
		doc.fields([["Revision", snapshot.revision]]),
		...(snapshot.target === null
			? []
			: [
					doc.fields([
						["Target", snapshot.target],
						["Parameter", snapshot.parameter],
						["Capture limit per process", snapshot.max_events],
						["Expires", DateTime.formatIso(DateTime.makeUnsafe(snapshot.expires_at_ms))],
					]),
					doc.text("Call verify_probe with this revision before reporting delivery."),
				]),
	],
	untrusted: true,
})

// The same read-only check runs before an approval card and again at execution.
// The SDK owns the mapping from a code target to its span, never the model.
const assess = Effect.fn("McpTool.assessProbe")(function* (input: InvestigationProbe) {
	const tenant = yield* CurrentMcpTenant
	if (!Policy.can(tenant.permissions, "telemetry:read") || tenant.chatMode !== "investigate")
		return yield* new McpAuthInvalidError({
			reason: "insufficient_permission",
			message: "Probe decisions require trace access in an investigation.",
		})
	const probes = yield* ProbeService
	const onError = toMcpHttpError("assess_probe")
	const inventory = yield* probes.listTargets(tenant.orgId, input).pipe(Effect.mapError(onError))
	if (
		inventory.truncated ||
		!Arr.some(
			inventory.targets,
			(pair) =>
				pair.target === input.target &&
				pair.parameter === input.parameter &&
				pair.span_name === input.span_name &&
				pair.bound_instances > 0,
		)
	)
		return {
			eligible: false,
			reason: "No recent SDK inventory confirms this target, parameter and operation across the reporting processes.",
		}
	const config = yield* probes.get(tenant.orgId, input).pipe(Effect.mapError(onError))
	if (config.snapshot.target !== null)
		return { eligible: false, reason: "A probe is already active for this service and environment." }
	const now = yield* DateTime.now
	const rows = yield* withTenantExecutor(
		Effect.gen(function* () {
			const executor = yield* WarehouseExecutor
			const query = CH.compile(CH.probeBasisQuery(input), {
				orgId: executor.orgId,
				startTime: warehouseDateTime(Num.subtract(now.epochMilliseconds, 86_400_000)),
				endTime: warehouseDateTime(Num.sum(now.epochMilliseconds, 1000)),
			})
			return yield* executor.compiledQuery(query, { profile: "aggregation", context: "probeBasis" })
		}),
	).pipe(Effect.catchTags(warehouseToMcpHandlers("assess_probe")))
	const reason = decisionBlocker(input, rows)
	return {
		eligible: reason === undefined,
		reason: reason ?? "The cited evidence supports requesting an observation.",
	}
})

export function registerProbeTools(server: McpToolRegistrar) {
	server.define({
		name: "list_probe_targets",
		title: "List Probe Targets",
		description:
			"Discover approved target and parameter pairs reported by SDKs in the last three minutes for a service and environment. Prefer a pair bound in a running process. Reports come from deployment key holders. Instance IDs and bindings are self-reported. Reporting is optional. Verify delivery separately.",
		parameters: ProbeScope,
		hints: { readOnly: true },
		permission: "probes:read",
		scopeFamily: "probes",
		phrases: ["Discovering available probe targets"],
		untrustedOutput: true,
		handler: Effect.fn("McpTool.listProbeTargets")(function* (input) {
			const tenant = yield* CurrentMcpTenant
			const probes = yield* ProbeService
			return yield* probes
				.listTargets(tenant.orgId, input)
				.pipe(Effect.mapError(toMcpHttpError("list_probe_targets")))
		}),
		render: (result) => ({
			title: "Probe Targets",
			scope: [
				["Service", result.service],
				["Environment", result.environment],
			],
			untrusted: true,
			blocks: [
				doc.fields([["Reported instance IDs in the last 3 minutes", result.instances]]),
				doc.text(
					"A deployment credential authenticates the report. Process identities and bindings are self-reported.",
				),
				result.targets.length > 0
					? doc.table(
							["Target", "Parameter", "Span operation", "Configured", "Bound"],
							Arr.map(result.targets, (entry) => [
								entry.target,
								entry.parameter,
								entry.span_name ?? "Manual only",
								String(entry.configured_instances),
								String(entry.bound_instances),
							]),
						)
					: doc.text(
							"No recent targets. Check the SDK allowlist, reporting setting and key scopes.",
						),
				...(result.truncated
					? [doc.text("Partial inventory. Counts cover only the processes shown.")]
					: []),
			],
		}),
	})
	server.define({
		name: "verify_probe",
		title: "Verify Probe Delivery",
		description:
			"Check an activation revision from create_probe for a matching event in stored traces, even after stop or expiry. Requires probe and telemetry read access. Only delivered proves that a capture reached Maple. Retry after traffic and export delay. Returns trace and span IDs without captured values. With comparison, wait for a pair of distinct traces with the same root operation. A single delivered event is incomplete.",
		parameters: VerifyProbe,
		hints: { readOnly: true },
		permission: "probes:read",
		scopeFamily: ["probes", "traces"],
		phrases: ["Checking stored traces for probe delivery"],
		untrustedOutput: true,
		handler: Effect.fn("McpTool.verifyProbe")(function* (input) {
			const tenant = yield* CurrentMcpTenant
			if (!Policy.can(tenant.permissions, "telemetry:read"))
				return yield* new McpAuthInvalidError({
					reason: "insufficient_permission",
					message: Policy.denialFor("telemetry:read").message,
				})
			const probes = yield* ProbeService
			const { start, end, ...state } = yield* probes
				.verification(tenant.orgId, input)
				.pipe(Effect.mapError(toMcpHttpError("verify_probe")))
			const { event, pair } = yield* withTenantExecutor(
				Effect.gen(function* () {
					const executor = yield* WarehouseExecutor
					// Timestamp is span start. Include spans already open for up to 15 minutes.
					const options = { ...input, ...state, start, end }
					const params = {
						orgId: executor.orgId,
						startTime: warehouseDateTime(Num.subtract(start, 900_000)),
						endTime: warehouseDateTime(Num.sum(end, 1000)),
					}
					const settings = { profile: "aggregation", context: "probeDelivery" } as const
					const rootsFor = (ids: ReadonlyArray<string>) =>
						executor.compiledQuery(CH.compile(CH.probeRootsQuery(options, ids), params), settings)
					if (!input.comparison) {
						const events = yield* executor.compiledQuery(
							CH.compile(CH.probeDeliveryQuery(options), params),
							settings,
						)
						if (!state.root_operation || events.length === 0)
							return { event: events[0], pair: undefined }
						const roots = yield* rootsFor(Arr.dedupe(Arr.map(events, (row) => row.trace_id)))
						return {
							event: matchingCaptures(events, roots, state.root_operation)[0],
							pair: undefined,
						}
					}
					const samples = yield* executor.compiledQuery(
						CH.compile(CH.probeSamplesQuery(options), params),
						settings,
					)
					const ids = Arr.dedupe(Arr.map(samples, (row) => row.trace_id))
					if (ids.length === 0) return { event: undefined, pair: undefined }
					const roots = yield* rootsFor(ids)
					const eligible = state.root_operation
						? matchingCaptures(samples, roots, state.root_operation)
						: samples
					const pair = compareCaptures(input.comparison, eligible, roots)
					return { event: pair?.affected ?? eligible[0], pair }
				}),
			).pipe(Effect.catchTags(warehouseToMcpHandlers("verify_probe")))
			const status = event
				? "delivered"
				: !state.active
					? "ended_without_evidence"
					: state.reporting_instances === 0
						? "awaiting_sdk"
						: state.bound_instances === 0
							? "unbound"
							: "waiting_for_event"
			return {
				...input,
				...state,
				status,
				trace_id: event?.trace_id ?? null,
				span_id: event?.span_id ?? null,
				...(pair ? { pair } : undefined),
			} as const
		}),
		render: (result) => ({
			title: "Probe Delivery",
			scope: [
				["Service", result.service],
				["Environment", result.environment],
			],
			untrusted: true,
			blocks: [
				doc.fields([
					["Revision", result.revision],
					["Target", result.target],
					["Parameter", result.parameter],
					["Status", result.status],
					["Active", result.active ? "yes" : "no"],
					["Processes reporting this revision", result.reporting_instances],
					["Bound", result.bound_instances],
					[result.pair ? "Affected trace" : "Trace ID", result.trace_id ?? undefined],
					[result.pair ? "Affected span" : "Span ID", result.span_id ?? undefined],
					[
						"Affected root",
						result.pair
							? `${result.pair.affected.root_status}, ${result.pair.affected.root_duration_ms} ms`
							: undefined,
					],
					["Reference trace", result.pair?.reference.trace_id],
					["Reference span", result.pair?.reference.span_id],
					[
						"Reference root",
						result.pair
							? `${result.pair.reference.root_status}, ${result.pair.reference.root_duration_ms} ms`
							: undefined,
					],
					[
						"Compared argument",
						result.pair
							? result.pair.argument_equal
								? "Same stored value"
								: "Different stored values"
							: undefined,
					],
				]),
				...(result.comparison && !result.pair
					? [doc.text("No comparable pair yet. One sample cannot establish a difference.")]
					: []),
				...(result.truncated ? [doc.text("Process counts are partial.")] : []),
				...(result.trace_id
					? []
					: [
							doc.text(
								"No matching stored event yet. Check sampling, traffic, resource labels and export delay. SDK reports are optional.",
							),
						]),
			],
		}),
	})
	server.define({
		name: "get_probe",
		title: "Get Probe",
		description:
			"Read the current temporary probe configuration for one service and environment, including the revision for stop_probe. This does not verify SDK delivery.",
		parameters: ProbeScope,
		hints: { readOnly: true },
		permission: "probes:read",
		scopeFamily: "probes",
		phrases: ["Checking probe configuration"],
		untrustedOutput: true,
		handler: Effect.fn("McpTool.getProbe")(function* (input) {
			const tenant = yield* CurrentMcpTenant
			const probes = yield* ProbeService
			return yield* probes.get(tenant.orgId, input).pipe(Effect.mapError(toMcpHttpError("get_probe")))
		}),
		render,
	})
	server.define({
		name: "assess_probe",
		title: "Check Investigation Evidence",
		audience: "internal",
		description:
			"Check a proposed capture against the SDK manifest and recent trace evidence. Does not publish a probe.",
		parameters: InvestigationProbe,
		hints: { readOnly: true },
		permission: "probes:read",
		scopeFamily: ["probes", "traces"],
		phrases: ["Checking evidence for the proposed capture"],
		handler: assess,
		render: (result) => ({ title: "Probe assessment", blocks: [doc.text(result.reason)] }),
	})
	server.define({
		name: "investigate_probe",
		title: "Capture Investigation Evidence",
		audience: "internal",
		description:
			"Propose a 60-second live probe for a specific unanswered question in an investigation. Choose a safe bound pair from list_probe_targets. Approval allows up to five captures per process, verification, early stop and a read-only follow-up. Never capture secrets or personal data.",
		parameters: InvestigationProbe,
		hints: { readOnly: false, destructive: false, idempotent: false },
		permission: "probes:manage",
		scopeFamily: ["probes", "traces"],
		phrases: ["Proposing a temporary probe"],
		untrustedOutput: true,
		handler: Effect.fn("McpTool.investigateProbe")(function* (input) {
			const tenant = yield* CurrentMcpTenant
			if (
				tenant.chatMode !== "investigate" ||
				tenant.turnOrigin?.kind !== "app" ||
				!Policy.can(tenant.permissions, "telemetry:read") ||
				!Policy.can(tenant.permissions, "ai:act")
			)
				return yield* new McpAuthInvalidError({
					reason: "insufficient_permission",
					message: "Approve this probe in a Maple investigation.",
				})
			const probes = yield* ProbeService
			const onError = toMcpHttpError("investigate_probe")
			if (tenant.probeApprovalId) {
				const previous = yield* probes
					.findApproval(tenant.orgId, input, tenant.probeApprovalId)
					.pipe(Effect.mapError(onError))
				if (previous) return previous
			}
			const assessment = yield* assess(input)
			if (!assessment.eligible) return yield* new McpInvalidInputError({ message: assessment.reason })
			return yield* probes
				.publish(
					tenant.orgId,
					tenant.userId,
					{ ...input, ...investigationLimits },
					tenant.probeApprovalId,
				)
				.pipe(Effect.mapError(onError))
		}),
		render,
	})
	server.define({
		name: "create_probe",
		title: "Create Probe",
		description:
			"Publish a temporary probe to all opted-in processes for one service and environment. With explicit user approval, record the named, locally allowlisted scalar argument and duration on existing spans. Use list_probe_targets or check the app's preload for safe parameters. Never capture secrets or personal data. Only one probe can be active per service and environment. Use stop_probe to end it early.",
		parameters: CreateProbe,
		hints: { readOnly: false, destructive: false, idempotent: false },
		permission: "probes:manage",
		scopeFamily: "probes",
		phrases: ["Publishing a temporary probe"],
		untrustedOutput: true,
		handler: Effect.fn("McpTool.createProbe")(function* (input) {
			const tenant = yield* CurrentMcpTenant
			const probes = yield* ProbeService
			return yield* probes
				.publish(tenant.orgId, tenant.userId, input)
				.pipe(Effect.mapError(toMcpHttpError("create_probe")))
		}),
		render,
	})
	server.define({
		name: "stop_probe",
		title: "Stop Probe",
		description:
			"Stop the current temporary probe for a service and environment on the next SDK poll. Requires its active revision from create_probe or get_probe. Already exported data is unchanged.",
		parameters: StopProbe,
		hints: { readOnly: false, destructive: false, idempotent: true },
		permission: "probes:manage",
		scopeFamily: "probes",
		phrases: ["Stopping a probe"],
		untrustedOutput: true,
		handler: Effect.fn("McpTool.stopProbe")(function* (input) {
			const tenant = yield* CurrentMcpTenant
			const probes = yield* ProbeService
			return yield* probes
				.publish(tenant.orgId, tenant.userId, input)
				.pipe(Effect.mapError(toMcpHttpError("stop_probe")))
		}),
		render,
	})
}

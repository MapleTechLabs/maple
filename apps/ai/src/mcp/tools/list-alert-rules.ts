import type { McpToolRegistrar } from "./types"
import { toMcpHttpError } from "../lib/map-http-error"
import { Effect, Schema, Array as Arr, String as Str, Option } from "effect"
import { CurrentMcpTenant } from "../tenant"
import { AlertRulesService } from "@maple/backend-alerting/AlertRulesService"
import {
	ALERT_SEVERITIES,
	ALERT_SIGNAL_TYPES,
	formatCondition,
	ruleServiceMatch,
	toAlertRuleRow,
} from "../lib/alert-rules"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import type { ListAlertRulesOutput } from "@maple/domain/mcp-outputs"

const listNotices = (output: typeof ListAlertRulesOutput.Type) => {
	const notices = [
		...(output.services === undefined
			? []
			: [
					"Service filter includes rules scoped to every service (Services: all) and raw_query rules whose SQL or name mentions the service.",
				]),
		...(Arr.some(output.rules, (r) => r.isDefault === true)
			? [
					"(default) marks the org's built-in anomaly rule: it cannot be scoped, disabled or deleted. Create a scoped anomaly rule instead, or silence it with remove_destination_ids listing the destinations it routes to.",
				]
			: []),
	]
	return notices.length === 0 ? undefined : { notices }
}

const hasTags = (output: typeof ListAlertRulesOutput.Type) =>
	Arr.some(output.rules, (r) => r.tags !== undefined)

export function registerListAlertRulesTool(server: McpToolRegistrar) {
	server.define({
		name: "list_alert_rules",
		title: "List Alert Rules",
		description:
			"List configured alert rules with severity, signal type, condition and tags. Use list_alert_incidents for what has fired.",
		parameters: Schema.Struct({
			services: P.optionalList(
				"Only rules covering any of these services: scoped to them, scoped to every service, or raw_query rules whose SQL or name mentions them",
			),
			signal_type: P.optionalOneOf(ALERT_SIGNAL_TYPES, "Only rules on this signal type"),
			severity: P.optionalOneOf(ALERT_SEVERITIES, "Only rules with this severity"),
			enabled_only: P.optionalFlag("Only enabled rules"),
			tags: P.optionalList("Only rules carrying any of these tags"),
		}),
		aliases: { service_names: "services" },
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Listing alert rules", "Checking alert rules"],
		handler: Effect.fn("McpTool.listAlertRules")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const alerts = yield* AlertRulesService

			const result = yield* alerts
				.listRules(tenant.orgId)
				.pipe(Effect.mapError(toMcpHttpError("list_alert_rules")))

			const services =
				params.services !== undefined && params.services.length > 0 ? params.services : undefined
			// Tags are saved trimmed and lowercased: the filter is read the same way.
			const asked = Arr.filter(
				Arr.map(params.tags ?? [], (tag) => Str.toLowerCase(Str.trim(tag))),
				Str.isNonEmpty,
			)
			const tags = asked.length > 0 ? asked : undefined
			const rules = Arr.filter(
				result.rules,
				(r) =>
					(tags === undefined || Arr.some(tags, (tag) => r.tags.includes(tag))) &&
					(services === undefined ||
						Arr.some(services, (service) => ruleServiceMatch(r, service) !== undefined)) &&
					(params.signal_type === undefined || r.signalType === params.signal_type) &&
					(params.severity === undefined || r.severity === params.severity) &&
					(params.enabled_only !== true || r.enabled),
			)

			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.signal_type": params.signal_type ?? "all",
				"maple.ai.severity": params.severity ?? "all",
				"result.rowCount": rules.length,
			})

			return {
				rules: Arr.map(rules, toAlertRuleRow),
				total: rules.length,
				...Option.match(Option.fromUndefinedOr(services), {
					onNone: () => undefined,
					onSome: (services) => ({ services: [...services] }),
				}),
				...Option.match(Option.fromUndefinedOr(params.signal_type), {
					onNone: () => undefined,
					onSome: (signal_type) => ({ signalType: signal_type }),
				}),
				...Option.match(Option.fromUndefinedOr(params.severity), {
					onNone: () => undefined,
					onSome: (severity) => ({ severity }),
				}),
				...Option.match(Option.fromUndefinedOr(params.enabled_only), {
					onNone: () => undefined,
					onSome: (enabled_only) => ({ enabledOnly: enabled_only }),
				}),
				...Option.match(Option.fromUndefinedOr(tags), {
					onNone: () => undefined,
					onSome: (tags) => ({ tags }),
				}),
			}
		}),
		render: (output) => ({
			title: "Alert Rules",
			scope: [
				["Services", output.services?.join(", ")],
				["Signal", output.signalType],
				["Severity", output.severity],
				["Enabled only", output.enabledOnly === true ? "yes" : undefined],
				["Tags", output.tags?.join(", ")],
			],
			...listNotices(output),
			...(output.rules.length === 0
				? {
						empty: {
							message: "No alert rules found.",
							hints: [
								"Drop the filters to see every rule, or create one with create_alert_rule.",
							],
						},
					}
				: undefined),
			blocks:
				output.rules.length === 0
					? []
					: [
							doc.text(`Total: ${output.total} rule${output.total !== 1 ? "s" : ""}`),
							doc.table(
								[
									"ID",
									"Name",
									"Services",
									"Severity",
									"Signal",
									"Condition",
									"Enabled",
									"Destinations",
									// The column costs every row, so it shows only when a listed rule is tagged.
									...(hasTags(output) ? ["Tags"] : []),
								],
								Arr.map(output.rules, (r) => [
									r.id,
									r.isDefault === true ? `${r.name} (default)` : r.name,
									r.signalType === "raw_query"
										? "(raw SQL)"
										: r.serviceNames.length > 0
											? Arr.join(r.serviceNames, ", ")
											: "all",
									r.severity,
									r.signalType,
									formatCondition(r),
									r.enabled ? "Yes" : "No",
									String(r.destinationIds.length),
									...(hasTags(output) ? [Arr.join(r.tags ?? [], ", ")] : []),
								]),
							),
						],
			next: [
				...Arr.map(output.rules.slice(0, 1), (r) =>
					doc.next("get_alert_rule", { rule_id: r.id }, `full configuration of "${r.name}"`),
				),
				doc.next("list_alert_incidents", {}, "see triggered alerts"),
				doc.next(
					"list_alert_destinations",
					{},
					'find destination IDs, then create_alert_rule template="high_error_rate" for a new rule',
				),
			],
		}),
	})
}

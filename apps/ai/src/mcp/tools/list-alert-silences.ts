import type { McpToolRegistrar } from "./types"
import { Number as Num, Array as Arr, Effect, Schema, Option } from "effect"
import { AlertSilencesService } from "@maple/backend-alerting/AlertSilencesService"
import { CurrentMcpTenant } from "../tenant"
import { McpInvalidInputError } from "./types"
import { toMcpHttpError } from "../lib/map-http-error"
import { ALERT_SILENCE_STATUSES, formatSilenceMatchers, toAlertSilenceRow } from "../lib/alert-silences"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

const MAX_LIMIT = 200

export function registerListAlertSilencesTool(server: McpToolRegistrar) {
	server.define({
		name: "list_alert_silences",
		title: "List Alert Silences",
		description:
			"List alert silences: windows that hold back alert notifications for matching rules (incidents still open and resolve). " +
			"Defaults to active and scheduled silences; pass status=ended for past ones.",
		parameters: Schema.Struct({
			status: P.optionalOneOf(
				ALERT_SILENCE_STATUSES,
				"Only silences in this status (default: active and scheduled)",
			),
			limit: P.limit({ default: 50, max: MAX_LIMIT, noun: "silences" }),
			offset: P.offset({ max: 10_000 }),
		}),
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Listing alert silences", "Checking alert silences"],
		handler: Effect.fn("McpTool.listAlertSilences")(function* (params) {
			if (params.status === undefined && params.offset > 0)
				return yield* new McpInvalidInputError({
					message:
						"offset pages one status at a time: the default view shares one page between active and scheduled silences. Pass status too; offset then counts that status from its first silence.",
					parameter: "status",
					example: `status: "active", offset: 0`,
				})
			const tenant = yield* CurrentMcpTenant
			const silences = yield* AlertSilencesService
			const statuses =
				params.status === undefined ? (["active", "scheduled"] as const) : [params.status]

			const pages = yield* Effect.forEach(statuses, (status) =>
				silences
					.list(tenant.orgId, {
						status,
						limit: Num.increment(params.limit),
						// Paging is for one status; the default view shares one window between two.
						...(params.status === undefined ? undefined : { offset: params.offset }),
					})
					.pipe(Effect.mapError(toMcpHttpError("list_alert_silences"))),
			)
			// Both statuses share the window: a full page of active silences must not hide every
			// scheduled one, so scheduled keeps at least half of it when it has that many.
			const [first = [], second = []] = Arr.map(pages, (page) => page.silences)
			const secondShare = Num.ReducerMin.combine(
				second.length,
				Num.ReducerMax.combine(
					Num.subtract(params.limit, first.length),
					Math.floor(Num.divideUnsafe(params.limit, 2)),
				),
			)
			const shown = [
				...first.slice(0, Num.subtract(params.limit, secondShare)),
				...second.slice(0, secondShare),
			]
			const total = Num.sum(first.length, second.length)

			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.silence_status": params.status ?? "open",
				"result.rowCount": shown.length,
			})

			return {
				silences: Arr.map(shown, toAlertSilenceRow),
				total: shown.length,
				...Option.match(Option.fromUndefinedOr(params.status), {
					onNone: () => undefined,
					onSome: (status) => ({ status }),
				}),
				limit: params.limit,
				...(params.status === undefined ? undefined : { offset: params.offset }),
				hasMore: total > shown.length,
			}
		}),
		render: (output) => ({
			title: "Alert Silences",
			scope: [["Status", output.status ?? "active, scheduled"]],
			...(output.silences.length === 0
				? {
						empty: {
							message:
								output.status === undefined
									? "No active or scheduled alert silences."
									: `No ${output.status} alert silences.`,
							hints: [
								"Create one with manage_alert_silence action=create to hold back notifications.",
							],
						},
					}
				: undefined),
			blocks:
				output.silences.length === 0
					? []
					: [
							doc.table(
								["ID", "Status", "Reason", "Matches", "Starts", "Ends", "Created by"],
								Arr.map(output.silences, (s) => [
									s.id,
									s.status,
									s.reason,
									formatSilenceMatchers(s.matchers),
									s.startsAt,
									s.endsAt,
									s.createdBy,
								]),
							),
						],
			...(output.hasMore
				? {
						truncation: {
							shown: output.silences.length,
							noun: "silences",
							...(output.status !== undefined
								? {
										next: doc.next(
											"list_alert_silences",
											{
												status: output.status,
												limit: output.limit,
												offset: Num.sum(output.offset ?? 0, output.silences.length),
											},
											"the next page",
										),
									}
								: output.limit < MAX_LIMIT
									? {
											next: doc.next(
												"list_alert_silences",
												{ limit: MAX_LIMIT },
												"more silences",
											),
										}
									: output.status === undefined
										? {
												next: doc.next(
													"list_alert_silences",
													{ status: "scheduled", limit: MAX_LIMIT },
													"the scheduled silences on their own",
												),
											}
										: undefined),
						},
					}
				: undefined),
			next: [
				...Arr.map(Arr.filter(output.silences, (s) => s.status !== "ended").slice(0, 1), (s) =>
					doc.next(
						"manage_alert_silence",
						{ action: "end", silence_id: s.id },
						`end "${s.reason}" now`,
					),
				),
				doc.next("list_alert_rules", {}, "find rule ids and tags to silence"),
			],
		}),
	})
}

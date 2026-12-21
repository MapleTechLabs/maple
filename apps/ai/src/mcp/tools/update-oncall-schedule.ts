import { McpInvalidInputError, type McpToolFamilyBuilder } from "./types"
import { Effect, Schema, Option } from "effect"
import { OnCallScheduleUpdateRequest } from "@maple/domain/http"
import { OnCallSchedulesService } from "@maple/backend-alerting/OnCallSchedulesService"
import { CurrentMcpTenant } from "../tenant"
import {
	LayersInput,
	layersParameterDescription,
	memberNames,
	scheduleBlocks,
	toLayers,
	toScheduleRow,
	updateScheduleErrors,
} from "../lib/oncall-schedules"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

const decodeUpdateRequest = Schema.decodeUnknownEffect(OnCallScheduleUpdateRequest)

export const updateOnCallScheduleAction = (family: McpToolFamilyBuilder<"manage_oncall_schedule">) =>
	family.action("update", {
		description:
			"Change an on-call schedule's name, time zone, layers or description. Pass only what changes; layers replaces every layer. " +
			"Overrides are kept. Ids from list_oncall_schedules.",
		parameters: Schema.Struct({
			schedule_id: P.resourceId("oncallSchedule", "On-call schedule to change"),
			name: P.optionalText("New name"),
			time_zone: P.optionalText("New IANA time zone"),
			layers: P.optionalJson(LayersInput, `Replaces every layer. ${layersParameterDescription}`),
			description: P.optionalText("New notes"),
		}),
		hints: { readOnly: false, destructive: false, idempotent: true },
		permission: "oncall:manage",
		handler: Effect.fn("McpTool.updateOnCallSchedule")(function* (params) {
			const scheduleId = yield* P.decodeResourceId("oncallSchedule", "schedule_id")(params.schedule_id)
			if (
				params.name === undefined &&
				params.time_zone === undefined &&
				params.layers === undefined &&
				params.description === undefined
			) {
				return yield* new McpInvalidInputError({
					message: "Nothing to change: pass name, time_zone, layers or description.",
					parameter: "layers",
				})
			}
			const request = yield* decodeUpdateRequest({
				...Option.match(Option.fromUndefinedOr(params.name), {
					onNone: () => undefined,
					onSome: (name) => ({ name }),
				}),
				...Option.match(Option.fromUndefinedOr(params.time_zone), {
					onNone: () => undefined,
					onSome: (time_zone) => ({ timeZone: time_zone }),
				}),
				...Option.match(Option.fromUndefinedOr(params.layers), {
					onNone: () => undefined,
					onSome: (layers) => ({ layers: toLayers(layers) }),
				}),
				...Option.match(Option.fromUndefinedOr(params.description), {
					onNone: () => undefined,
					onSome: (description) => ({ description }),
				}),
			}).pipe(
				Effect.mapError(
					(error) =>
						new McpInvalidInputError({
							message: `Invalid on-call schedule: ${String(error)}`,
							parameter: "time_zone",
						}),
				),
			)
			const tenant = yield* CurrentMcpTenant
			const schedules = yield* OnCallSchedulesService
			const schedule = yield* schedules
				.update(tenant.orgId, tenant.userId, tenant.permissions, scheduleId, request)
				.pipe(Effect.catchTags(updateScheduleErrors))
			const names = yield* memberNames(tenant.orgId)
			return { schedule: toScheduleRow(schedule, names) }
		}),
		render: (output) => ({
			title: "On-Call Schedule Updated",
			blocks: scheduleBlocks(output.schedule),
			next: [doc.next("who_is_on_call", { schedule: output.schedule.id }, "who is on call now")],
		}),
	})

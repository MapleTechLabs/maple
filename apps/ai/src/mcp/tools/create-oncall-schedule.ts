import { McpInvalidInputError, type McpToolFamilyBuilder } from "./types"
import { Effect, Schema, Option } from "effect"
import { OnCallScheduleCreateRequest } from "@maple/domain/http"
import { OnCallSchedulesService } from "@maple/backend-alerting/OnCallSchedulesService"
import { CurrentMcpTenant } from "../tenant"
import {
	createScheduleErrors,
	LayersInput,
	layersParameterDescription,
	memberNames,
	scheduleBlocks,
	toLayers,
	toScheduleRow,
} from "../lib/oncall-schedules"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

const decodeCreateRequest = Schema.decodeUnknownEffect(OnCallScheduleCreateRequest)

export const createOnCallScheduleAction = (family: McpToolFamilyBuilder<"manage_oncall_schedule">) =>
	family.action("create", {
		description:
			"Create an on-call schedule: layers that each rotate workspace members daily, weekly or every N hours in one time zone, optionally limited to weekly windows. " +
			"Later layers sit on top of earlier ones; overrides (manage_oncall_schedule action=add_override) beat every layer.",
		parameters: Schema.Struct({
			name: P.text("Schedule name, e.g. 'Checkout primary'"),
			time_zone: P.text("IANA time zone handoffs are read in, e.g. 'Europe/Berlin'"),
			layers: P.json(LayersInput, layersParameterDescription),
			description: P.optionalText("Free-form notes"),
		}),
		hints: { readOnly: false, destructive: false, idempotent: false },
		permission: "oncall:manage",
		handler: Effect.fn("McpTool.createOnCallSchedule")(function* (params) {
			const request = yield* decodeCreateRequest({
				name: params.name,
				timeZone: params.time_zone,
				layers: toLayers(params.layers),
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
				.create(tenant.orgId, tenant.userId, tenant.permissions, request)
				.pipe(Effect.catchTags(createScheduleErrors))
			const names = yield* memberNames(tenant.orgId)
			return { schedule: toScheduleRow(schedule, names) }
		}),
		render: (output) => ({
			title: "On-Call Schedule Created",
			blocks: scheduleBlocks(output.schedule),
			next: [doc.next("who_is_on_call", { schedule: output.schedule.id }, "who is on call now")],
		}),
	})

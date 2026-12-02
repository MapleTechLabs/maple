import * as Policy from "@maple/domain/policy"
import { OrgId } from "@maple/domain"
import { UptimeMonitorPublicId } from "@maple/domain/http/v2"
import { Effect, Result, Schema, Array as Arr } from "effect"
import { Command, type Update } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import type { PageContext } from "../page/contract"
import type { UptimeMonitor } from "../page/kit/uptime/derive"
import { heartbeatMonitor } from "../page/kit/uptime/test-monitors"
import * as MonitorMessage from "../page/alerts/uptime-monitor/message"
import * as MonitorModel from "../page/alerts/uptime-monitor/model"
import * as MonitorUpdate from "../page/alerts/uptime-monitor/update"
import { breadcrumbsOf, view as monitorView } from "../page/alerts/uptime-monitor/view"
import type { Resources } from "../platform/resources"

// `/lab/heartbeat`: a heartbeat monitor's page with the Ping URL panel, over fixtures. Its create
// form is `/lab/uptime-form?item=heartbeat`.

export const Flags = Schema.Struct({})
export type Flags = typeof Flags.Type

export const flags: Effect.Effect<Flags> = Effect.succeed({})

export const Model = Schema.Struct({ monitor: MonitorModel.Model })
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	GotMonitorMessage: { message: MonitorMessage.Message },
})
export type Message = typeof Message.Type

type Return = Update.Return<Model, Message, Resources>

const ORG = "org_lab_heartbeat"
const CONTEXT: PageContext = {
	orgId: Schema.decodeSync(OrgId)(ORG),
	pinnedNamespace: null,
	timeZone: "UTC",
}
const GRANTS = Policy.grantsOf(["org:engineer"])
const publicId = Schema.encodeSync(UptimeMonitorPublicId)

const NOW_MS = Date.UTC(2026, 10, 9, 9, 15)
const DAY_MS = 86_400_000
const PING_URL = "https://api.maple.dev/hb/hb7Qm2xKp9VtR4cWn8LdZs3F"

/** The job's last 14 nightly runs: the ping lands when the export finishes, 3 to 14 minutes after 02:00. */
const nightlyPings = Array.from({ length: 14 }, (_, index) => {
	const day = Date.UTC(2026, 10, 9 - (13 - index), 2, 3 + ((index * 7) % 12), 18)
	return { at: new Date(day).toISOString(), ok: true, duration_ms: null }
})
const LAST_PING = nightlyPings[nightlyPings.length - 1]?.at ?? new Date(NOW_MS).toISOString()

const MONITOR: UptimeMonitor = {
	...heartbeatMonitor(),
	config: {
		type: "heartbeat",
		schedule: { type: "cron", expression: "0 2 * * *", timezone: "UTC" },
		grace_seconds: 1800,
	},
	heartbeat_url: PING_URL,
	destination_ids: [],
	state: {
		status: "up",
		consecutive_failures: 0,
		status_changed_at: new Date(NOW_MS - 21 * DAY_MS).toISOString(),
		last_check: {
			at: LAST_PING,
			ok: true,
			status_code: null,
			duration_ms: null,
			error: null,
			trace_id: null,
		},
		recent: nightlyPings,
		last_ping_at: LAST_PING,
	},
	created_at: new Date(NOW_MS - 21 * DAY_MS).toISOString(),
	updated_at: new Date(NOW_MS - 21 * DAY_MS).toISOString(),
}

/** The pages' reads and writes are dropped: the fixture is all the data there is. */
const keepLocal = <M>(commands: ReadonlyArray<Command.Command<M, never, Resources>> | undefined) =>
	Arr.filter(commands ?? [], (command) => !/^(Fetch|Toggle|Check|Save|Test|Read)/.test(command.name))

const fold = <PM, PS>(
	model: PM,
	messages: ReadonlyArray<PS>,
	step: (model: PM, message: PS) => { readonly model: PM },
): PM => Arr.reduce(messages, model, (current, message) => step(current, message).model)

const openedMonitor = () => {
	const entered = MonitorUpdate.init(
		{ _tag: "AlertsUptimeMonitor", monitorId: publicId(MONITOR.id), search: {} },
		CONTEXT,
	).model
	return fold(
		entered,
		[
			MonitorMessage.Message.ReadClock({ nowMs: NOW_MS }),
			MonitorMessage.Message.CompletedFetchSession({ orgId: ORG, grants: GRANTS }),
			MonitorMessage.Message.UpdatedDestinations({ orgId: ORG, rows: [] }),
			MonitorMessage.Message.UpdatedIncidents({ orgId: ORG, rows: [] }),
			MonitorMessage.Message.CompletedFetchMonitor({
				key: entered.monitor.key ?? "",
				result: Result.succeed(MONITOR),
			}),
		],
		(model, message) => MonitorUpdate.update(model, message, CONTEXT),
	)
}

export const init = (_flags: Flags): Return => ({ model: { monitor: openedMonitor() } })

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		GotMonitorMessage: ({ message: child }) => {
			const next = MonitorUpdate.update(model.monitor, child, CONTEXT)
			return {
				model: { monitor: next.model },
				commands: Command.mapMessages(keepLocal(next.commands), (inner) =>
					Message.GotMonitorMessage({ message: inner }),
				),
			}
		},
	})

export const breadcrumbs = () => breadcrumbsOf()

export const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	h.submodel({
		slotId: "lab-heartbeat-monitor",
		model: model.monitor,
		view: monitorView,
		viewInputs: { context: CONTEXT },
		toParentMessage: (message: MonitorMessage.Message) => Message.GotMonitorMessage({ message }),
	})

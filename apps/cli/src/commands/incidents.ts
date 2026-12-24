import * as Command from "effect/cli/Command"
import * as Argument from "effect/cli/Argument"
import * as Flag from "effect/cli/Flag"
import { Array as Arr, Effect, Option } from "effect"
import * as f from "../lib/flags"
import { formatTimestamp, printResult, renderTable } from "../lib/output"
import * as Ops from "../core/operations"
import type { AlertIncidentOutput } from "../core/remote-ops"

const incidentTable = (incidents: ReadonlyArray<AlertIncidentOutput>) => [
	{
		body: renderTable(
			[
				{ header: "ID", cell: (i) => i.id },
				{ header: "SEVERITY", cell: (i) => i.severity },
				{
					header: "STATUS",
					cell: (i) =>
						i.status === "open" && i.acknowledgedAt !== null
							? `acknowledged${i.acknowledgedBy === null ? "" : ` by ${i.acknowledgedBy}`}`
							: i.status,
					maxWidth: 36,
				},
				{ header: "RULE", cell: (i) => i.ruleName, maxWidth: 48 },
				{ header: "GROUP", cell: (i) => i.group ?? "", maxWidth: 32 },
				{ header: "OPENED", cell: (i) => formatTimestamp(i.openedAt) },
			],
			incidents,
		),
	},
]

const respond = (action: "acknowledge" | "unacknowledge" | "resolve") =>
	Effect.fnUntraced(function* (a: { readonly id: string }) {
		const incident = yield* Ops.respondToAlertIncident({ id: a.id, action })
		yield* printResult(incident, { table: (data) => incidentTable([data]) })
	})

const id = Argument.String("id").pipe(
	Argument.withDescription("The incident's id (inc_…), as `maple incidents` lists it"),
)

const ack = Command.make("ack", { id }).pipe(
	Command.withDescription("Acknowledge an open incident, which pauses its reminders and escalation"),
	Command.withHandler(respond("acknowledge")),
)

const unack = Command.make("unack", { id }).pipe(
	Command.withDescription("Clear an open incident's acknowledgement, so reminders resume"),
	Command.withHandler(respond("unacknowledge")),
)

const resolve = Command.make("resolve", { id }).pipe(
	Command.withDescription("Resolve an open incident by hand and send the all-clear where it notified"),
	Command.withHandler(respond("resolve")),
)

/** With a filter on, an empty page says nothing about the rest of the workspace. */
const emptyMessage = (a: {
	readonly status: "open" | "resolved" | "all"
	readonly pagedMe: boolean
	readonly rule: Option.Option<string>
}): string => {
	const flags = [...(a.pagedMe ? ["--paged-me"] : []), ...(Option.isNone(a.rule) ? [] : ["--rule"])]
	const none = a.status === "all" ? "No incidents" : `No ${a.status} incidents`
	return flags.length === 0 ? none : `${none} match ${Arr.join(flags, " and ")}`
}

export const incidents = Command.make("incidents", {
	status: Flag.Literals("status", ["open", "resolved", "all"]).pipe(
		Flag.withDescription("Which incidents to list (default: open)"),
		Flag.withDefault("open" as const),
	),
	pagedMe: Flag.Boolean("paged-me").pipe(
		Flag.withDescription("Only incidents an escalation step paged you for"),
		Flag.withDefault(false),
	),
	rule: f.optionalText(
		Flag.String("rule").pipe(Flag.withDescription("Only incidents of this alert rule (alrt_…)")),
	),
	limit: f.limitWithDefault(20),
	cursor: f.optionalText(
		Flag.String("cursor").pipe(Flag.withDescription("The nextCursor of a previous page")),
	),
}).pipe(
	Command.withDescription("List alert incidents, open ones by default, most recently triggered first"),
	Command.withExamples([
		{ command: "maple incidents --format table", description: "What is alerting now" },
		{ command: "maple incidents --paged-me", description: "Open incidents you were paged for" },
		{
			command: "maple incidents ack inc_tC4d9V79DCDzgbGKhAnff9",
			description: "Acknowledge one, which pauses its reminders",
		},
	]),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const result = yield* Ops.listAlertIncidents(a)
			yield* printResult(result, {
				empty: emptyMessage(a),
				table: (data) => incidentTable(data.incidents),
				notes: (data) =>
					data.nextCursor === null
						? []
						: [`More incidents: rerun with the same filters plus --cursor ${data.nextCursor}`],
			})
		}),
	),
	Command.withSubcommands([ack, unack, resolve]),
)

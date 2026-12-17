// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * One agent tool's reads (`/agent-sessions/tools/$tool`): its totals for the window alone, its error
 * groups, the sessions that ran it, and an open group's facts and sample pages.
 */
import { Query } from "effect/ui"
import { AI_TOOL_ERRORS_MAX, AiSessionListItem, AiToolErrorSampleCursor } from "@maple/domain/http"
import { LoadFailure } from "@maple/views/data/load-failure"
import { listAiSessions } from "@maple/web-data/warehouse/ai-sessions"
import {
	getAiToolErrorDetail,
	getAiToolErrors,
	getAiToolErrorSamples,
	getAiToolTotals,
} from "@maple/web-data/warehouse/ai-session-tools"
import { Effect, Schema, Option } from "effect"
import { presentInputs } from "../pages/agent-sessions/list/derive"
import { ErrorDetail, SamplesPage } from "../pages/agent-sessions/tool/modal-data"
import { ToolErrorRow, TotalsResult } from "../kit/tools/model"
import { Selection, toInput } from "../kit/tools/reads"
import { AgentSessionsTag } from "./agent-evals"
import { warehouseRead } from "./warehouse"

export { ErrorDetail, SamplesPage }

const SelectionArgs = Schema.Struct({ orgId: Schema.String, selection: Selection })
type SelectionArgs = typeof SelectionArgs.Type

/** The header states the current window only, so the comparison and population are not asked for. */
export const toolCurrentTotalsRead = ({ selection }: SelectionArgs) =>
	warehouseRead(
		Effect.map(
			getAiToolTotals({ data: { ...toInput(selection), periods: ["current"] } }),
			(value): TotalsResult => ({
				current: value.current,
				previous: value.previous,
				allSessions: value.allSessions,
				firstSeen: value.firstSeen,
				lastSeen: value.lastSeen,
				description: value.description,
			}),
		),
	)

export class GetAiToolCurrentTotals extends Query.Service<GetAiToolCurrentTotals>()(
	"maple/GetAiToolCurrentTotals",
	{
		args: SelectionArgs,
		success: TotalsResult,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [AgentSessionsTag],
	},
) {
	static readonly layer = this.toLayer(toolCurrentTotalsRead)
}

export const ErrorsArgs = Schema.Struct({
	orgId: Schema.String,
	selection: Selection,
	bucketSeconds: Schema.Number,
})
export type ErrorsArgs = typeof ErrorsArgs.Type
export const ToolErrors = Schema.Struct({ data: Schema.Array(ToolErrorRow) })
export type ToolErrors = typeof ToolErrors.Type

export const toolErrorsRead = ({ selection, bucketSeconds }: ErrorsArgs) =>
	warehouseRead(
		Effect.map(
			getAiToolErrors({
				data: {
					...toInput(selection),
					tool: selection.tool ?? "",
					bucketSeconds,
					limit: AI_TOOL_ERRORS_MAX,
				},
			}),
			(value): ToolErrors => ({ data: value.data }),
		),
	)

/** The tool's error groups, most calls first. */
export class GetAiToolErrors extends Query.Service<GetAiToolErrors>()("maple/GetAiToolErrors", {
	args: ErrorsArgs,
	success: ToolErrors,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AgentSessionsTag],
}) {
	static readonly layer = this.toLayer(toolErrorsRead)
}

/** Sessions the page lists: the most recent, not the busiest. */
export const SESSIONS_LIMIT = 50

export const SessionsInput = Schema.Struct({
	startTime: Schema.String,
	endTime: Schema.String,
	tool: Schema.String,
	service: Schema.UndefinedOr(Schema.String),
	env: Schema.UndefinedOr(Schema.String),
	model: Schema.UndefinedOr(Schema.String),
})
export const SessionsArgs = Schema.Struct({ orgId: Schema.String, input: SessionsInput })
export type SessionsArgs = typeof SessionsArgs.Type
export const ToolSessions = Schema.Struct({ data: Schema.Array(AiSessionListItem) })
export type ToolSessions = typeof ToolSessions.Type

export const toolSessionsRead = ({ input }: SessionsArgs) =>
	warehouseRead(
		Effect.map(
			listAiSessions({
				data: {
					...presentInputs({
						startTime: input.startTime,
						endTime: input.endTime,
						toolNames: [input.tool],
						serviceNames: Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(input.service), (service) => [service]),
						),
						deploymentEnvs: Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(input.env), (env) => [env]),
						),
						models: Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(input.model), (model) => [model]),
						),
						sortBy: "startTime",
						sortDir: "desc",
					}),
					limit: SESSIONS_LIMIT,
				},
			}),
			(value): ToolSessions => ({ data: value.data }),
		),
	)

/** The most recent sessions that ran the tool. */
export class GetAiToolSessions extends Query.Service<GetAiToolSessions>()("maple/GetAiToolSessions", {
	args: SessionsArgs,
	success: ToolSessions,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AgentSessionsTag],
}) {
	static readonly layer = this.toLayer(toolSessionsRead)
}

export const DetailArgs = Schema.Struct({
	orgId: Schema.String,
	selection: Selection,
	fingerprint: Schema.String,
})
export type DetailArgs = typeof DetailArgs.Type

export const toolErrorDetailRead = ({ selection, fingerprint }: DetailArgs) =>
	warehouseRead(
		Effect.map(
			getAiToolErrorDetail({
				data: { ...toInput(selection), tool: selection.tool ?? "", fingerprint },
			}),
			(value): ErrorDetail => ({
				sessions: value.sessions,
				variants: value.variants,
				breakdown: value.breakdown,
			}),
		),
	)

/** An error group's facts: the sessions it hit, the raw texts it folded, where it happens. */
export class GetAiToolErrorDetail extends Query.Service<GetAiToolErrorDetail>()(
	"maple/GetAiToolErrorDetail",
	{
		args: DetailArgs,
		success: ErrorDetail,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [AgentSessionsTag],
	},
) {
	static readonly layer = this.toLayer(toolErrorDetailRead)
}

export const SamplesArgs = Schema.Struct({
	orgId: Schema.String,
	selection: Selection,
	fingerprint: Schema.String,
	session: Schema.UndefinedOr(Schema.String),
	variant: Schema.UndefinedOr(Schema.String),
	/** The page after this cursor; the first page has none. */
	before: Schema.UndefinedOr(AiToolErrorSampleCursor),
})
export type SamplesArgs = typeof SamplesArgs.Type

export const toolErrorSamplesRead = ({ selection, fingerprint, session, variant, before }: SamplesArgs) =>
	warehouseRead(
		Effect.map(
			getAiToolErrorSamples({
				data: {
					...toInput(selection),
					tool: selection.tool ?? "",
					fingerprint,
					session,
					variant,
					before,
				},
			}),
			(page): SamplesPage => ({
				occurrences: page.occurrences,
				...Option.match(Option.fromUndefinedOr(page.nextCursor), {
					onNone: () => undefined,
					onSome: (nextCursor) => ({ nextCursor }),
				}),
			}),
		),
	)

/** One page of an error group's failed calls, newest first. */
export class GetAiToolErrorSamples extends Query.Service<GetAiToolErrorSamples>()(
	"maple/GetAiToolErrorSamples",
	{
		args: SamplesArgs,
		success: SamplesPage,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [AgentSessionsTag],
	},
) {
	static readonly layer = this.toLayer(toolErrorSamplesRead)
}

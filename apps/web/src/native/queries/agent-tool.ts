// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * One agent tool's reads (`/agent-sessions/tools/$tool`): its totals for the window alone, its error
 * groups, the sessions that ran it, and an open group's facts and sample pages. Each goes through
 * `ReadCache` under the key the Foldkit page built.
 */
import { Query } from "@effect/ui"
import { AI_TOOL_ERRORS_MAX, AiSessionListItem, AiToolErrorSampleCursor } from "@maple/domain/http"
import { LoadFailure } from "@maple/views/data/load-failure"
import { listAiSessions } from "@maple/web-data/warehouse/ai-sessions"
import {
	getAiToolErrorDetail,
	getAiToolErrors,
	getAiToolErrorSamples,
	getAiToolTotals,
} from "@maple/web-data/warehouse/ai-session-tools"
import { Effect, Schema } from "effect"
import { IdleTtl } from "../../data/idle-ttl"
import { presentInputs } from "../../page/agent-sessions/list/derive"
import { ErrorDetail, SamplesPage } from "../../page/agent-sessions/tool/error-modal-model"
import { ToolErrorRow, TotalsResult } from "../../page/kit/tools/model"
import { Selection, toInput } from "../../page/kit/tools/reads"
import { AgentSessionsTag } from "./agent-evals"
import { cachedRead } from "./define"
import { warehouseRead } from "./warehouse"

export { ErrorDetail, SamplesPage }

const SelectionArgs = Schema.Struct({ orgId: Schema.String, selection: Selection })
type SelectionArgs = typeof SelectionArgs.Type

/** The header states the current window only, so the comparison and population are not asked for. */
export const toolCurrentTotalsRead = cachedRead({
	operation: "getAiToolTotals",
	idleTtlMs: IdleTtl.agentSessions,
	schema: TotalsResult,
	orgId: (args: SelectionArgs) => args.orgId,
	input: ({ selection }: SelectionArgs) => ({ data: { ...selection, periods: ["current"] } }),
	load: ({ selection }: SelectionArgs) =>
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
		),
})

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
	static readonly layer = this.toLayer(toolCurrentTotalsRead.fetcher)
}

export const ErrorsArgs = Schema.Struct({
	orgId: Schema.String,
	selection: Selection,
	bucketSeconds: Schema.Number,
})
export type ErrorsArgs = typeof ErrorsArgs.Type
export const ToolErrors = Schema.Struct({ data: Schema.Array(ToolErrorRow) })
export type ToolErrors = typeof ToolErrors.Type

export const toolErrorsRead = cachedRead({
	operation: "getAiToolErrors",
	idleTtlMs: IdleTtl.agentSessions,
	schema: ToolErrors,
	orgId: (args: ErrorsArgs) => args.orgId,
	input: ({ selection, bucketSeconds }: ErrorsArgs) => ({ data: { ...selection, bucketSeconds } }),
	load: ({ selection, bucketSeconds }: ErrorsArgs) =>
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
		),
})

/** The tool's error groups, most calls first. */
export class GetAiToolErrors extends Query.Service<GetAiToolErrors>()("maple/GetAiToolErrors", {
	args: ErrorsArgs,
	success: ToolErrors,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AgentSessionsTag],
}) {
	static readonly layer = this.toLayer(toolErrorsRead.fetcher)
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

export const toolSessionsRead = cachedRead({
	operation: "listAiSessions",
	idleTtlMs: IdleTtl.agentSessions,
	schema: ToolSessions,
	orgId: (args: SessionsArgs) => args.orgId,
	input: ({ input }: SessionsArgs) => ({ data: input }),
	load: ({ input }: SessionsArgs) =>
		warehouseRead(
			Effect.map(
				listAiSessions({
					data: {
						...presentInputs({
							startTime: input.startTime,
							endTime: input.endTime,
							toolNames: [input.tool],
							serviceNames: input.service === undefined ? undefined : [input.service],
							deploymentEnvs: input.env === undefined ? undefined : [input.env],
							models: input.model === undefined ? undefined : [input.model],
							sortBy: "startTime",
							sortDir: "desc",
						}),
						limit: SESSIONS_LIMIT,
					},
				}),
				(value): ToolSessions => ({ data: value.data }),
			),
		),
})

/** The most recent sessions that ran the tool. */
export class GetAiToolSessions extends Query.Service<GetAiToolSessions>()("maple/GetAiToolSessions", {
	args: SessionsArgs,
	success: ToolSessions,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AgentSessionsTag],
}) {
	static readonly layer = this.toLayer(toolSessionsRead.fetcher)
}

export const DetailArgs = Schema.Struct({
	orgId: Schema.String,
	selection: Selection,
	fingerprint: Schema.String,
})
export type DetailArgs = typeof DetailArgs.Type

export const toolErrorDetailRead = cachedRead({
	operation: "getAiToolErrorDetail",
	idleTtlMs: IdleTtl.agentSessions,
	schema: ErrorDetail,
	orgId: (args: DetailArgs) => args.orgId,
	input: ({ selection, fingerprint }: DetailArgs) => ({ data: { ...selection, fingerprint } }),
	load: ({ selection, fingerprint }: DetailArgs) =>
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
		),
})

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
	static readonly layer = this.toLayer(toolErrorDetailRead.fetcher)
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

export const toolErrorSamplesRead = cachedRead({
	operation: "getAiToolErrorSamples",
	idleTtlMs: IdleTtl.agentSessions,
	schema: SamplesPage,
	orgId: (args: SamplesArgs) => args.orgId,
	input: ({ selection, fingerprint, session, variant, before }: SamplesArgs) => ({
		data: { ...selection, fingerprint, session, variant, before },
	}),
	load: ({ selection, fingerprint, session, variant, before }: SamplesArgs) =>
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
					...(page.nextCursor !== undefined && { nextCursor: page.nextCursor }),
				}),
			),
		),
})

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
	static readonly layer = this.toLayer(toolErrorSamplesRead.fetcher)
}

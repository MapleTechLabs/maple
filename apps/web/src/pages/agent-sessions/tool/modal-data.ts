/** The tool error modal's data: what its reads return, and the pure readings its views make of them. */
import { AiToolErrorSampleCursor } from "@maple/domain/http"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Option, Schema } from "effect"
import * as AsyncData from "@maple/views/data/async-data"

export const ToolErrorSessionRow = Schema.Struct({
	sessionId: Schema.String,
	vendorId: Schema.String,
	agentName: Schema.String,
	service: Schema.String,
	hits: Schema.Number,
	lastSeen: Schema.Number,
})

export const ToolErrorVariantRow = Schema.Struct({
	message: Schema.String,
	calls: Schema.Number,
	lastSeen: Schema.Number,
})

export const ToolErrorBreakdownRow = Schema.Struct({
	model: Schema.String,
	service: Schema.String,
	calls: Schema.Number,
})

/** `getAiToolErrorDetail`: the sessions it hit, the raw texts it folded, where it happens. */
export const ErrorDetail = Schema.Struct({
	sessions: Schema.Array(ToolErrorSessionRow),
	variants: Schema.Array(ToolErrorVariantRow),
	breakdown: Schema.Array(ToolErrorBreakdownRow),
})
export type ErrorDetail = typeof ErrorDetail.Type

export const ToolErrorOccurrenceRow = Schema.Struct({
	timestamp: Schema.Number,
	traceId: Schema.String,
	spanId: Schema.String,
	sessionId: Schema.String,
	vendorId: Schema.String,
	agentName: Schema.String,
	model: Schema.String,
	service: Schema.String,
	errorType: Schema.String,
	message: Schema.String,
	durationNs: Schema.Number,
	statusCode: Schema.String,
	arguments: Schema.String,
	argumentsBytes: Schema.Number,
	result: Schema.String,
	resultBytes: Schema.Number,
})
export type ToolErrorOccurrenceRow = typeof ToolErrorOccurrenceRow.Type

/** One page of a group's failed calls, newest first. */
export const SamplesPage = Schema.Struct({
	occurrences: Schema.Array(ToolErrorOccurrenceRow),
	nextCursor: Schema.optional(AiToolErrorSampleCursor),
})
export type SamplesPage = typeof SamplesPage.Type

export const CopyState = Schema.Literals(["idle", "copied", "failed"])
export type CopyState = typeof CopyState.Type

export const ModalKey = Schema.Literals(["StepUp", "StepDown", "OlderSample", "NewerSample"])
export type ModalKey = typeof ModalKey.Type

/** The modal as its views read it: the reader's choices and its reads, one slot per samples page. */
export type ModalState = Readonly<{
	fingerprint: string | null
	detail: Readonly<{ data: AsyncData.AsyncData<ErrorDetail, LoadFailure> }>
	pages: ReadonlyArray<Readonly<{ data: AsyncData.AsyncData<SamplesPage, LoadFailure> }>>
	selected: number
	isSampleClosed: boolean
	linkCopy: CopyState
	isFullArguments: boolean
	argumentsCopy: CopyState
}>

/** Every loaded sample, page after page. */
export const occurrencesOf = (model: Pick<ModalState, "pages">) =>
	Arr.flatMap(model.pages, (page) =>
		Option.match(AsyncData.getData(page.data), {
			onNone: () => [],
			onSome: (value) => value.occurrences,
		}),
	)

export type Paging = "more" | "loading" | "failed" | "end"

/** The list footer's offer: more to load, a page in flight, a failed page, or the end. */
export const pagingOf = (model: Pick<ModalState, "pages">): Paging => {
	const last = model.pages.at(-1)
	if (last === undefined) return "end"
	if (model.pages.length > 1 && AsyncData.isFailure(last.data)) return "failed"
	if (model.pages.length > 1 && !AsyncData.hasData(last.data)) return "loading"
	return Option.match(AsyncData.getData(last.data), {
		onNone: () => "end",
		onSome: (page) => (page.nextCursor === undefined ? "end" : "more"),
	})
}

/** The open sample: the selection clamped to what is loaded. */
export const currentOf = (model: Pick<ModalState, "pages" | "selected">): number =>
	Num.ReducerMin.combine(
		model.selected,
		Num.ReducerMax.combine(Num.decrement(occurrencesOf(model).length), 0),
	)

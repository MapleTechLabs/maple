import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import { LoadFailure } from "../../../data/load-failure"
import * as Tabs from "../../../ui/tabs"
import * as ProfileFlamegraph from "../../../profiles/profile-flamegraph"
import { LogEntry, SpanDetail, SpanProfile } from "../../trace-source"
import { AttributeScope, DetailFetch, LogsFetch } from "../../span-panel/message"

// The Foldkit trace submodels, for the timeline and worst-case labs that still run them; native code uses `kit/traces`. Goes with them.

const result = <A extends Schema.Top>(schema: A) => ({
	key: Schema.String,
	result: Schema.Result(schema, LoadFailure),
})

export const Message = /* @__PURE__ */ defineMessageUnion({
	CompletedFetchDetail: result(SpanDetail),
	CompletedFetchLogs: result(Schema.Array(LogEntry)),
	CompletedFetchProfile: result(Schema.NullOr(SpanProfile)),
	GotFlamegraphMessage: { message: ProfileFlamegraph.Message },
	/** The source's cache answered first; `fetch` revalidates it unless fresh. */
	FoundCachedDetail: { fetch: DetailFetch, detail: SpanDetail, isFresh: Schema.Boolean },
	FoundCachedLogs: { fetch: LogsFetch, logs: Schema.Array(LogEntry), isFresh: Schema.Boolean },
	ClickedClose: {},
	ClickedParentSpan: { spanId: Schema.String },
	ClickedLog: { key: Schema.String },
	ClickedCopy: { id: Schema.String, text: Schema.String },
	SucceededCopy: { id: Schema.String, generation: Schema.Number },
	FailedCopy: { id: Schema.String, generation: Schema.Number },
	ElapsedCopyStatus: { id: Schema.String, generation: Schema.Number },
	ToggledCollapsible: { id: Schema.String },
	ToggledErrorExpanded: {},
	ClickedAttributeFilter: {
		scope: AttributeScope,
		key: Schema.String,
		value: Schema.String,
		isExclude: Schema.Boolean,
	},
	/** `shown` is the tabs on screen when the message was made: its indexes count against those. */
	GotTabsMessage: { message: Tabs.Message, shown: Schema.Array(Schema.String) },
})
export type Message = typeof Message.Type

/** What the panel asks of the page: close it, select another span, open a log, or filter the list. */
export const OutMessage = /* @__PURE__ */ defineMessageUnion({
	Closed: {},
	SelectedSpanId: { spanId: Schema.String },
	SelectedLog: { key: Schema.String },
	RequestedAttributeFilter: {
		scope: AttributeScope,
		key: Schema.String,
		value: Schema.String,
		isExclude: Schema.Boolean,
	},
})
export type OutMessage = typeof OutMessage.Type

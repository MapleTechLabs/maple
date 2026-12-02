import { Schema } from "effect"
import * as Tabs from "../../../ui/tabs"
import { SpanNodeData } from "../../trace-data"
import * as ProfileFlamegraph from "../../../profiles/profile-flamegraph"
import { LogEntry, SpanDetail, SpanProfile } from "../../trace-source"
import { CopyState, ReadSchema } from "../../span-panel/model"

// The Foldkit trace submodels, for the timeline and worst-case labs that still run them; native code uses `kit/traces`. Goes with them.

export const Model = Schema.Struct({
	span: SpanNodeData,
	traceStartTime: Schema.String,
	totalDurationMs: Schema.Number,
	detail: ReadSchema(SpanDetail),
	logs: ReadSchema(Schema.Array(LogEntry)),
	/** Null: no profile sample ran under this span, so the panel has no Profile tab. */
	profile: ReadSchema(Schema.NullOr(SpanProfile)),
	flamegraph: ProfileFlamegraph.Model,
	tabs: Tabs.Model,
	/** Copy status by target id (`span-name`, `attr:span:db.system`, ...). */
	copies: Schema.Record(Schema.String, CopyState),
	/** Open collapsibles by id (stack traces, JSON values, Maple internal). */
	openIds: Schema.Array(Schema.String),
	isErrorExpanded: Schema.Boolean,
})
export type Model = typeof Model.Type

import * as LogsExplorer from "@maple/views/logs/explorer"
import * as CopyButton from "@maple/views/ui/copy-button"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"

export const Message = defineMessageUnion({
	CompletedReadClock: { nowMs: Schema.Number },
	CompletedReadRefreshClock: { nowMs: Schema.Number },
	GotExplorerMessage: { message: LogsExplorer.Message },
	ClickedRefresh: {},
	ClickedOpenFilters: {},
	ChangedRange: { range: Schema.String },
	ClickedWidenRange: {},
	ClickedClearFilters: {},
	GotCopyMessage: { id: Schema.String, message: CopyButton.Message },
})
export type Message = typeof Message.Type

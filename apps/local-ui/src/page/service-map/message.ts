import * as ServiceMap from "@maple/views/service-map/map/service-map"
import * as CopyButton from "@maple/views/ui/copy-button"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import { CachedOf } from "../../data/cached"
import { LoadFailure } from "@maple/views/data/load-failure"
import { LocalServiceMapData } from "../../native/pages/service-map/data"
import { Stored } from "@maple/views/service-map/map/state"

export const Message = defineMessageUnion({
	CompletedReadClock: { nowMs: Schema.Number },
	CompletedReadStored: { stored: Stored },
	SucceededFetchServiceMap: { key: Schema.String, data: LocalServiceMapData, fetchedAtMs: Schema.Number },
	/** The result cache held this window (or an older one standing in) before the fetch ran. */
	FoundCachedServiceMap: { key: Schema.String, cached: CachedOf(LocalServiceMapData) },
	FailedFetchServiceMap: { key: Schema.String, failure: LoadFailure },
	ClickedRefresh: {},
	ClickedRetry: {},
	CompletedReadRefreshClock: { nowMs: Schema.Number },
	ChangedRange: { range: Schema.String },
	ClickedWidenRange: {},
	CompletedSaveLayout: {},
	CompletedSaveViewPrefs: {},
	GotMapMessage: { message: ServiceMap.Message },
	GotCopyMessage: { id: Schema.String, message: CopyButton.Message },
})
export type Message = typeof Message.Type

import { resolveWindowCommand } from "../../kit/time-frame"
import { reloadSpin } from "@maple/views/data/timing"
import { Effect, Schema } from "effect"
import { Command } from "foldkit"
import { settleTo } from "@maple/views/data/load-failure"
import { TimeWindow } from "../../../data/time-range"
import { loadSignalPresences } from "../../kit/signal-presence"
import { autocompleteLookup } from "../../kit/autocomplete-lookups"
import { Message } from "./message"

/** Snapped on entry, re-resolved against the real clock on Reload. */
export const ResolveWindow = resolveWindowCommand("ResolveLogsWindow", Message.CompletedResolveWindow)

/** The advanced filter's `resource.*` key suggestions over the list's window. */
export const FetchResourceKeys = Command.define("FetchLogsResourceKeys", {
	args: { key: Schema.String, window: TimeWindow },
	messages: [Message.CompletedFetchResourceKeys],
	execute: ({ key, window }) =>
		autocompleteLookup("resourceAttributeKeys", window).pipe(
			settleTo((result) => Message.CompletedFetchResourceKeys({ key, result })),
		),
})

export const CompleteReloadSpin = reloadSpin("CompleteLogsReloadSpin", Message.CompletedReloadSpin)

/** Sent when the page opens: a workspace that never sent logs sees its setup state at once. */
export const LoadSignalPresence = Command.define("LoadLogsSignalPresence", {
	args: { orgId: Schema.String },
	messages: [Message.CompletedLoadSignalPresence],
	execute: ({ orgId }) =>
		Effect.map(loadSignalPresences(orgId), (result) => Message.CompletedLoadSignalPresence({ result })),
})

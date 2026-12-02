import { readClock } from "@maple/views/data/timing"
import { DashboardVariableSchema, DashboardWidgetSchema } from "@maple/domain/http"
import { Effect, Queue, Schema, Stream, Array as Arr } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { Command, Mount } from "foldkit"
import { settleTo } from "@maple/views/data/load-failure"
import { TimeWindow } from "../../../data/time-range"
import { AutocompleteLookup, autocompleteLookup } from "../../kit/autocomplete-lookups"
import { errorMessageOf, mutateDashboard } from "../kit/store"
import { fetchVariableOptions } from "../kit/variables"
import { fetchWidgetData, toWidgetFailure } from "../kit/widget-data"
import { GeneratedIdPurpose, Message } from "./message"
import { fetchSuggestions, SuggestionLookup } from "../../../native/pages/dashboards/widget/suggestions"
import { fetchSessionGrants } from "../../kit/session-grants"

/** One funnel suggestion lookup over the preview's window. */
export const FetchSuggestions = Command.define("FetchWidgetEditorSuggestions", {
	args: { key: Schema.String, lookup: SuggestionLookup, window: TimeWindow },
	messages: [Message.CompletedFetchSuggestions],
	execute: ({ key, lookup, window }) =>
		fetchSuggestions(lookup, window).pipe(
			settleTo((result) => Message.CompletedFetchSuggestions({ key, lookup, result })),
		),
})

export const ReadClock = readClock("ReadWidgetEditorClock", Message.CompletedReadClock)

/** One preview fetch per request key. */
export const FetchWidget = Command.define("FetchWidgetPreview", {
	args: {
		key: Schema.String,
		endpoint: Schema.String,
		params: Schema.Record(Schema.String, Schema.Unknown),
	},
	messages: [Message.CompletedFetchWidget],
	execute: ({ key, endpoint, params }) =>
		fetchWidgetData(endpoint, params).pipe(
			Effect.mapError(toWidgetFailure),
			Effect.result,
			Effect.map((result) => Message.CompletedFetchWidget({ key, result })),
		),
})

/** A query variable's option list over the board's window. */
export const FetchVariableOptions = Command.define("FetchWidgetEditorVariableOptions", {
	args: { name: Schema.String, key: Schema.String, variable: DashboardVariableSchema, window: TimeWindow },
	messages: [Message.CompletedFetchVariableOptions],
	execute: ({ name, key, variable, window }) =>
		fetchVariableOptions(variable, window).pipe(
			Effect.mapError(toWidgetFailure),
			Effect.result,
			Effect.map((result) => Message.CompletedFetchVariableOptions({ name, key, result })),
		),
})

/** A fresh UUID for a new or cloned query, or a new formula. */
export const GenerateId = Command.define("GenerateWidgetEditorId", {
	args: { purpose: GeneratedIdPurpose, source: Schema.String },
	messages: [Message.GeneratedId],
	execute: ({ purpose, source }) =>
		Effect.map(
			Effect.flatMap(Effect.service(SecureRandom.SecureRandom), (random) => random.uuidV4()),
			(id) => Message.GeneratedId({ purpose, source, id }),
		),
})

const Target = { orgId: Schema.String, dashboardId: Schema.String }

/** The edited widget replaces the stored one; no override drops the key. */
export const SaveWidget = Command.define("SaveDashboardWidget", {
	args: { ...Target, widget: DashboardWidgetSchema },
	messages: [Message.CompletedSave],
	execute: ({ orgId, dashboardId, widget }) =>
		mutateDashboard(orgId, dashboardId, (document, nowIso) => ({
			...document,
			widgets: Arr.map(document.widgets, (existing) => (existing.id === widget.id ? widget : existing)),
			updatedAt: nowIso,
		})).pipe(
			Effect.match({
				onFailure: (error) => Message.CompletedSave({ error: errorMessageOf(error) }),
				onSuccess: () => Message.CompletedSave({ error: null }),
			}),
		),
})

/** The preview pane's width in 100 px steps, now and on resize. */
export const MeasurePreview = Mount.defineStream("MeasureWidgetEditorPreview", {
	messages: [Message.MeasuredPreview],
	execute: ({ element }) =>
		Stream.callback<typeof Message.MeasuredPreview.Type>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const measure = (width: number) => {
						if (Number.isFinite(width) && width > 0)
							Queue.offerUnsafe(
								queue,
								Message.MeasuredPreview({
									widthPx: Math.max(100, Math.floor(width / 100) * 100),
								}),
							)
					}
					measure(element.getBoundingClientRect().width)
					const observer = new ResizeObserver((entries) =>
						Arr.forEach(entries, (entry) => measure(entry.contentRect.width)),
					)
					observer.observe(element)
					return observer
				}),
				(observer) => Effect.sync(() => observer.disconnect()),
			).pipe(Effect.flatMap(() => Effect.never)),
		),
})

/** One autocomplete value lookup over the board's window. */
export const FetchAutocomplete = Command.define("FetchWidgetEditorAutocomplete", {
	args: { key: Schema.String, lookup: AutocompleteLookup, window: TimeWindow },
	messages: [Message.CompletedFetchAutocomplete],
	execute: ({ key, lookup, window }) =>
		autocompleteLookup(lookup, window).pipe(
			settleTo((result) => Message.CompletedFetchAutocomplete({ key, lookup, result })),
		),
})

export const FetchWidgetSession = fetchSessionGrants(
	"FetchWidgetEditorSession",
	Message.CompletedFetchSession,
)

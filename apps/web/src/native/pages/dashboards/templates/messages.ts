// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The template gallery's messages, and the Commands that answer with them. */
import { DashboardTemplateId } from "@maple/domain/http"
import { Command, Mount, UiSchema } from "@effect/ui"
import { SEARCH_DEBOUNCE } from "@maple/views/data/timing.helpers"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Clock, Duration, Effect, Queue, Record as Rec, Schema, Stream } from "effect"
import type { OrgCollections } from "../../../../data/collections/org-collections"
import { awaitTxid } from "../../../../page/dashboards/kit/store"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { ListDashboardTemplates } from "../../../queries/dashboard-templates"
import { ReadinessFilter } from "./data"

export const TemplatesMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	/** The URL's selection as last read: a new one drops the old preview and parameters. */
	ReadSelection: { templateId: Schema.NullOr(Schema.String) },
	/** The catalogue answered: a selection it resolves arms its preview. */
	ChangedTemplates: {},
	ElapsedPreviewDelay: { generation: Schema.Number },
	ElapsedParameterDebounce: { generation: Schema.Number },
	MeasuredPreview: { width: Schema.Number },
	ChangedSearchDraft: { value: Schema.String },
	ElapsedSearchDebounce: { generation: Schema.Number },
	ChangedFilter: { filter: ReadinessFilter },
	ClickedTemplate: { templateId: Schema.String },
	/** The sheet's close, Escape or backdrop: the selection clears. */
	ClosedPanelSheet: {},
	ClickedRetry: {},
	ChangedParameter: { key: Schema.String, value: Schema.String },
	ClickedCreate: { templateId: Schema.String },
	SucceededCreate: { id: Schema.String, name: Schema.String, txid: Schema.NullOr(Schema.String) },
	FailedCreate: { failure: LoadFailure },
})
export type TemplatesMessage = typeof TemplatesMessage.Type
const Msg = TemplatesMessage

export const ReadTemplatesClock = Command.make("templates/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs })),
)

/** A template must stay selected this long before its preview queries. */
export const WaitPreviewDelay = Command.make(
	"templates/WaitPreviewDelay",
	{ args: { generation: Schema.Number } },
	({ generation }) =>
		Effect.as(Effect.sleep(Duration.millis(250)), Msg.ElapsedPreviewDelay({ generation })),
)

/** A parameter edit settles for 300 ms (the search box's debounce) before the preview asks again. */
export const WaitParameterDebounce = Command.make(
	"templates/WaitParameterDebounce",
	{ args: { generation: Schema.Number } },
	({ generation }) =>
		Effect.as(Effect.sleep(Duration.millis(300)), Msg.ElapsedParameterDebounce({ generation })),
)

export const DebounceTemplatesSearch = Command.make(
	"templates/DebounceSearch",
	{ args: { generation: Schema.Number } },
	({ generation }) => Effect.as(Effect.sleep(SEARCH_DEBOUNCE), Msg.ElapsedSearchDebounce({ generation })),
)

const decodeTemplateId = Schema.decodeUnknownEffect(DashboardTemplateId)

/** The dashboard is created now; its txid is reconciled in the background. */
export class CreateFromTemplate extends Command.Service<CreateFromTemplate>()(
	"templates/CreateFromTemplate",
	{
		args: { templateId: Schema.String, parameters: Schema.Record(Schema.String, Schema.String) },
		success: TemplatesMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ templateId, parameters }) =>
					Effect.flatMap(decodeTemplateId(templateId), (template_id) =>
						client.dashboards.instantiateTemplate({
							params: { template_id },
							payload: Rec.keys(parameters).length > 0 ? { parameters } : {},
						}),
					).pipe(
						Effect.match({
							onSuccess: (created) =>
								Msg.SucceededCreate({
									id: created.id,
									name: created.name,
									txid: created.txid ?? null,
								}),
							onFailure: (error) => Msg.FailedCreate({ failure: toLoadFailure(error) }),
						}),
					),
		),
	)
}

/** Try again: the catalogue is read again. */
export class RetryTemplates extends Command.Service<RetryTemplates>()("templates/RetryTemplates", {
	args: ListDashboardTemplates.args,
	invalidates: (args) => [ListDashboardTemplates.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Waits for the new row on the shape stream; nothing waits on it. */
export class AwaitCreatedDashboard extends Command.Service<AwaitCreatedDashboard>()(
	"templates/AwaitCreatedDashboard",
	{ args: { orgId: Schema.String, txid: Schema.NullOr(Schema.String) } },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<OrgCollections>(),
			(context) =>
				({ orgId, txid }) =>
					awaitTxid(orgId, txid ?? undefined).pipe(Effect.provideContext(context)),
		),
	)
}

/** The preview grid's width picks the column count. */
export const MeasurePreview = Mount.makeStream("templates/MeasurePreview", {}, (element: HTMLElement) =>
	Stream.callback<TemplatesMessage>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				Queue.offerUnsafe(
					queue,
					Msg.MeasuredPreview({ width: element.getBoundingClientRect().width }),
				)
				const observer = new ResizeObserver((entries) => {
					const entry = entries.at(-1)
					if (entry !== undefined)
						Queue.offerUnsafe(queue, Msg.MeasuredPreview({ width: entry.contentRect.width }))
				})
				observer.observe(element)
				return observer
			}),
			(observer) => Effect.sync(() => observer.disconnect()),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

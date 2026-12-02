import { Schema, Array as Arr, Record as Rec } from "effect"
import { AsyncData, Command, Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import { ResolveThemeColors } from "@maple/views/charts/theme-colors"
import { Message as ToolMessage } from "../../page/agent-sessions/tool/message"
import { Model as ToolModel } from "../../page/agent-sessions/tool/model"
import { init as toolInit, update as toolUpdate } from "../../page/agent-sessions/tool/update"
import { toolDetailBody } from "../../page/agent-sessions/tool/view"
import { GRID_TOKENS } from "../../page/agent-sessions/tool/view-charts"
import { contextOf as detailContextOf, settle as settleDetail } from "../agent-tools-detail"
import { DETAIL_TOOLS } from "../agent-tools-detail-fixture"
import type { Resources } from "../../platform/resources"
import * as Toast from "@maple/views/ui/toast"
import { ViewerFlags, viewerFlags } from "../viewer-flags"
import { defineLabWithFlags } from "../define"
import { foldLabToasts, initLabToasts, labRoot } from "../toasts"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

// `/lab/agent-tool`: the tool detail page and its error modal over the synthetic week's failure
// groups. Its reads are answered from the fixture.

const WIDTHS = [
	{ label: "Full", value: null },
	{ label: "1400px", value: 1400 },
	{ label: "1100px", value: 1100 },
	{ label: "820px", value: 820 },
] as const

const Model = Schema.Struct({
	detail: ToolModel,
	detailTool: Schema.Literals(DETAIL_TOOLS),
	/** "errors loading": the Errors table as it draws before its read answers. */
	isErrorsLoading: Schema.Boolean,
	width: Schema.NullOr(Schema.Number),
	timeZone: Schema.String,
	toasts: Toast.Model,
})
type Model = typeof Model.Type

const Message = defineMessageUnion({
	GotDetailMessage: { message: ToolMessage },
	ClickedDetailTool: { tool: Schema.Literals(DETAIL_TOOLS) },
	ToggledErrorsLoading: {},
	ClickedWidth: { width: Schema.NullOr(Schema.Number) },
	GotToastMessage: { message: Toast.Message },
})
type Message = typeof Message.Type

type Return = Readonly<{ model: Model; commands?: ReadonlyArray<Command.Command<Message, never, Resources>> }>

const foldToasts = foldLabToasts<Model, Message>((message) => Message.GotToastMessage({ message }))

/** The detail page entered on `tool`, its reads answered; the lab's Commands carry the rest. */
const enterDetail = (tool: (typeof DETAIL_TOOLS)[number], timeZone: string, previous?: ToolModel) => {
	// The toolbar filters carry over; the theme read stays, since its Mount does not run again.
	const search = {
		service: previous?.search.service,
		env: previous?.search.env,
		model: previous?.search.model,
	}
	const entered = toolInit({ toolName: tool, search }, detailContextOf(timeZone))
	const carried =
		previous === undefined
			? entered
			: { ...entered, model: { ...entered.model, themeColors: previous.themeColors } }
	const settled = settleDetail(carried, timeZone)
	return {
		detail: settled.model,
		commands: Command.mapMessages(settled.commands, (message) => Message.GotDetailMessage({ message })),
	}
}

const init = (flags: ViewerFlags): Return => {
	const detail = enterDetail("submit_candidate", flags.timeZone)
	return {
		model: {
			detail: detail.detail,
			detailTool: "submit_candidate",
			isErrorsLoading: false,
			width: null,
			timeZone: flags.timeZone,
			toasts: initLabToasts(),
		},
		commands: detail.commands,
	}
}

const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		GotDetailMessage: ({ message: inner }) => {
			const settled = settleDetail(
				toolUpdate(model.detail, inner, detailContextOf(model.timeZone)),
				model.timeZone,
			)
			return {
				model: { ...model, detail: settled.model },
				commands: Command.mapMessages(settled.commands, (message) =>
					Message.GotDetailMessage({ message }),
				),
			}
		},
		// A different tool is a fresh page: its group, session and variant are not carried over.
		ClickedDetailTool: ({ tool }) => {
			const entered = enterDetail(tool, model.timeZone, model.detail)
			return {
				model: { ...model, detail: entered.detail, detailTool: tool },
				commands: entered.commands,
			}
		},
		ToggledErrorsLoading: () => ({ model: { ...model, isErrorsLoading: !model.isErrorsLoading } }),
		ClickedWidth: ({ width }) => ({ model: { ...model, width } }),
		GotToastMessage: ({ message: inner }) => foldToasts(model, inner),
	})

const toggleClass = (isActive: boolean): string =>
	isActive
		? "rounded-sm border border-border bg-accent px-2 py-1 text-xs"
		: "rounded-sm border border-border px-2 py-1 text-xs text-muted-foreground"

const labButton = (h: HtmlBuilder<Message>, label: string, isActive: boolean, onClick: Message): Html =>
	h.button([h.Class(toggleClass(isActive)), h.Type("button"), h.OnClick(onClick)], [label])

/** The search as the lab prints it: the keys set, in the page's order. */
const searchJson = (model: Model): string =>
	encodeJson(
		Rec.fromEntries(
			Arr.filter(
				// @effect-diagnostics-next-line preferEffectRecord:off -- not a record type; Rec.toEntries would need a cast
				Object.entries(model.detail.search),
				([key, value]) => value !== undefined && key !== "timePreset",
			),
		),
	)

/** The detail page without the route's time controls, the Errors read held while "errors loading". */
const detailPage = Submodel.defineView<
	ToolModel,
	ToolMessage,
	Readonly<{ timeZone: string; isErrorsLoading: boolean }>
>((detail, inputs, h) =>
	h.div(
		[h.Class("contents"), h.OnMount(ResolveThemeColors({ tokens: GRID_TOKENS }))],
		[
			toolDetailBody(
				h,
				inputs.isErrorsLoading
					? { ...detail, errors: { ...detail.errors, data: AsyncData.Loading() } }
					: detail,
				{ timeZone: inputs.timeZone, isRoute: false },
			),
		],
	),
)

const page = (model: Model, h: HtmlBuilder<Message>): Html =>
	h.div(
		[h.Class("flex flex-col gap-4 p-6")],
		[
			h.div(
				[h.Class("flex flex-wrap items-center gap-2")],
				[
					...Arr.map(WIDTHS, (option) =>
						labButton(
							h,
							option.label,
							model.width === option.value,
							Message.ClickedWidth({ width: option.value }),
						),
					),
					h.span([h.Class("w-4")], []),
					...Arr.map(DETAIL_TOOLS, (tool) =>
						labButton(h, tool, model.detailTool === tool, Message.ClickedDetailTool({ tool })),
					),
					labButton(h, "errors loading", model.isErrorsLoading, Message.ToggledErrorsLoading()),
					h.span([h.Class("ml-2 font-mono text-2xs text-muted-foreground")], [searchJson(model)]),
				],
			),
			h.div(
				[
					h.Class("@container/page min-w-0 overflow-hidden rounded-lg border border-border"),
					...(model.width === null ? [] : [h.Style({ width: `${model.width}px` })]),
				],
				[
					h.submodel({
						slotId: "lab-agent-tools-detail",
						model: model.detail,
						view: detailPage,
						viewInputs: { timeZone: model.timeZone, isErrorsLoading: model.isErrorsLoading },
						toParentMessage: (message: ToolMessage) => Message.GotDetailMessage({ message }),
					}),
				],
			),
		],
	)

const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	labRoot(h, model.toasts, (message) => Message.GotToastMessage({ message }), page(model, h))

export const lab = defineLabWithFlags("Agent tool", {
	Model,
	Flags: ViewerFlags,
	flags: viewerFlags,
	init,
	update,
	view,
})

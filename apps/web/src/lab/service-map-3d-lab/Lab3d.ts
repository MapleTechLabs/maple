// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Html } from "@effect/ui/html"
import * as Policy from "@maple/domain/policy"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { pageBodyStyles, pageContentStyles } from "@maple/views/ui/page-layout.styles"
import { Array as Arr, Option } from "effect"
import { ViewportView } from "../../native/pages/service-map/Scene3dView"
import {
	AnswerScene,
	initLab3d,
	Lab3dMessage as Message,
	type Lab3dModel as Model,
	Lab3dModel,
	Lab3dProps,
	sceneStep,
} from "./model"
import { inspector } from "./view-inspector"
import { inventory, topology } from "./view-inventory"

// The page body: the title bar, then viewport and rail.

const titleBar = (h: Html.H<Message>) =>
	h.div
		.class("flex shrink-0 flex-wrap items-center justify-between gap-3 border-b px-5 py-4")
		.children(
			h.div(
				h.div
					.class("flex items-center gap-3")
					.children(
						h.h1
							.class("font-display text-lg font-semibold tracking-tight")
							.children("Service map"),
						h.span
							.class("rounded-sm border px-1.5 py-0.5 text-3xs text-muted-foreground")
							.children("Isometric lab"),
					),
				h.p
					.class("mt-1 text-xs text-muted-foreground")
					.children("Every service a machine, every call a belt."),
			),
			h.div
				.class("flex items-center gap-2 text-2xs text-muted-foreground")
				.children(
					StatusDot(h, { tone: "custom", className: "bg-muted-foreground" }),
					"Sample topology",
					h.span
						.class("ml-2 border-l pl-3")
						.children(`${topology.nodes.length} nodes · ${topology.edges.length} connections`),
				),
		)

const Lab3dDef = Html.component({
	name: "ServiceMap3dLab",
	props: Lab3dProps,
	model: Lab3dModel,
	message: Message,
})

const view = (h: Html.H<Message>, model: Model, reducedMotion: boolean) => {
	const selectedId = model.selectedId
	const selected =
		selectedId === null
			? undefined
			: Option.getOrUndefined(Arr.findFirst(topology.nodes, (node) => node.id === selectedId))
	return h.div.attrs({ class: pageBodyStyles, "data-slot": "page-body" }).children(
		h.main.attrs({ class: pageContentStyles, "data-slot": "page-content", id: "main-content" }).children(
			h.div.class("flex h-full min-h-0 flex-col overflow-y-auto xl:overflow-hidden").children(
				titleBar(h),
				h.div.class("grid flex-1 grid-cols-1 xl:min-h-0 xl:grid-cols-[minmax(0,1fr)_256px]").children(
					h.div.class("h-[600px] min-h-0 xl:h-auto").children(
						ViewportView(h, {
							model: model.scene,
							topology,
							selectedId: model.selectedId,
							reducedMotion,
							sample: true,
							grants: Policy.allPermissions,
							toMessage: (message) => Message.GotSceneMessage({ message }),
						}),
					),
					selected === undefined ? inventory(h, model) : inspector(h, selected),
				),
			),
		),
	)
}

/** The lab page: the viewport over the sample topology, its world in memory. */
export const Lab3d = Lab3dDef.make({
	init: ($) => $.set(initLab3d()),
	update: {
		GotSceneMessage: ($, { message }) => {
			const next = sceneStep($.model, message, $.props.failSaves)
			return next.answer === null
				? $.set(next.model)
				: $.set(next.model).run(AnswerScene.make({ message: next.answer }))
		},
		ClickedNode: ($, { nodeId }) => $.evolve({ selectedId: nodeId }),
		ChangedQuery: ($, { value }) => $.evolve({ query: value }),
	},
	view: (h, model) => view(h, model, h.props.reducedMotion),
})

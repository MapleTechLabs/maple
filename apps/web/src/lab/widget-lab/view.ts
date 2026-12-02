import type { Html, HtmlBuilder } from "foldkit/html"
import { dashboardPage } from "../../page/kit/dashboard-page"
import * as ToastView from "@maple/views/ui/toast-view"
import { labShellView } from "../app-shell"
import { labTiles } from "./LabTiles"
import { Message, type Model } from "./model"
import { copyScenarios } from "./view-copy"
import { Array as Arr } from "effect"

type H = HtmlBuilder<Message>

const NAV_ITEMS: ReadonlyArray<readonly [string, string]> = [
	["copy", "Copy"],
	["stat", "Stat"],
	["gauge", "Gauge"],
	["sparkline", "Sparkline"],
	["chart", "Chart"],
	["stress", "Stress"],
	["table", "Table"],
	["list", "List"],
	["pie", "Pie"],
	["funnel", "Funnel"],
	["funnel-dropoff", "Drop-off"],
	["paths", "Paths"],
	["hbar", "Horizontal Bar"],
	["histogram", "Histogram"],
	["heatmap", "Heatmap"],
	["markdown", "Markdown"],
]

const section = (
	h: H,
	id: string,
	title: string,
	description: string,
	minColWidth: number,
	children: ReadonlyArray<Html>,
): Html =>
	h.section(
		[h.Id(id), h.Class("flex flex-col gap-3 scroll-mt-20")],
		[
			h.div(
				[h.Class("flex flex-col gap-0.5")],
				[
					h.h2([h.Class("text-lg font-semibold")], [title]),
					h.p([h.Class("text-xs text-muted-foreground")], [description]),
				],
			),
			h.div(
				[
					h.Class("grid gap-4"),
					h.Style({ "grid-template-columns": `repeat(auto-fill,minmax(${minColWidth}px,1fr))` }),
				],
				children,
			),
		],
	)

const pageContent = (h: H, model: Model): Html =>
	dashboardPage(h, {}, [
		h.div(
			[h.Class("flex flex-col gap-8 pb-12")],
			[
				h.nav(
					[
						h.Class(
							"sticky top-0 z-10 -mx-4 flex items-center gap-3 bg-background px-4 py-2 shadow-rule-bottom",
						),
					],
					// The anchors scroll sideways when tight; the View/Edit toggle sits above the tiles.
					[
						h.div(
							[
								h.Class(
									"flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]",
								),
							],
							Arr.map(NAV_ITEMS, ([id, label]) =>
								h.a(
									[
										h.Href(`#${id}`),
										h.Class(
											"shrink-0 whitespace-nowrap rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-surface-sunken active:bg-surface-sunken hover:text-foreground active:text-foreground",
										),
									],
									[label],
								),
							),
						),
					],
				),
				section(
					h,
					"copy",
					"Copy",
					"The shared CopyButton. Polish: the check draws rather than pops, the label crossfade never changes the button width, and the error branch reads as a failure.",
					240,
					copyScenarios(h, model),
				),
				labTiles(h),
			],
		),
	])

/** The real shell around the lab, then the toast regions. */
export const view = (model: Model, h: H): Html =>
	h.div(
		[h.Id("app")],
		[
			...labShellView(h, model.shell, (message) => Message.GotShellMessage({ message }), {
				currentPath: "/lab/widgets",
				breadcrumbs: [{ label: "Widget Lab" }],
				page: () => pageContent(h, model),
			}),
			...ToastView.regions(h, model.toasts, (message) => Message.GotToastMessage({ message })),
		],
	)

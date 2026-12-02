import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import type * as Zone from "../../page/infra-integrations/cloudflare/zone/model"
import { zonePage } from "../../page/infra-integrations/cloudflare/zone/view"
import type * as Shell from "../../shell"
import { segmentedSelect } from "@maple/views/ui/segmented-select"
import { LAB_PAGES, Message, type Model, PAGE_LABEL } from "./model"
import { Array as Arr } from "effect"

type H = HtmlBuilder<Message>

const zoneView = Submodel.defineView<Zone.Model, Zone.Message, Readonly<{ timeZone: string }>>(
	(model, inputs, h) => zonePage(h, model, inputs.timeZone, { isTimed: false, hasFilters: false }),
)

export const view = (model: Model, h: H): Html =>
	h.submodel({
		slotId: "cloudflare-lab-zone",
		model: model.zone,
		view: zoneView,
		viewInputs: { timeZone: model.timeZone },
		toParentMessage: (message) => Message.GotZoneMessage({ message }),
	})

/** The floating "Lab page" pivot, before the shell in `#app`. */
export const toolbar = (model: Model, h: H): Html =>
	h.div(
		[
			h.Class(
				"fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-lg border bg-popover px-3 py-2 shadow-popup",
			),
		],
		[
			h.span([h.Class("font-mono text-2xs text-muted-foreground")], ["Cloudflare lab"]),
			segmentedSelect(h, {
				size: "xs",
				ariaLabel: "Lab page",
				options: Arr.map(LAB_PAGES, (value) => ({ value, label: PAGE_LABEL[value] })),
				value: model.page,
				onChange: (page) => Message.ClickedLabPage({ page }),
			}),
		],
	)

export const breadcrumbs = (_model: Model): ReadonlyArray<Shell.BreadcrumbEntry> => [
	{ label: "Infrastructure" },
	{ label: "Cloudflare" },
	{ label: "maple.dev" },
]

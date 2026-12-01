// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { parityDifference } from "../../parity/render"
import * as FilterSections from "../../ui/filters/filter-sections"
import { logsStreamToolbar } from "../../ui/logs/logs-stream-toolbar"
import * as FoldkitPopover from "../../ui/popover"
import * as FoldkitTooltip from "../../ui/tooltip"
import {
	FilterSectionsMessage,
	FilterSectionsModel,
	initFilterSections,
	updateFilterSections,
} from "../filters/FilterSections"
import { Popover, PopoverEvents } from "../Popover"
import { LogsStreamToolbar } from "./LogsStreamToolbar"

const OPTIONS = [
	{ name: "http.route", count: 40 },
	{ name: "cloud.region", count: 12 },
]

describe("logs toolbar parity", () => {
	it("closed: no pins, pins (one missing from the offer), wrapped and comfortable", async () => {
		for (const over of [
			{ pinnedColumns: [], wrap: false, density: "compact" as const },
			{
				pinnedColumns: ["http.route", "gone.key"],
				wrap: true,
				density: "comfortable" as const,
				className: "ml-auto",
			},
		]) {
			expect(
				await parityDifference(
					(h) =>
						logsStreamToolbar(h, {
							tooltip: FoldkitTooltip.init("logs-toolbar-tooltip"),
							toTooltipMessage: () => "tooltip",
							columnsPopover: FoldkitPopover.init("logs-columns-popover"),
							toColumnsPopoverMessage: () => "popover",
							columnOptions: OPTIONS,
							onToggleColumn: () => "column",
							sections: FilterSections.init(),
							toSectionsMessage: () => "sections",
							onToggleWrap: "wrap",
							onToggleDensity: "density",
							...over,
						}),
					(h) =>
						LogsStreamToolbar(h, {
							isColumnsOpen: false,
							onRequestOpenColumns: "open",
							onRequestCloseColumns: "close",
							columnOptions: OPTIONS,
							onToggleColumn: () => "column",
							sections: initFilterSections(),
							toSectionsMessage: () => "sections",
							onToggleWrap: "wrap",
							onToggleDensity: "density",
							...over,
						}),
				),
			).toBeNull()
		}
	})
})

const HostMessage = UiSchema.TaggedEnum({
	RequestedOpenColumns: {},
	RequestedCloseColumns: {},
	ToggledColumn: { key: Schema.String },
	GotSections: { message: FilterSectionsMessage },
	ToggledWrap: {},
	ToggledDensity: {},
})

const Host = Html.component({
	name: "LogsToolbarHost",
	props: Schema.Struct({
		offered: Schema.Array(Schema.Struct({ name: Schema.String, count: Schema.Number })),
	}),
	model: Schema.Struct({
		open: Schema.Boolean,
		pinned: Schema.Array(Schema.String),
		sections: FilterSectionsModel,
		wrap: Schema.Boolean,
		comfortable: Schema.Boolean,
	}),
	message: HostMessage,
}).make({
	init: () => ({
		open: false,
		pinned: [],
		sections: initFilterSections(),
		wrap: false,
		comfortable: false,
	}),
	update: {
		RequestedOpenColumns: ($) => $.evolve({ open: true }),
		RequestedCloseColumns: ($) => $.evolve({ open: false }),
		ToggledColumn: ($, { key }) =>
			$.evolve({
				pinned: $.model.pinned.includes(key)
					? Arr.filter($.model.pinned, (k) => k !== key)
					: [...$.model.pinned, key],
			}),
		GotSections: ($, { message }) => {
			const next = updateFilterSections($.model.sections, message)
			return $.evolve({ sections: next.model }).run(...next.commands)
		},
		ToggledWrap: ($) => $.evolve({ wrap: !$.model.wrap }),
		ToggledDensity: ($) => $.evolve({ comfortable: !$.model.comfortable }),
	},
	view: (h, model) =>
		h.main.children(
			LogsStreamToolbar(h, {
				isColumnsOpen: model.open,
				onRequestOpenColumns: HostMessage.RequestedOpenColumns(),
				onRequestCloseColumns: HostMessage.RequestedCloseColumns(),
				columnOptions: h.props.offered,
				pinnedColumns: model.pinned,
				onToggleColumn: (key) => HostMessage.ToggledColumn({ key }),
				sections: model.sections,
				toSectionsMessage: (message) => HostMessage.GotSections({ message }),
				wrap: model.wrap,
				onToggleWrap: HostMessage.ToggledWrap(),
				density: model.comfortable ? "comfortable" : "compact",
				onToggleDensity: HostMessage.ToggledDensity(),
			}),
		),
})

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const { role } = HtmlLocator
const columns = role("button", { name: "Pin attributes as columns" })

describe("logs toolbar scene", () => {
	it("the picker opens on its request; a key pinned there shows its count on the button", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Host, { offered: OPTIONS })
				s.expect(columns)
					.toHaveAttribute("aria-expanded", "false")
					.childEmit(Popover, "logs-columns-popover", PopoverEvents.RequestedOpen())
					.expect(columns)
					.toHaveAttribute("aria-expanded", "true")
					.click(role("checkbox", { name: "http.route" }))
					.expect(Locator.inside(columns, Locator.attr("data-slot", "badge")))
					.toHaveText("1")
			}),
		))

	it("an empty offer says so; wrap and density toggle their pressed state", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Host, { offered: [] })
				s.childEmit(Popover, "logs-columns-popover", PopoverEvents.RequestedOpen())
					.expect(Locator.text("No attribute keys in this window"))
					.toExist()
					.click(role("button", { name: "Wrap long log lines" }))
					.expect(role("button", { name: "Wrap long log lines" }))
					.toHaveAttribute("aria-pressed", "true")
					.click(role("button", { name: "Toggle comfortable row density" }))
					.expect(role("button", { name: "Toggle comfortable row density" }))
					.toHaveAttribute("aria-pressed", "true")
			}),
		))
})

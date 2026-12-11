// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, Schema, type Scope } from "effect"
import { describe, it } from "vitest"
import {
	FilterSectionsMessage,
	FilterSectionsModel,
	initFilterSections,
	updateFilterSections,
} from "../filters/FilterSections"
import { Menu, MenuEvents } from "../Menu"
import { Popover, PopoverEvents } from "../Popover"
import { LogsStreamToolbar } from "./LogsStreamToolbar"

const OPTIONS = [
	{ name: "http.route", count: 40 },
	{ name: "cloud.region", count: 12 },
]

const HostMessage = UiSchema.TaggedEnum({
	RequestedOpenColumns: {},
	RequestedCloseColumns: {},
	ToggledColumn: { key: Schema.String },
	GotSections: { message: FilterSectionsMessage },
	ToggledWrap: {},
	ToggledDensity: {},
	ChoseExport: { format: Schema.String },
})

const Host = Html.component({
	name: "LogsToolbarHost",
	props: Schema.Struct({
		offered: Schema.Array(Schema.Struct({ name: Schema.String, count: Schema.Number })),
		exportCount: Schema.optional(Schema.Number),
	}),
	model: Schema.Struct({
		open: Schema.Boolean,
		pinned: Schema.Array(Schema.String),
		sections: FilterSectionsModel,
		wrap: Schema.Boolean,
		comfortable: Schema.Boolean,
		exported: Schema.String,
	}),
	message: HostMessage,
}).make({
	init: () => ({
		open: false,
		pinned: [],
		sections: initFilterSections(),
		wrap: false,
		comfortable: false,
		exported: "none",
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
		ChoseExport: ($, { format }) => $.evolve({ exported: format }),
	},
	view: (h, model) =>
		h.main.children(
			h.output.children(`exported: ${model.exported}`),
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
				exportCount: h.props.exportCount ?? 0,
				onExport: (format) => HostMessage.ChoseExport({ format }),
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

	it("Export is off with no rows loaded; a pick in its menu names the format", () =>
		expectSteps(
			Effect.gen(function* () {
				const exportButton = role("button", { name: "Export the loaded rows" })
				const empty = yield* HtmlScene.make(Host, { offered: [] })
				empty.expect(exportButton).toBeDisabled()
				const s = yield* HtmlScene.make(Host, { offered: [], exportCount: 2 })
				s.expect(exportButton)
					.toExist()
					.childEmit(Menu, "logs-export-menu", MenuEvents.SelectedItem({ value: "csv" }))
					.expect(Locator.text("exported: csv"))
					.toExist()
			}),
		))
})

// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The app's delegated tooltip, open on one trigger, held to what the Foldkit host draws
// (`../ui/tooltip-host` `view`): `__parity__/tooltip-host-<state>.html`.
import { Mount } from "@effect/ui"
import { Array as Arr, Stream } from "effect"
import { describe, expect, it } from "vitest"
import { effectUiHtml, foldkitHtml } from "../parity/render"
import * as TooltipHost from "../ui/tooltip-host"
import { TooltipHostPortal } from "./TooltipHostView"

type Shown = TooltipHost.Model["shown"][string]

const base: Shown = { text: "Copy trace id", isIconButton: false, side: "top" }

const STATES: ReadonlyArray<Readonly<{ name: string; shown: Shown }>> = [
	{ name: "text", shown: base },
	{ name: "icon-button", shown: { ...base, isIconButton: true } },
	{
		name: "titled",
		shown: {
			...base,
			title: "Error rate",
			icon: "CircleWarningIcon",
			tone: "crit",
			text: "Over 5% for 10m",
		},
	},
	{
		name: "rows",
		shown: {
			...base,
			title: "checkout",
			rows: [
				{ label: "p95", value: "412 ms" },
				{ label: "Errors", value: "3.1%", tone: "crit" },
			],
			footer: "Click to open",
		},
	},
	{ name: "person", shown: { ...base, person: { name: "Jane Cooper", detail: "jane@acme.com" } } },
]

const TRIGGER = "trace-copy"

const modelOf = (shown: Shown): TooltipHost.Model => {
	const initial = TooltipHost.init("tooltip")
	return {
		...initial,
		tooltip: { ...initial.tooltip, isOpen: true, triggerId: TRIGGER },
		shown: { [TRIGGER]: shown },
	}
}

const NoMount = Mount.makeStream("NoTooltipMount", {}, (): Stream.Stream<string> => Stream.empty)

describe("tooltip host parity", () => {
	Arr.forEach(STATES, (state) => {
		it(`${state.name}: the Foldkit baseline`, async () => {
			const html = await foldkitHtml<TooltipHost.Message>((h) =>
				TooltipHost.view(h, modelOf(state.shown), (message) => message),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/tooltip-host-${state.name}.html`)
		})
		it(`${state.name}: the Effect UI portal holds it`, async () => {
			const html = await effectUiHtml((h) =>
				h.div
					.attrs({ class: "contents", "data-slot": "tooltip-host" })
					.children(TooltipHostPortal(h, modelOf(state.shown), NoMount(), "escape")),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/tooltip-host-${state.name}.html`)
		})
	})
})

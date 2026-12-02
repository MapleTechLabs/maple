// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Html } from "@effect/ui/html"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Array as Arr, Schema } from "effect"
import { DashboardPage } from "../../native/kit/DashboardPage"
import { AppRoute } from "../../route"
import { labShellPage } from "../native-lab"
import { nativeShellLab } from "../native-shell-lab"
import { LAB_ENTRIES, type LabEntry as RegistryEntry } from "../registry"

// `/lab`: every lab and bench surface, read from the registry.

const SECTIONS: ReadonlyArray<{ kind: RegistryEntry["kind"]; title: string; blurb: string }> = [
	{
		kind: "lab",
		title: "Labs",
		blurb: "Component galleries over fixture data. Open one, change the component, watch it re-render.",
	},
	{
		kind: "bench",
		title: "Benches",
		blurb: "Synthetic perf harnesses. Open them in a foreground tab when measuring by hand.",
	},
]

const EntryCard = <M>(h: Html.H<M>, entry: RegistryEntry) =>
	h.li.key(entry.path).children(
		h.a
			.attrs({
				href: entry.path,
				class: "flex h-full flex-col gap-1 rounded-md border bg-card p-3 hover:bg-surface-sunken active:bg-surface-sunken",
			})
			.children(
				h.span
					.class("flex items-baseline justify-between gap-2")
					.children(
						h.span.class("text-sm font-medium").children(entry.title),
						h.span.class("font-mono text-2xs text-muted-foreground").children(entry.path),
					),
				h.span.class("text-xs text-muted-foreground").children(entry.description),
				...(entry.session === "required"
					? [
							h.span
								.class(
									"mt-1 self-start rounded-sm border px-1.5 py-0.5 text-3xs uppercase tracking-caption text-muted-foreground",
								)
								.children("Session required"),
						]
					: []),
			),
	)

const LabIndex = Html.component({
	name: "LabIndex",
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		DashboardPage(h, {}, [
			h.div.class("flex flex-col").children(
				h.div
					.class("border-b px-4 py-3")
					.children(
						h.h1.class("text-sm font-semibold").children("Lab"),
						h.p
							.class("text-xs text-muted-foreground")
							.children(
								"Dev-only surfaces. Everything here is a 404 in production and stays out of the startup bundle.",
							),
					),
				...Arr.map(SECTIONS, (section) =>
					h.section
						.key(section.kind)
						.class("border-b px-4 py-4")
						.children(
							Eyebrow(h, { variant: "label", as: "h2" }, [section.title]),
							h.p.class("mt-1 text-xs text-muted-foreground").children(section.blurb),
							h.ul.class("mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-3").children(
								...Arr.map(
									Arr.filter(LAB_ENTRIES, (entry) => entry.kind === section.kind),
									(entry) => EntryCard(h, entry),
								),
							),
						),
				),
			),
		]),
})

export const lab = nativeShellLab("Lab", {
	path: "/lab",
	items: ["index"],
	route: AppRoute.NotFound({ path: "/lab" }),
	orgId: "org_lab",
	stateBar: false,
	page: () => labShellPage("LabIndex", LabIndex, {}, [{ label: "Lab" }]),
})

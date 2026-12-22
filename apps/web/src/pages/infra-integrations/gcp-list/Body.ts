/** One view's band, search and table, and the projects strip (Effect UI), as the Foldkit `gcp/list/view`. */
import type { View } from "effect/ui"
import { formatPercentColumn } from "@maple/ui/lib/format"
import { Pressable } from "@maple/views/kit/Pressable"
import { RemovableChip } from "@maple/views/kit/RemovableChip"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { styleText } from "@maple/views/kit/style-text"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option, Order, String as Str } from "effect"
import { type GcpProjectHealth, type RowRules, sortByAttention } from "../model/gcp/list-model"
import type { GcpServiceView } from "../model/gcp/tabs"
import { SearchToolbar, type SearchToolbarOptions } from "../../../kit/InfraListParts"
import { type GcpBandSpec, gcpBand } from "./Band"
import { type GcpListMessage, GcpListMessage as Msg, type H } from "./def"

type Html = View.Content<GcpListMessage>

/** The route's search, or the lab's state. */
export type ListState = Readonly<{
	q?: string | undefined
	scope?: string | undefined
}>

export const RegionChip = (h: H, region: string) => {
	const label = `region ${region}`
	return HStack(h, { gap: "1.5", wrap: true })
		.attrs({ "aria-label": "Active filters" })
		.children(
			RemovableChip(h, { label, onRemove: Msg.ClickedClearRegion() }),
			TextLinkButton(h, { tone: "muted", isMono: true, size: "3xs", className: "ml-1" })
				.on("click", Msg.ClickedClearRegion())
				.children("Clear all"),
		)
}

/** The search over a view's table; the loading state draws it too, so the table keeps its place. */
export const ViewToolbar = (
	h: H,
	query: string | undefined,
	noun: string,
	options: Pick<SearchToolbarOptions<GcpListMessage>, "children" | "trailing"> = {},
) =>
	SearchToolbar(h, {
		id: "gcp-search",
		value: query ?? "",
		placeholder: `Filter ${noun}…`,
		onInput: (value) => Msg.ChangedSearch({ value }),
		onClear: Msg.ClickedClearSearch(),
		...options,
	})

/** One view's band, search and table; the band counts every row, the table what is left. */
export const ListBody = <R extends { readonly keys: ReadonlyArray<string> }, S extends string>(
	h: H,
	state: ListState,
	options: Readonly<{
		rows: ReadonlyArray<R>
		rules: RowRules<R, S>
		spec: GcpBandSpec<S>
		region: string | undefined
		noun: string
		order?: string
		title: string
		failed: boolean
		render: (rows: ReadonlyArray<R>, emptyMessage: string) => Html
	}>,
): ReadonlyArray<Html> => {
	const { rows, rules } = options
	const scope = Option.getOrUndefined(Arr.findFirst(rules.scopes, (candidate) => candidate === state.scope))
	const query = state.q ?? ""
	const needle = Str.toLowerCase(Str.trim(query))
	const shown = sortByAttention(
		rules,
		Arr.filter(
			rows,
			(row) =>
				(scope === undefined || rules.inScope(row, scope)) &&
				(needle === "" || Str.includes(needle)(Str.toLowerCase(Arr.join(row.keys, " ")))),
		),
	)
	const emptyMessage = options.failed
		? `Maple could not read the ${options.title} metrics. Reload to try again.`
		: rows.length === 0
			? `No ${options.title} metrics in this window`
			: `No ${options.noun} match these filters`
	return [
		gcpBand(h, {
			rows,
			rules,
			spec: options.spec,
			activeScope: scope,
			onScopeChange: (next) => Msg.ClickedScope({ scope: next }),
		}),
		ViewToolbar(h, query, options.noun, {
			trailing:
				shown.length === rows.length
					? `${rows.length} ${options.noun} · ${options.order ?? "problems first"}`
					: `${shown.length} of ${rows.length} ${options.noun}`,
			children: options.region === undefined ? [] : [RegionChip(h, options.region)],
		}),
		options.render(shown, emptyMessage),
	]
}

// The dot beside the name carries a warning; only a critical note keeps its colour in the text.

/** What a project's share counts, matching `gcpProjectShares`. */
export const SHARE_UNIT = {
	services: "of requests",
	pubsub: "of messages",
	cloudSql: "of instances",
	gke: "of workloads",
	computeEngine: "of instances",
	loadBalancing: "of load balancers",
} as const satisfies Record<GcpServiceView, string>

/** One cell per project, the biggest share first; a cell scopes to it. */
export const ProjectsStrip = (
	h: H,
	projects: ReadonlyArray<string>,
	share: ReadonlyMap<string, number>,
	counts: (project: string) => string,
	health: ReadonlyMap<string, GcpProjectHealth>,
	shareUnit: string,
) =>
	h.div.class("flex flex-col overflow-hidden rounded-md border md:flex-row").children(
		...Arr.map(
			Arr.sort(
				projects,
				Order.flip(Order.mapInput(Order.Number, (project: string) => share.get(project) ?? 0)),
			),
			(project) => {
				const fraction = share.get(project) ?? 0
				const projectHealth = health.get(project)
				const problem = projectHealth !== undefined && projectHealth.tone !== "ok"
				return Pressable(h, {
					className:
						"flex min-w-0 flex-1 flex-col gap-2 border-b px-4 py-3 text-left last:border-0 hover:bg-surface-sunken active:bg-surface-sunken md:border-b-0 md:border-l md:first:border-l-0",
				})
					.on("click", Msg.SelectedProject({ project }))
					.children(
						HStack(h, { gap: "2", as: "span" }).children(
							// A project with no connector health still gets a dot, neutral, so every name lines up.
							StatusDot(h, { tone: projectHealth?.tone ?? "neutral" }),
							Typography(h, {
								size: "xs",
								tone: "foreground",
								weight: "medium",
								mono: true,
								truncate: true,
							}).children(project),
							HStack(h, {
								gap: "1",
								align: "baseline",
								as: "span",
								className: "ml-auto whitespace-nowrap",
							}).children(
								Typography(h, { size: "2xs", tone: "foreground", numeric: true }).children(
									formatPercentColumn(fraction),
								),
								Typography(h, { size: "3xs", tone: "muted" }).children(shareUnit),
							),
						),
						h.span.class("block h-1 w-full overflow-hidden rounded-full bg-muted").children(
							h.span.attrs({
								class: "block h-full rounded-full bg-foreground-subtle",
								style: styleText({
									width: `${Num.ReducerMax.combine(Num.multiply(fraction, 100), fraction > 0 ? 1.5 : 0)}%`,
								}),
							}),
						),
						Typography(h, {
							truncate: true,
							mono: true,
							size: "3xs",
							tone: projectHealth?.tone === "crit" ? "error" : "muted",
						}).children(problem ? projectHealth.message : counts(project)),
					)
			},
		),
	)

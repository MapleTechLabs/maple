// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Source step (Effect UI), as `page/sources/new/view-picker`: every source in one searchable picker, grouped by what it is. */
import type { Html } from "@effect/ui/html"
import { isPushSourcePlatform, type PushSourcePlatform } from "@maple/primitives"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { CardButton } from "@maple/views/kit/CardButton"
import { Array as Arr, String as Str, Struct } from "effect"
import { HEALTH_TONE, overviewOf } from "../../../../page/integrations/derive"
import type { Statuses } from "../../../../page/integrations/model"
import { PLATFORMS, type PlatformMeta } from "../../../../page/sources/kit/platforms"
import type { DataIntegration } from "../../../../route/data-integrations"
import { PickerCard } from "../../../kit/PickerCard"
import { PlatformTile } from "../../../kit/SourceParts"
import { ConnectMessage as Msg } from "./messages"

type SourcePick = PushSourcePlatform | DataIntegration

/** WarpStream is a Prometheus target with its own setup, so it has no source platform of its own. */
const WARPSTREAM: PlatformMeta = {
	label: "WarpStream",
	description: "Cluster metrics via Prometheus",
	icon: "WarpStreamIcon",
}

export const integrationMeta = (integration: DataIntegration): PlatformMeta =>
	integration === "warpstream" ? WARPSTREAM : PLATFORMS[integration]

const GROUPS = ["code", "infrastructure", "cloud", "ai"] as const
type Group = (typeof GROUPS)[number]

const GROUP_TITLE = {
	code: "Your code",
	infrastructure: "Infrastructure",
	cloud: "Cloud and platforms",
	ai: "AI",
} as const satisfies Record<Group, string>

/** Where each source sits, in the order its group lists it. A new source does not compile until placed. */
const GROUP_OF = {
	nodejs: "code",
	python: "code",
	go: "code",
	java: "code",
	dotnet: "code",
	ruby: "code",
	php: "code",
	rust: "code",
	browser: "code",
	opentelemetry: "code",
	kubernetes: "infrastructure",
	docker: "infrastructure",
	host: "infrastructure",
	prometheus: "infrastructure",
	warpstream: "infrastructure",
	cloudflare: "cloud",
	aws: "cloud",
	gcp: "cloud",
	vercel: "cloud",
	railway: "cloud",
	planetscale: "cloud",
	supabase: "cloud",
	github: "cloud",
	claude_code: "ai",
	cloudflare_ai_gateway: "ai",
} as const satisfies Record<SourcePick, Group>

const PICKS: ReadonlyArray<SourcePick> = Struct.keys(GROUP_OF)

const metaOf = (pick: SourcePick): PlatformMeta =>
	isPushSourcePlatform(pick) ? PLATFORMS[pick] : integrationMeta(pick)

/** Push platforms create a source on their own page; integrations open their connect step. */
const selectOf = (pick: SourcePick): Msg =>
	isPushSourcePlatform(pick)
		? Msg.ClickedPushPlatform({ platform: pick })
		: Msg.ClickedIntegration({ integration: pick })

/** The search matches a source's name and what it collects, so "metrics" finds Prometheus. */
const matches = (pick: SourcePick, query: string): boolean => {
	const meta = metaOf(pick)
	return Str.includes(query)(Str.toLowerCase(`${meta.label} ${meta.description}`))
}

export type PickerInputs = Readonly<{ search: string; statuses: Statuses; nowMs: number }>

/** "Connected" on an integration that already feeds a source, toned by its health. */
const ConnectedBadge = (h: Html.H<Msg>, inputs: PickerInputs, pick: SourcePick) => {
	if (isPushSourcePlatform(pick)) return null
	const overview = overviewOf(inputs.statuses, inputs.nowMs, pick)
	if (overview?.kind !== "connected") return null
	return Badge(h, { variant: "meta", className: "shrink-0 gap-1.5" }).children(
		StatusDot(h, { tone: HEALTH_TONE[overview.health] }),
		"Connected",
	)
}

/** A language or SDK: its mark and name are the whole choice. */
const CompactCard = (h: Html.H<Msg>, pick: SourcePick) =>
	CardButton(h, { className: "flex items-center gap-2.5 px-2.5 py-2" })
		.key(pick)
		.on("click", selectOf(pick))
		.children(
			PlatformTile(h, metaOf(pick), "sm"),
			Typography(h, {
				size: "sm",
				weight: "medium",
				truncate: true,
				className: "min-w-0 flex-1",
			}).children(metaOf(pick).label),
		)

/** Everything else says what it collects under its name. */
const Card = (h: Html.H<Msg>, inputs: PickerInputs, pick: SourcePick) => {
	const meta = metaOf(pick)
	return PickerCard(h, {
		key: pick,
		leading: PlatformTile(h, meta),
		title: meta.label,
		description: meta.description,
		trailing: ConnectedBadge(h, inputs, pick),
		action: { onClick: selectOf(pick) },
	})
}

const GRID = {
	compact: "grid grid-cols-2 gap-2 @2xl/page:grid-cols-3 @5xl/page:grid-cols-5",
	card: "grid gap-2 @2xl/page:grid-cols-2 @5xl/page:grid-cols-3",
} as const

const Section = (h: Html.H<Msg>, inputs: PickerInputs, group: Group, picks: ReadonlyArray<SourcePick>) =>
	VStack(h, { gap: "3", as: "section" })
		.key(group)
		.children(
			Eyebrow(h, { as: "h2" }, [GROUP_TITLE[group]]),
			h.div
				.class(group === "code" ? GRID.compact : GRID.card)
				.children(
					Arr.map(picks, (pick) =>
						group === "code" ? CompactCard(h, pick) : Card(h, inputs, pick),
					),
				),
		)

export const PlatformPicker = (h: Html.H<Msg>, inputs: PickerInputs) => {
	const query = Str.toLowerCase(Str.trim(inputs.search))
	const shown = query === "" ? PICKS : Arr.filter(PICKS, (pick) => matches(pick, query))
	const clear = Msg.ChangedSearch({ value: "" })
	return VStack(h, { gap: "6" }).children(
		SearchInput(h, {
			id: "sources-new-search",
			value: inputs.search,
			placeholder: `Search ${PICKS.length} sources…`,
			ariaLabel: "Search sources",
			size: "default",
			className: "max-w-sm",
			onInput: (value) => Msg.ChangedSearch({ value }),
			onClear: clear,
		}),
		...(shown.length === 0
			? [
					FilteredEmpty(h, {
						noun: "sources",
						title: "No sources match",
						description: "Any OpenTelemetry SDK or collector can send to Maple.",
						onClear: clear,
						clearLabel: "Clear search",
						className: "py-10 md:py-12",
					}),
				]
			: Arr.flatMap(GROUPS, (group) => {
					const picks = Arr.filter(shown, (pick) => GROUP_OF[pick] === group)
					return picks.length === 0 ? [] : [Section(h, inputs, group, picks)]
				})),
	)
}

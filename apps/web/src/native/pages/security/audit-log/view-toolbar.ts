// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The audit log's filters (Effect UI): platform, category, outcome and actor, and the detection they make. */
import { AuditTrailCategory } from "@maple/domain/audit-trail"
import type { AuditTrailSourcesResponse } from "@maple/domain/http"
import type { Html } from "@effect/ui/html"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { CompactSearchInput } from "@maple/views/kit/CompactSearchInput"
import { Icon } from "@maple/views/kit/Icon"
import { NativeSelect } from "@maple/views/kit/NativeSelect"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { nativeOption } from "@maple/views/ui/native-select"
import { Array as Arr } from "effect"
import type { AsyncResult } from "effect/reactivity"
import {
	CATEGORY_LABEL,
	labelIn,
	OUTCOME_FILTERS,
	OUTCOME_LABEL,
	providerLabel,
} from "../../../../page/security/kit/audit-labels"
import { PanelToolbar } from "../../../kit/PanelToolbar"
import { ProviderMark } from "../AuditBrands"
import { ALL_PROVIDERS, alertHref, filterProviders, isFiltered, type Search } from "./derive"
import { AuditLogMessage as Msg, type SelectFilter } from "./messages"

type H = Html.H<Msg>

const PROVIDER_SELECT_ID = "security-audit-log-provider"

/** One filter as a native select: "All …" clears it. The URL holds the value it shows. */
const FilterSelect = (
	h: H,
	filter: SelectFilter,
	/** What the select filters, as a screen reader names it. */
	name: string,
	value: string | undefined,
	all: string,
	labels: Readonly<Record<string, string>>,
	values: ReadonlyArray<string>,
) =>
	NativeSelect(h, { size: "sm", value: value ?? "" }, [
		nativeOption("", all),
		...Arr.map(values, (option) => nativeOption(option, labelIn(labels, option))),
	])
		.attr("aria-label", name)
		.on("change", ({ value: next }) => Msg.ChangedFilter({ filter, value: next }))

/** A platform's mark beside its name, or "All platforms" alone, in the select and its list. */
const providerChoice = (h: H, value: string) =>
	value === ALL_PROVIDERS
		? ["All platforms"]
		: [
				HStack(h, { gap: "2", align: "center" }).children(
					ProviderMark(h, value),
					Typography(h, { truncate: true }).children(providerLabel(value)),
				),
			]

/** The platform filter: a Select rather than a native one, so each platform shows its mark. */
const ProviderSelect = (
	h: H,
	search: Search,
	sources: AsyncResult.AsyncResult<AuditTrailSourcesResponse, unknown>,
) => {
	const entries: ReadonlyArray<SelectEntry> = [
		{ _tag: "Item", item: { value: ALL_PROVIDERS, label: "All platforms" } },
		...Arr.map(filterProviders(sources, search), (provider): SelectEntry => ({
			_tag: "Item",
			item: { value: provider, label: providerLabel(provider) },
		})),
	]
	return Select(h, {
		key: PROVIDER_SELECT_ID,
		props: { id: PROVIDER_SELECT_ID, value: search.provider ?? ALL_PROVIDERS, entries },
		onEmit: {
			ChangedValue: ({ value }) =>
				Msg.ChangedFilter({ filter: "provider", value: value === ALL_PROVIDERS ? "" : value }),
		},
		view: (select) =>
			h.div.class("contents").children(
				...SelectView(h, select, {
					entries,
					ariaLabel: "Platform",
					size: "sm",
					className: "min-w-0",
					renderValue: (value) => providerChoice(h, value),
					renderItem: (option) => providerChoice(h, option.value),
				}),
			),
	})
}

/**
 * The filters on screen as a detection. With an actor applied the label says the detection will
 * count everyone: it holds no actor, and must not read as if it did.
 */
export const AlertControl = (h: H, search: Search) => {
	const href = alertHref(search)
	return href === null
		? undefined
		: LinkButton(h, { variant: "outline", size: "sm", href }, [
				Icon(h, "BellIcon"),
				// One text run, so the button's gap does not fall before the comma. A phone has no
				// room to show the rest, so there it is read out but not drawn.
				h.span.children(
					"Alert on these events",
					...(search.actor === undefined
						? []
						: [h.span.class("sr-only sm:not-sr-only").children(", from any actor")]),
				),
			])
}

export const Toolbar = (
	h: H,
	search: Search,
	actorText: string,
	sources: AsyncResult.AsyncResult<AuditTrailSourcesResponse, unknown>,
) =>
	PanelToolbar(h).children(
		ProviderSelect(h, search, sources),
		FilterSelect(
			h,
			"category",
			"Category",
			search.category,
			"All categories",
			CATEGORY_LABEL,
			AuditTrailCategory.literals,
		),
		FilterSelect(h, "outcome", "Outcome", search.outcome, "All outcomes", OUTCOME_LABEL, OUTCOME_FILTERS),
		CompactSearchInput(h, {
			value: actorText,
			placeholder: "Actor id or email, then Enter",
			ariaLabel: "Filter by actor",
			onInput: (value) => Msg.ChangedActorText({ value }),
			onClear: Msg.ClearedActor(),
			onEnter: Msg.SubmittedActor(),
			className: "w-64",
		}),
		...(isFiltered(search)
			? [
					Button(h, { variant: "ghost", size: "sm" }, ["Clear filters"]).on(
						"click",
						Msg.ClickedClearFilters(),
					),
				]
			: []),
	)

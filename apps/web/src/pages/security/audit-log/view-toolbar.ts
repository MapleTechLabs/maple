// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The audit log's filters (Effect UI): platform, category, outcome and actor, and the detection they make. */
import { AuditTrailCategory } from "@maple/domain/audit-trail"
import type { AuditTrailSourcesResponse } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { CompactSearchInput } from "@maple/views/kit/CompactSearchInput"
import { Icon } from "@maple/views/kit/Icon"
import { SelectControl, selectOption } from "@maple/views/kit/SelectControl"
import { Array as Arr } from "effect"
import type { AsyncResult } from "effect/reactivity"
import { CATEGORY_LABEL, labelIn, OUTCOME_FILTERS, OUTCOME_LABEL, providerLabel } from "../kit/audit-labels"
import { PanelToolbar } from "../../../kit/PanelToolbar"
import { ProviderMark } from "../AuditBrands"
import { ALL_PROVIDERS, alertHref, filterProviders, isFiltered, type Search } from "./derive"
import { AuditLogMessage as Msg, type SelectFilter } from "./messages"

type H = Html.H<Msg>

const PROVIDER_SELECT_ID = "security-audit-log-provider"

/** One filter as a select: "All …" clears it. The URL holds the value it shows. */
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
	SelectControl(h, {
		id: `audit-log-filter-${filter}`,
		size: "sm",
		value: value ?? "",
		ariaLabel: name,
		entries: [
			selectOption("", all),
			...Arr.map(values, (option) => selectOption(option, labelIn(labels, option))),
		],
		onChange: (next) => Msg.ChangedFilter({ filter, value: next }),
	})

/** The platform filter: each platform shows its mark beside its name. */
const ProviderSelect = (
	h: H,
	search: Search,
	sources: AsyncResult.AsyncResult<AuditTrailSourcesResponse, unknown>,
) =>
	SelectControl(h, {
		id: PROVIDER_SELECT_ID,
		size: "sm",
		className: "min-w-0",
		value: search.provider ?? ALL_PROVIDERS,
		ariaLabel: "Platform",
		entries: [
			selectOption(ALL_PROVIDERS, "All platforms"),
			...Arr.map(filterProviders(sources, search), (provider) =>
				selectOption(provider, providerLabel(provider)),
			),
		],
		optionIcon: (value) => (value === ALL_PROVIDERS ? undefined : ProviderMark(h, value)),
		onChange: (value) =>
			Msg.ChangedFilter({ filter: "provider", value: value === ALL_PROVIDERS ? "" : value }),
	})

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

// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The add-source dialog's first step: the providers to add, searchable and grouped by what they
 * are, two cards a row. The page keeps the search, so Back from a step finds it as it was left.
 */
import type { Html } from "@effect/ui/html"
import { CostProvider } from "@maple/domain/cost"
import type { CostSourceSummary } from "@maple/domain/http"
import { Button } from "@maple/views/kit/Button"
import { CardButton, CardLink } from "@maple/views/kit/CardButton"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { RevealIcon } from "@maple/views/kit/RevealIcon"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Schema, String as Str, Struct } from "effect"
import { PlatformTile } from "../../../../kit/SourceParts"
import { CREDENTIAL_COPY } from "../../shared/credential-copy"
import { COST_PROVIDERS, CredentialProvider } from "../../shared/providers"
import { ADD_DIALOG_ID, AddSourceFrame, AddTrail, AWS_INTEGRATION_HREF, CONNECT_AWS_HREF } from "./parts"

/** A step the picker opens: a credential's form, or a connection's step. */
export const PickedStep = Schema.Union([
	Schema.Literals(["github", "vercel", "planetscale", "gcp"]),
	CredentialProvider,
])
export type PickedStep = typeof PickedStep.Type

/** What the picker's controls send: the page's messages. */
export type PickHandlers<M> = Readonly<{
	onSearch: (value: string) => M
	onPick: (step: PickedStep) => M
	/** No provider matched, or the reader did not find theirs: ask for one. */
	onRequest: M
	onClose: M
}>

type H<M> = Html.H<M>

const PICK_GROUPS = ["cloud", "ai"] as const
type PickGroup = (typeof PICK_GROUPS)[number]

const PICK_GROUP_TITLE = {
	cloud: "Cloud and platforms",
	ai: "AI",
} as const satisfies Record<PickGroup, string>

/** Where each provider sits, in the order its group lists it. A new provider does not compile until placed. */
const PICK_GROUP = {
	aws: "cloud",
	gcp: "cloud",
	cloudflare: "cloud",
	vercel: "cloud",
	planetscale: "cloud",
	github: "cloud",
	openrouter: "ai",
	anthropic: "ai",
	openai: "ai",
	morph: "ai",
} as const satisfies Record<CostProvider, PickGroup>

const PICKS: ReadonlyArray<CostProvider> = Struct.keys(PICK_GROUP)

const hasSourceOf = (sources: ReadonlyArray<CostSourceSummary>, provider: CostProvider): boolean =>
	Arr.some(sources, (source) => source.provider === provider)

type Pick = Readonly<{
	description: string
	isAdded: boolean
	action: Readonly<{ step: PickedStep; isDisabled: boolean }> | Readonly<{ href: string }>
}>

/**
 * What a provider's card says and does. AWS goes to its connect flow, a pasted credential's to its
 * form, the others to their step. A provider the org has one source of at most is offered no more
 * once added; the others stay open.
 */
const pickOf = (provider: CostProvider, sources: ReadonlyArray<CostSourceSummary>): Pick => {
	const once = (
		description: string,
		step: PickedStep,
		addedDescription = "Remove it in the Sources panel",
	): Pick => {
		const isAdded = hasSourceOf(sources, provider)
		return {
			description: isAdded ? addedDescription : description,
			isAdded,
			action: { step, isDisabled: isAdded },
		}
	}
	const open = (description: string, step: PickedStep): Pick => ({
		description,
		isAdded: false,
		action: { step, isDisabled: false },
	})
	switch (provider) {
		case "aws":
			return {
				description: "Daily cost by service, region and usage type",
				isAdded: false,
				action: { href: CONNECT_AWS_HREF },
			}
		case "gcp":
			return open("Daily cost from the BigQuery billing export", "gcp")
		case "github":
			return open("Daily billed usage by product and repository", "github")
		case "vercel":
			return once("Daily charges by product, project and region", "vercel")
		case "planetscale":
			return once("Monthly invoices, spread over each branch's days", "planetscale")
		case "openrouter":
		case "cloudflare":
		case "anthropic":
		case "openai":
		case "morph":
			return once(
				CREDENTIAL_COPY[provider].pick.meta,
				provider,
				CREDENTIAL_COPY[provider].pick.addedMeta,
			)
	}
}

/** A provider card: tile, name, one muted line, and a chevron on hover. */
const PickCard = <M>(
	h: H<M>,
	on: PickHandlers<M>,
	provider: CostProvider,
	sources: ReadonlyArray<CostSourceSummary>,
) => {
	const entry = COST_PROVIDERS[provider]
	const pick = pickOf(provider, sources)
	const isDisabled = "step" in pick.action && pick.action.isDisabled
	const layout = "flex items-center gap-3 px-3 py-3"
	const children = [
		PlatformTile(h, { label: entry.name, description: pick.description, icon: entry.icon }),
		VStack(h, { gap: "0.5", shrink: true, grow: true, as: "span" }).children(
			Typography(h, { size: "sm", weight: "medium", truncate: true }).children(entry.name),
			Typography(h, { size: "xs", tone: "muted", className: "line-clamp-2 font-prose" }).children(
				pick.description,
			),
		),
		pick.isAdded && Badge(h, { variant: "muted", size: "sm" }).children("Added"),
		!isDisabled && RevealIcon(h, "ChevronRightIcon"),
	]
	return "href" in pick.action
		? CardLink(h, { href: pick.action.href, className: layout }).key(provider).children(children)
		: CardButton(h, { isDisabled, className: layout })
				.key(provider)
				.on("click", on.onPick(pick.action.step))
				.children(children)
}

const nameList = new Intl.ListFormat("en-GB", { type: "conjunction" })

/** The providers whose requests cost their customer nothing, as one list: "A, B and C". */
const FREE_REQUESTS = nameList.format(
	Arr.map(
		// Google Cloud has no request price, but BigQuery bills each sync's query: the step says so.
		Arr.filter(
			CostProvider.literals,
			(provider) => COST_PROVIDERS[provider].requestUsd === null && provider !== "gcp",
		),
		(provider) => COST_PROVIDERS[provider].name,
	),
)

/** The search matches a provider's name and what it brings in, so "invoice" finds PlanetScale. */
const matchesSearch = (provider: CostProvider, query: string, sources: ReadonlyArray<CostSourceSummary>) =>
	Str.includes(query)(
		Str.toLowerCase(`${COST_PROVIDERS[provider].name} ${pickOf(provider, sources).description}`),
	)

const Providers = <M>(
	h: H<M>,
	on: PickHandlers<M>,
	search: string,
	sources: ReadonlyArray<CostSourceSummary>,
) => {
	const query = Str.toLowerCase(Str.trim(search))
	const shown =
		query === "" ? PICKS : Arr.filter(PICKS, (provider) => matchesSearch(provider, query, sources))
	const clear = on.onSearch("")
	return VStack(h, { gap: "5" }).children(
		SearchInput(h, {
			id: "cost-provider-search",
			value: search,
			placeholder: `Search ${PICKS.length} providers…`,
			ariaLabel: "Search providers",
			size: "default",
			onInput: on.onSearch,
			onClear: clear,
		}),
		shown.length === 0
			? [
					FilteredEmpty(h, {
						noun: "providers",
						title: "No providers match",
						description: "Ask for it, and requests decide which source Maple reads next.",
						onClear: clear,
						clearLabel: "Clear search",
						// What the search found nothing for is what they can ask for.
						actions: [
							Button(h, { size: "sm" }, [
								Icon(h, "PlusIcon"),
								`Request ${Str.trim(search)}`,
							]).on("click", on.onRequest),
						],
						className: "py-8",
					}),
				]
			: Arr.flatMap(PICK_GROUPS, (group) => {
					const picks = Arr.filter(shown, (provider) => PICK_GROUP[provider] === group)
					return picks.length === 0
						? []
						: [
								VStack(h, { gap: "2", as: "section" })
									.key(group)
									.children(
										Eyebrow(h, { as: "h3" }, [PICK_GROUP_TITLE[group]]),
										Grid(h, { sm: 2, gap: "2" }).children(
											Arr.map(picks, (provider) => PickCard(h, on, provider, sources)),
										),
									),
							]
				}),
		// After the cards, where someone who did not find theirs is still looking.
		shown.length > 0 &&
			Button(h, { variant: "dashed", size: "lg", className: "w-full" }, [
				Icon(h, "PlusIcon"),
				"Don't see your provider? Request it",
			]).on("click", on.onRequest),
		Typography(h, { size: "xs", tone: "muted", as: "p", className: "font-prose" }).children(
			`AWS bills USD 0.01 for each request Maple makes, a few dollars a month per account. ${FREE_REQUESTS} requests are free. `,
			TextLink(h, { href: AWS_INTEGRATION_HREF, tone: "inherit", className: "underline" }).children(
				"Turn on Cost for an AWS account that is connected",
			),
			".",
		),
	)
}

/** The dialog on the providers. It holds no state: the page keeps the search. */
export const PickStep = <M>(
	h: H<M>,
	options: Readonly<{ open: boolean; search: string; sources: ReadonlyArray<CostSourceSummary> }>,
	on: PickHandlers<M>,
) =>
	AddSourceFrame(h, {
		open: options.open,
		isWide: true,
		onClose: on.onClose,
		content: (dialog) => [
			DialogHeader(h, "dialog").children(
				DialogTitle(h, "dialog", ADD_DIALOG_ID).children("Add a cost source"),
				AddTrail(h, null),
				DialogDescription(h, "dialog", ADD_DIALOG_ID).children(
					"Maple reads what the source bills each day and keeps it next to your telemetry.",
				),
			),
			DialogPanel(h, "dialog", ADD_DIALOG_ID).children(
				Providers(h, on, options.search, options.sources),
			),
			DialogFooter(h, "dialog").children(dialog.close(Button(h, { variant: "outline" }, ["Close"]))),
		],
	})

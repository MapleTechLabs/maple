/**
 * Google Search Console's card on `/integrations?integration=google-search-console`, as
 * `page/integrations/view-search-console` and `update-search-console`: the Google grant, and the
 * properties it imports picked from Google's live list.
 */
import { Command, Subscription, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import {
	searchConsoleSiteLabel,
	type SearchConsoleIntegrationStatus,
	SearchConsoleSaveSitesRequest,
	SearchConsoleSiteChoice,
	type SearchConsoleSiteStatus,
} from "@maple/domain/http"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { displayError } from "@maple/web-data/lib/error-messages"
import { Button } from "@maple/views/kit/Button"
import { ChoiceCard, choiceCheckClass } from "@maple/views/kit/ChoiceCard"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { SkeletonBlock } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Effect, Option, Schema, Stream } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { permissionLabel, savedSelection } from "../model/search-console"
import { successOf } from "../../infra-integrations/model/kit/success-of"
import { providerBrand } from "../../../kit/providers"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { ShowToast } from "../../../app-requests"
import { GatedControl } from "../../../kit/GatedControl"
import {
	IntegrationEmpty,
	IntegrationEmptyCard,
	IntegrationEmptyFeatures,
	IntegrationEmptyFooter,
	IntegrationEmptyHint,
	IntegrationEmptyMedia,
} from "../../../kit/IntegrationEmpty"
import { StatusBadge } from "../../../kit/StatusBadge"
import { SearchConsoleSites, SearchConsoleStatus } from "../../../queries/integrations"
import { RetryStatuses } from "../hub-messages"
import { keyedOf } from "../statuses"
import { ConnectedIntegrationCard, IntegrationStatusCard } from "../detail/IntegrationCard"
import {
	canManageOf,
	disconnectStateOf,
	type ProviderCardEvent,
	ProviderCardEvents,
	ProviderCardProps,
} from "../detail/provider-card"

const BRAND = providerBrand("google-search-console")

export const SearchConsoleCardModel = Schema.Struct({
	/** The picker's unsaved choice; null follows the saved selection. */
	draft: Schema.NullOr(Schema.Array(Schema.String)),
	/** The grant the draft was made under: another grant's draft is never shown or saved. */
	draftGrant: Schema.String,
	/** From a save's start until the status re-read after it lands. */
	isSaving: Schema.Boolean,
})
export type SearchConsoleCardModel = typeof SearchConsoleCardModel.Type

export const initSearchConsoleCard = (): SearchConsoleCardModel => ({
	draft: null,
	draftGrant: "",
	isSaving: false,
})

export const SearchConsoleCardMessage = UiSchema.TaggedEnum({
	/** A property's checkbox in the picker. */
	ToggledSite: { siteUrl: Schema.String },
	ClickedSave: {},
	CompletedSave: { failure: Schema.NullOr(LoadFailure) },
	CompletedPrime: {},
	/** The page saw this provider's connect land (`connectedVersion`). */
	Connected: { version: Schema.Number },
	ClickedRetrySites: {},
	ClickedConnect: {},
	ClickedDisconnect: {},
	ClosedDisconnect: {},
	ConfirmedDisconnect: {},
	ClickedRetry: {},
})
export type SearchConsoleCardMessage = typeof SearchConsoleCardMessage.Type
const Msg = SearchConsoleCardMessage

/** Saves the picked properties; answers once the status re-read it invalidates has landed. */
export class SaveSearchConsoleSites extends Command.Service<SaveSearchConsoleSites>()(
	"integrations/SaveSearchConsoleSites",
	{
		args: { siteUrls: Schema.Array(Schema.String) },
		success: Schema.Void,
		error: LoadFailure,
		invalidates: () => [SearchConsoleStatus],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ siteUrls }) =>
				Schema.decodeEffect(SearchConsoleSaveSitesRequest)({ siteUrls }).pipe(
					Effect.flatMap((payload) => client.integrations.searchConsoleSaveSites({ payload })),
					Effect.asVoid,
					Effect.mapError(toLoadFailure),
				)
		}),
	)
}

/** A first import now instead of on the next cron tick; a failure is left to the cron. */
export class PrimeSearchConsole extends Command.Service<PrimeSearchConsole>()(
	"integrations/PrimeSearchConsole",
	{
		args: {},
		success: Schema.Void,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return () =>
				client.integrations.searchConsolePrime().pipe(
					Effect.catch((error) =>
						Effect.logWarning("Couldn't prime Search Console import").pipe(
							Effect.annotateLogs({ error: displayError(error).message }),
						),
					),
					Effect.asVoid,
				)
		}),
	)
}

/** Try again on Google's list. */
export class RetrySearchConsoleSites extends Command.Service<RetrySearchConsoleSites>()(
	"integrations/RetrySearchConsoleSites",
	{ args: {}, invalidates: () => [SearchConsoleSites] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const SearchConsoleCardDef = Html.component({
	name: "SearchConsoleCard",
	props: ProviderCardProps,
	model: SearchConsoleCardModel,
	message: SearchConsoleCardMessage,
	events: ProviderCardEvents,
	queries: {
		status: { query: SearchConsoleStatus, args: ({ props }) => ({ orgId: props.orgId }) },
		// The API refuses the list to anyone who does not manage integrations, and a dead grant has none.
		sites: {
			query: SearchConsoleSites,
			args: ({ props, queries }) => {
				const status = successOf(keyedOf(queries.status).data)
				return status === null || !status.connected || status.revoked || !canManageOf(props)
					? undefined
					: { orgId: props.orgId, grant: grantOfStatus(status), connects: props.connectedVersion }
			},
		},
	},
})

type Impl = Parameters<typeof SearchConsoleCardDef.make>[0]
type Queries = Parameters<Parameters<typeof SearchConsoleCardDef.view>[0]>[0]["queries"]
type H = Html.H<SearchConsoleCardMessage>
type Props = ProviderCardProps
type SitesList = ReadonlyArray<SearchConsoleSiteChoice>

/** Which grant the card shows; any change (another Google account, a revoke) starts the picker over. */
export const grantOfStatus = (status: SearchConsoleIntegrationStatus): string =>
	status.connected ? `${status.accountEmail ?? ""}|${status.revoked ? "revoked" : "live"}` : "none"

const statusOf = (queries: Queries) => successOf(keyedOf(queries.status).data)
const sitesOf = (queries: Queries) => keyedOf(queries.sites)

/** The properties the account can import now, once Google's list has loaded. */
const selectableOf = (queries: Queries): ReadonlyArray<string> | null =>
	Option.match(AsyncData.getData(sitesOf(queries).data), {
		onNone: () => null,
		onSome: (data) =>
			Arr.map(
				Arr.filter(data.sites, (site) => site.selectable),
				(site) => site.siteUrl,
			),
	})

/** The draft, when it was made under the grant shown. */
const draftOf = (model: SearchConsoleCardModel, status: SearchConsoleIntegrationStatus) =>
	model.draftGrant === grantOfStatus(status) ? model.draft : null

/** What the picker shows checked: the draft once touched, else the saved selection, never an unselectable site. */
const selectionOf = (
	model: SearchConsoleCardModel,
	status: SearchConsoleIntegrationStatus,
	queries: Queries,
): ReadonlyArray<string> => {
	const selection = draftOf(model, status) ?? savedSelection(status)
	const selectable = selectableOf(queries)
	return selectable === null
		? selection
		: Arr.filter(selection, (siteUrl) => Arr.contains(selectable, siteUrl))
}

/** Saved properties the account can no longer import; a save drops them. */
const unavailableSaved = (
	status: SearchConsoleIntegrationStatus,
	queries: Queries,
): ReadonlyArray<string> => {
	const selectable = selectableOf(queries)
	return selectable === null
		? []
		: Arr.filter(savedSelection(status), (siteUrl) => !Arr.contains(selectable, siteUrl))
}

const isDirty = (model: SearchConsoleCardModel, status: SearchConsoleIntegrationStatus, queries: Queries) => {
	const selection = selectionOf(model, status, queries)
	const saved = savedSelection(status)
	return (
		selection.length !== saved.length || Arr.some(selection, (siteUrl) => !Arr.contains(saved, siteUrl))
	)
}

const saveSites = (siteUrls: ReadonlyArray<string>) =>
	SaveSearchConsoleSites.make({ siteUrls }).pipe(
		Command.match({
			onSuccess: () => Msg.CompletedSave({ failure: null }),
			onFailure: (failure) => Msg.CompletedSave({ failure }),
		}),
		Command.afterRefetch("10 seconds"),
	)

const update: Impl["update"] = {
	ToggledSite: ($, { siteUrl }) => {
		const status = statusOf($.queries)
		if (status === null || $.model.isSaving) return $.model
		const current = selectionOf($.model, status, $.queries)
		const draft = Arr.contains(current, siteUrl)
			? Arr.filter(current, (selected) => selected !== siteUrl)
			: Arr.append(current, siteUrl)
		return $.evolve({ draft, draftGrant: grantOfStatus(status) })
	},
	ClickedSave: ($) => {
		const status = statusOf($.queries)
		if (status === null || $.model.isSaving) return $.model
		return $.evolve({ isSaving: true }).run(saveSites(selectionOf($.model, status, $.queries)))
	},
	// A success has its status re-read already: the checkboxes follow the saved rows. A failure keeps the draft.
	CompletedSave: ($, { failure }) =>
		failure !== null
			? $.evolve({ isSaving: false }).run(
					ShowToast.make({
						type: "error",
						title: "Couldn't save Search Console properties",
						description: failure.message,
					}),
				)
			: $.evolve({ isSaving: false, draft: null }).run(
					ShowToast.make({
						type: "success",
						title: "Search Console properties saved",
						description: "",
					}),
					PrimeSearchConsole.make({}).pipe(Command.map(() => Msg.CompletedPrime())),
				),
	// A reconnect as the same account keeps its properties: import now, so they drop the old grant's
	// error instead of showing it until the next cron tick.
	Connected: ($) => $.run(PrimeSearchConsole.make({}).pipe(Command.map(() => Msg.CompletedPrime()))),
	// The first import ran (or gave up); re-read the status so the rows show what it imported.
	CompletedPrime: ($) => $.run(RetryStatuses.make({ names: ["searchConsole"] })),
	ClickedRetrySites: ($) => $.run(RetrySearchConsoleSites.make({})),
	ClickedConnect: ($) => $.emit(ProviderCardEvents.ClickedConnect()),
	ClickedDisconnect: ($) => $.emit(ProviderCardEvents.ClickedDisconnect()),
	ClosedDisconnect: ($) => $.emit(ProviderCardEvents.ClosedDisconnect()),
	ConfirmedDisconnect: ($) => $.emit(ProviderCardEvents.ConfirmedDisconnect()),
	ClickedRetry: ($) => $.emit(ProviderCardEvents.ClickedRetryStatus({ name: "searchConsole" })),
}

/** From the click until the status re-read after Google's popup lands. */
const isConnectingOf = (props: Props, queries: Queries): boolean =>
	props.isStarting || props.isAttemptOut || AsyncData.isRefreshing(keyedOf(queries.status).data)

const NotConnected = (h: H, props: Props, queries: Queries, status: SearchConsoleIntegrationStatus) => {
	const connecting = isConnectingOf(props, queries)
	return IntegrationEmpty(h).children(
		IntegrationEmptyFeatures(h, [
			{
				label: "Queries",
				title: "What people search",
				description: "Clicks, impressions, CTR and position for every query that shows your site.",
			},
			{
				label: "Pages",
				title: "Where they land",
				description: "The pages Google sends people to, beside the web analytics Maple already has.",
			},
			{
				label: "History",
				title: "Imported daily",
				description: "Maple imports each finalized day and backfills what Google still keeps.",
			},
		]),
		IntegrationEmptyCard(h).children(
			IntegrationEmptyMedia(h, BRAND),
			IntegrationEmptyHint(h, [
				!status.configured
					? "Google Search Console is not configured for this Maple deployment."
					: props.isStarting || props.isAttemptOut
						? "Finish signing in with Google in the popup. Your properties will appear here."
						: connecting
							? "Checking the connection with Google."
							: "Your Search Console properties will appear here after you connect a Google account.",
			]),
			GatedControl(h, props, "integrations:manage", (isLocked) =>
				Button(
					h,
					{
						isDisabled: !status.configured || isLocked || props.disconnect.isPending,
						isLoading: connecting,
					},
					connecting ? ["Connecting to Google"] : [Icon(h, "GoogleIcon"), "Connect Google"],
				).on("click", Msg.ClickedConnect()),
			),
			IntegrationEmptyFooter(h, ["Maple asks for read-only access to your Search Console data."]),
		),
	)
}

/** The row's second line: why it can't be picked, its import failure, or its permission. */
const SiteDetail = (h: H, site: SearchConsoleSiteChoice, saved: SearchConsoleSiteStatus | undefined) =>
	!site.selectable
		? Typography(h, { size: "2xs", tone: "muted" }).children(
				"Unverified. Verify it in Search Console to import it.",
			)
		: saved !== undefined && saved.enabled && saved.lastError !== null
			? Typography(h, { size: "2xs", tone: "error" }).children(`Import failing: ${saved.lastError}`)
			: Typography(h, { size: "2xs", tone: "muted" }).children(permissionLabel(site.permissionLevel))

const SiteOption = (
	h: H,
	site: SearchConsoleSiteChoice,
	saved: SearchConsoleSiteStatus | undefined,
	isChecked: boolean,
	isLocked: boolean,
) => {
	const label = searchConsoleSiteLabel(site.siteUrl)
	return ChoiceCard(
		h,
		{
			type: "checkbox",
			isChecked,
			isDisabled: isLocked || !site.selectable,
			label,
			onChange: Msg.ToggledSite({ siteUrl: site.siteUrl }),
			className: "items-center gap-3 px-3 py-2.5",
		},
		[
			HStack(h, {
				as: "span",
				align: "center",
				justify: "center",
				className: choiceCheckClass(isChecked),
			}).children(isChecked ? Icon(h, "CheckIcon", { size: 12 }) : null),
			VStack(h, { gap: "0.5", grow: true, shrink: true, as: "span" }).children(
				Typography(h, { size: "sm", weight: "medium", mono: true, truncate: true }).children(label),
				SiteDetail(h, site, saved),
			),
		],
	)
}

/** Saved properties the account lost access to: they show here, and the next save stops importing them. */
const UnavailableNote = (h: H, siteUrls: ReadonlyArray<string>) =>
	Typography(h, { size: "xs", tone: "warning", as: "p" }).children(
		`No longer available to this Google account, so saving stops importing ${Arr.join(
			Arr.map(siteUrls, searchConsoleSiteLabel),
			", ",
		)}.`,
	)

/** What a viewer who cannot manage sees: the imported properties from the status, or that there are none. */
const ImportedList = (
	h: H,
	status: SearchConsoleIntegrationStatus,
	list: (sites: SitesList) => View.Content<SearchConsoleCardMessage>,
) => {
	const imported = Arr.map(
		Arr.filter(status.sites, (site) => site.enabled),
		(site) =>
			new SearchConsoleSiteChoice({
				siteUrl: site.siteUrl,
				permissionLevel: site.permissionLevel,
				selectable: true,
				enabled: true,
			}),
	)
	return imported.length === 0
		? Typography(h, { size: "xs", tone: "muted", as: "p" }).children("No properties are imported yet")
		: list(imported)
}

const SitePicker = (
	h: H,
	props: Props,
	model: SearchConsoleCardModel,
	queries: Queries,
	status: SearchConsoleIntegrationStatus,
) => {
	const selection = selectionOf(model, status, queries)
	const isLocked = !canManageOf(props) || model.isSaving
	const unavailable = unavailableSaved(status, queries)
	const savedRow = (siteUrl: string) =>
		Option.getOrUndefined(Arr.findFirst(status.sites, (site) => site.siteUrl === siteUrl))
	const list = (sites: SitesList) =>
		VStack(h, { gap: "2" }).children(
			...(sites.length === 0
				? [
						Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
							"This Google account has no Search Console properties. Add one in Search Console, then reload.",
						),
					]
				: Arr.map(sites, (site) =>
						SiteOption(
							h,
							site,
							savedRow(site.siteUrl),
							Arr.contains(selection, site.siteUrl),
							isLocked,
						),
					)),
			unavailable.length === 0 ? null : UnavailableNote(h, unavailable),
		)
	const sites = sitesOf(queries)
	return VStack(h, { gap: "3" }).children(
		Heading(h, { level: 4, variant: "subsection" }).children("Properties to import"),
		canManageOf(props)
			? AsyncData.match(sites.data, {
					onIdle: () => SkeletonBlock(h, { height: "32" }),
					onLoading: () => SkeletonBlock(h, { height: "32" }),
					onFailure: (failure) =>
						ErrorState(h, {
							failure,
							title: "Couldn't load your Search Console properties",
							onRetry: Msg.ClickedRetrySites(),
						}),
					onStale: ({ data }) => list(data.sites),
					onRefreshing: (data) => list(data.sites),
					onSuccess: (data) => list(data.sites),
				})
			: ImportedList(h, status, list),
		HStack(h, { gap: "2" }).children(
			GatedControl(h, props, "integrations:manage", (isDisabled) =>
				Button(
					h,
					{
						size: "sm",
						isDisabled: isDisabled || !isDirty(model, status, queries) || model.isSaving,
						isLoading: model.isSaving,
					},
					["Save properties"],
				).on("click", Msg.ClickedSave()),
			),
		),
	)
}

const Connected = (
	h: H,
	props: Props,
	model: SearchConsoleCardModel,
	queries: Queries,
	status: SearchConsoleIntegrationStatus,
) => {
	const reconnecting = props.isStarting || props.isAttemptOut
	const busy = reconnecting || props.disconnect.isPending
	return ConnectedIntegrationCard(h, {
		disconnect: {
			provider: "google-search-console",
			...disconnectStateOf<SearchConsoleCardMessage>(props, {
				onClose: Msg.ClosedDisconnect(),
				onConfirm: Msg.ConfirmedDisconnect(),
			}),
		},
		brand: BRAND,
		title: "Google Search Console",
		badge: status.revoked ? StatusBadge(h, "revoked") : StatusBadge(h, "connected"),
		titleWraps: false,
		summary: [
			status.revoked
				? "Google rejected Maple's access, so Search Console data no longer imports. Reconnect to resume."
				: status.accountEmail === null
					? "Choose the properties Maple imports each day."
					: `Connected as ${status.accountEmail}. Choose the properties Maple imports each day.`,
		],
		summaryLayout: "stacked",
		body: status.revoked ? [] : [SitePicker(h, props, model, queries, status)],
		actions: HStack(h, { gap: "2", align: "stretch", wrap: true }).children(
			GatedControl(h, props, "integrations:manage", (isLocked) =>
				Button(
					h,
					{
						size: "sm",
						variant: status.revoked ? "default" : "outline",
						isDisabled: isLocked || busy || !status.configured,
						isLoading: reconnecting,
					},
					["Reconnect"],
				).on("click", Msg.ClickedConnect()),
			),
			GatedControl(h, props, "integrations:manage", (isLocked) =>
				Button(
					h,
					{
						size: "sm",
						variant: "outline",
						isDisabled: isLocked || busy,
						isLoading: props.disconnect.isPending,
					},
					["Disconnect"],
				).on("click", Msg.ClickedDisconnect()),
			),
		),
		contentGap: "gap-4",
	})
}

const view: Impl["view"] = (h, model) => {
	const { props, queries } = h
	return IntegrationStatusCard(h, keyedOf(queries.status), {
		failureTitle: "Couldn't load the Google Search Console integration",
		onRetry: Msg.ClickedRetry(),
		render: (status) =>
			status.connected
				? Connected(h, props, model, queries, status)
				: NotConnected(h, props, queries, status),
	})
}

/** Each connect the page sees (a version above 0) asks for an import once. */
const subscriptions: Impl["subscriptions"] = ($) => [
	Subscription.make("search-console-connected", $.props.connectedVersion, (version) =>
		version > 0 ? Stream.make(Msg.Connected({ version })) : Stream.empty,
	),
]

export const searchConsoleCardImpl: Impl = {
	init: ($) => $.set(initSearchConsoleCard()),
	update,
	view,
	subscriptions,
}

export const SearchConsoleCard = SearchConsoleCardDef.make(searchConsoleCardImpl)

export const mountSearchConsoleCard = <M>(
	h: Html.H<M>,
	props: Props,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => SearchConsoleCard(h, { key: "search-console-card", props, onEmit: onEvent })

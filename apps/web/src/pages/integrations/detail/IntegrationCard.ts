// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A connected integration's card shell, its notices and buttons, the shared disconnect dialog and
 * the status-load states every provider card uses, as `page/integrations/view-integration-card` and
 * `view-disconnect`.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Heading } from "@maple/views/kit/Heading"
import { ItemActions, ItemContent, MediaCard } from "@maple/views/kit/Item"
import { SkeletonBlock } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import * as AsyncData from "@maple/views/data/async-data"
import { type DisconnectProvider, disconnectSpec, disconnectTitle } from "../model/disconnect"
import type { IntegrationBrand } from "../../../kit/integration-empty"
import { IntegrationIconPlate } from "../../../kit/IntegrationEmpty"

type Content<M> = View.Content<M>

/** The disconnect confirmation's state and messages, held by the page. */
export type DisconnectState<M> = Readonly<{
	open: boolean
	isPending: boolean
	onClose: M
	onConfirm: M
}>

export type DisconnectConfirmOptions<M> = DisconnectState<M> &
	Readonly<{
		provider: DisconnectProvider
		id: string
		/** The connection's own name in the title, in place of the provider's. */
		subject?: string | undefined
		description?: string | undefined
		children?: ReadonlyArray<Content<M> | string> | undefined
	}>

/** Every provider's disconnect confirmation: the spec's copy, and a confirm that stays pending until answered. */
export const DisconnectConfirm = <M>(h: Html.H<M>, options: DisconnectConfirmOptions<M>) => {
	const spec = disconnectSpec(options.provider)
	const description = options.description ?? spec.description
	return ConfirmDialog(h, {
		id: options.id,
		open: options.open,
		onClose: options.onClose,
		title: disconnectTitle(options.subject ?? spec.subject),
		description: description === "" ? undefined : description,
		children: options.children,
		confirmLabel: "Disconnect",
		isPending: options.isPending,
		onConfirm: options.onConfirm,
	})
}

/** The page's shared disconnect dialog for one integration. */
export const DisconnectDialog = <M>(h: Html.H<M>, provider: DisconnectProvider, state: DisconnectState<M>) =>
	DisconnectConfirm(h, { ...state, provider, id: "integration-disconnect" })

export type ConnectedIntegrationCardOptions<M> = Readonly<{
	/** The shared disconnect dialog the card draws; `null` when the card brings its own. */
	disconnect: (DisconnectState<M> & Readonly<{ provider: DisconnectProvider }>) | null
	brand: IntegrationBrand
	/** A mark outside the generated icon set on the plate, in place of `brand.icon`. */
	brandGlyph?: Content<M> | undefined
	title: string
	/** Extra classes on the title (a mono account id, a long workspace name). */
	monoTitle?: boolean | undefined
	titleClassName?: string | undefined
	/** Beside the title; `null` leaves the title on its own. */
	badge: Content<M> | null
	/** Lets the title row wrap when narrow (default true). */
	titleWraps?: boolean | undefined
	summary: ReadonlyArray<Content<M> | string> | null
	/** The summary under the title: spaced by the content gap (default), `tight` or in a `stacked` column. */
	summaryLayout?: "spaced" | "tight" | "stacked" | undefined
	notice?: Content<M> | null | undefined
	/** What the card shows between the summary and its actions. */
	body?: ReadonlyArray<Content<M>> | undefined
	/** The action row, or what replaces it. */
	actions: Content<M> | null
	/** Puts the actions at the header's end instead of under the summary. */
	actionsAtEnd?: boolean | undefined
	/** What follows the actions (a panel they open). */
	afterActions?: ReadonlyArray<Content<M>> | undefined
	/** The content column's gap class; `null` keeps the item's own. */
	contentGap?: string | null | undefined
	/** The resources table under the card. */
	table?: Content<M> | undefined
	/** A note under the table. */
	footer?: Content<M> | undefined
}>

const titleBlock = <M>(
	h: Html.H<M>,
	options: ConnectedIntegrationCardOptions<M>,
): ReadonlyArray<Content<M>> => {
	const title = Heading(h, {
		level: 3,
		variant: "section",
		mono: options.monoTitle,
		className: options.titleClassName,
	}).children(options.title)
	const row =
		options.badge === null
			? title
			: HStack(h, { gap: "2", wrap: options.titleWraps ?? true }).children(title, options.badge)
	const lines = options.summary
	if (lines === null) return [row]
	const summary = (className?: string) =>
		Typography(h, { size: "xs", tone: "muted", as: "p", className }).children(...lines)
	switch (options.summaryLayout ?? "spaced") {
		case "spaced":
			return [row, summary()]
		case "tight":
			return [h.div.children(row, summary("mt-1"))]
		case "stacked":
			return [VStack(h, { gap: "1" }).children(row, summary())]
	}
}

export const ConnectedIntegrationCard = <M>(h: Html.H<M>, options: ConnectedIntegrationCardOptions<M>) => {
	const atEnd = options.actionsAtEnd === true
	const content = [
		...titleBlock(h, options),
		...(options.notice === undefined || options.notice === null ? [] : [options.notice]),
		...(options.body ?? []),
		...(atEnd || options.actions === null ? [] : [options.actions]),
		...(options.afterActions ?? []),
		...(options.disconnect === null
			? []
			: [DisconnectDialog(h, options.disconnect.provider, options.disconnect)]),
	]
	const gap = options.contentGap === undefined ? "gap-2" : options.contentGap
	const card = MediaCard(
		h,
		IntegrationIconPlate(
			h,
			options.brand,
			options.brandGlyph === undefined ? {} : { glyph: options.brandGlyph },
		),
	).children(
		(gap === null ? ItemContent(h) : ItemContent(h, gap)).children(...content),
		atEnd && options.actions !== null ? ItemActions(h).children(options.actions) : null,
	)
	return options.table === undefined && options.footer === undefined
		? card
		: VStack(h, { gap: "4" }).children(card, options.table, options.footer)
}

/** Access is gone: says what stopped and how to resume. */
export const IntegrationAlertNotice = <M>(h: Html.H<M>, text: string) =>
	Typography(h, { size: "xs", tone: "destructive", as: "p" }).attr("role", "alert").children(text)

/** The last sync error, clamped to two lines with the full text on hover. */
export const IntegrationErrorNotice = <M>(h: Html.H<M>, label: string, error: string) =>
	h.p
		.attrs({
			class: "line-clamp-2 text-xs text-muted-foreground [overflow-wrap:anywhere]",
			title: error,
		})
		.children(label, error)

export const IntegrationActions = <M>(h: Html.H<M>, buttons: ReadonlyArray<Content<M>>) =>
	HStack(h, { gap: "2", align: "stretch", wrap: true }).children(...buttons)

export const DisconnectButton = <M>(h: Html.H<M>, options: Readonly<{ isPending: boolean; onClick: M }>) =>
	Button(h, { size: "sm", variant: "outline", isLoading: options.isPending }, ["Disconnect"]).on(
		"click",
		options.onClick,
	)

export type IntegrationStatusCardOptions<S, M> = Readonly<{
	failureTitle: string
	render: (status: S) => Content<M>
	/** Try again's message. */
	onRetry: M
	/** What shows while the read is idle or loading (a 32 high block by default). */
	loading?: (() => Content<M>) | undefined
	/** A failed refresh over shown data: keep `render`ing it (default), or show the failure. */
	stale?: "render" | "failure" | undefined
}>

/** A status read's card: a skeleton while loading, a retry on failure, else `render`. */
export const IntegrationStatusCard = <S, M>(
	h: Html.H<M>,
	status: Keyed<S, LoadFailure>,
	options: IntegrationStatusCardOptions<S, M>,
): Content<M> => {
	const loading = options.loading ?? (() => SkeletonBlock(h, { height: "32" }))
	const failed = (failure: LoadFailure) =>
		ErrorState(h, { failure, title: options.failureTitle, onRetry: options.onRetry })
	return AsyncData.match(status.data, {
		onIdle: loading,
		onLoading: loading,
		onFailure: failed,
		onStale: ({ data, error }) => (options.stale === "failure" ? failed(error) : options.render(data)),
		onRefreshing: (data) => options.render(data),
		onSuccess: (data) => options.render(data),
	})
}

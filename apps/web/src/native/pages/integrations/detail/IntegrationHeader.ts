// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** An integration's detail header and its Connect button, as `page/integrations/view-header` and `view`. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type * as Policy from "@maple/domain/policy"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/ui/stack.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Schema } from "effect"
import { type CatalogEntry, catalogEntry, type IntegrationId } from "../../../../page/integrations/catalog"
import { ConnectProvider } from "../../../../page/integrations/connect"
import { cardStatusOf, HEALTH_TONE, lastSyncText, overviewOf } from "../../../../page/integrations/derive"
import type { Statuses } from "../../../../page/integrations/model"
import { DetailTitle } from "../../../kit/DetailHeader"
import { GatedControl } from "../../../kit/GatedControl"
import { EntryGlyph, EntryPlate } from "../../../kit/IntegrationEntry"
import { RelativeTime } from "../../../kit/RelativeTime"

/** `R`: what a slot's own components need provided (a provider's Sync button). */
export type HeaderSlots<M, R = never> = Readonly<{
	/** A status line replacing the default one while the integration is connected. */
	statusLine?: View.Content<M> | undefined
	/** Controls before the Connect button, shown while connected. */
	actions?: ReadonlyArray<View.Content<M, R>> | undefined
	/** The Connect button, shown while the integration is available. */
	connect?: View.Content<M> | undefined
}>

export type HeaderInputs = Readonly<{
	entry: CatalogEntry
	statuses: Statuses
	nowMs: number
	timeZone: string
}>

/** The title block with the provider's plate and status, then Docs and the header's controls. */
export const IntegrationHeader = <M, R = never>(
	h: Html.H<M>,
	inputs: HeaderInputs,
	slots: HeaderSlots<M, R>,
) => {
	const { entry, statuses, nowMs } = inputs
	const status = cardStatusOf(statuses, entry.id, nowMs)
	const overview = overviewOf(statuses, nowMs, entry.id)
	const connected = overview?.kind === "connected" ? overview : null
	const statusParts =
		connected === null
			? []
			: Arr.filter(
					[connected.stateLabel, connected.context],
					(part): part is string => part !== null && part !== "",
				)
	const lastSync = connected?.lastSync ?? null
	// The plain reading for the truncation title; the line itself carries a timestamp.
	const statusLine = Arr.join(
		lastSync === null ? statusParts : [...statusParts, lastSyncText(lastSync, nowMs)],
		" · ",
	)
	const meta =
		connected !== null && slots.statusLine !== undefined
			? [slots.statusLine]
			: connected !== null && statusLine !== ""
				? [
						HStack(h, { gap: "1.5" }).children(
							StatusDot(h, { tone: HEALTH_TONE[connected.health] }),
							Typography(h, { size: "xs", tone: "muted", truncate: true })
								.attr("title", statusLine)
								.children(
									Arr.join(statusParts, " · "),
									...(lastSync === null
										? []
										: [
												statusParts.length === 0 ? "" : " · ",
												RelativeTime(h, {
													value: lastSync.at,
													nowMs,
													timeZone: inputs.timeZone,
													prefix: lastSync.verb,
												}),
											]),
								),
						),
					]
				: []
	return HStack(h, { wrap: true, className: "gap-x-3 gap-y-2" }).children(
		DetailTitle(h, {
			kind: ["Integration"],
			leading: EntryPlate(h, entry, { size: 18, plateClassName: "size-9 rounded-lg" }),
			title: [entry.name],
			...(connected === null &&
				status !== null && {
					adornment: Badge(h, { variant: status.variant }).children(status.label),
				}),
			meta,
		}),
		HStack(h, {
			gap: "3",
			align: "center",
			justify: "end",
			// A phone wraps the buttons rather than push the last one off screen.
			wrap: true,
			className: "ml-auto min-w-0 basis-full gap-y-2 sm:shrink-0 sm:basis-auto",
		}).children(
			entry.docsUrl !== undefined &&
				h.a
					.attrs({
						href: entry.docsUrl,
						target: "_blank",
						rel: "noreferrer",
						class: hstackClass({
							gap: "1",
							inline: true,
							className: typographyClass({
								size: "xs",
								tone: "muted",
								hoverTone: "foreground",
							}),
						}),
					})
					.children("Docs", Icon(h, "ExternalLinkIcon", { size: 12 })),
			...(connected !== null ? (slots.actions ?? []) : []),
			overview?.kind === "available" && slots.connect !== undefined ? slots.connect : null,
		),
	)
}

export type ConnectButtonInputs<M> = Readonly<{
	integration: IntegrationId
	grants: ReadonlyArray<Policy.Permission>
	isStarting: boolean
	onConnect: M
}>

/** The header's Connect button for an OAuth integration; `undefined` for any other. */
export const ConnectButton = <M>(
	h: Html.H<M>,
	inputs: ConnectButtonInputs<M>,
): View.Content<M> | undefined => {
	const { integration } = inputs
	if (!Schema.is(ConnectProvider)(integration)) return undefined
	const entry = catalogEntry(integration)
	const control = (isDisabled: boolean) =>
		Button(h, { size: "sm", isLoading: inputs.isStarting, isDisabled }, [
			EntryGlyph(h, entry, undefined),
			"Connect ",
			entry.name,
		]).on("click", inputs.onConnect)
	// Linear's and Google's starts are gated on the server.
	return integration === "linear" || integration === "google-search-console"
		? GatedControl(h, { grants: inputs.grants }, "integrations:manage", control)
		: control(false)
}

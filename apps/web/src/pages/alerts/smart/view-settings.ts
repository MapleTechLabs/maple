/** The Smart Alerts page's Notifications card: where critical alerts and warnings are sent. */
import type { AlertDestinationDocument } from "@maple/domain/http"
import { SMART_ALERTS_MAX_DESTINATIONS } from "@maple/domain/http/v2"
import type { AlertDestinationId } from "@maple/primitives"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Menu } from "@maple/views/kit/Menu"
import { type MenuEntry, MenuView } from "@maple/views/kit/MenuView"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { makeClientErrorBody } from "@maple/web-data/lib/error-messages"
import { Array as Arr, Option } from "effect"
import { ProviderLogo } from "../../../kit/ProviderLogo"
import { denialReason } from "../../../kit/session-grants"
import { AdminOnlyNote, SettingsSection } from "../../../kit/SettingsSection"
import { routingTabHref } from "../model/shared/escalation-chains"
import {
	isDraftEmpty,
	isRowFull,
	SETTINGS_ROWS,
	type SettingsDraft,
	type SettingsRow,
} from "../model/smart/settings"
import { destinationTarget } from "../rule-editor/derive"
import { SmartAlertsMessage as Msg } from "./messages"

type H = Html.H<Msg>

/** `locked`: the viewer's grants are not read yet, so nothing is offered and nothing is denied. */
export type SettingsAccess = "manage" | "read" | "locked"

export type SettingsForm = Readonly<{
	/** The lists the form shows: the edits, else what is stored. */
	draft: SettingsDraft
	/** Every destination of the org, the same ones alert rules send to. */
	destinations: ReadonlyArray<AlertDestinationDocument>
	access: SettingsAccess
	isDirty: boolean
	isSaving: boolean
	saveError: string | null
	brokenLogos: ReadonlyArray<string>
}>

export type SettingsState =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	/** The destinations' live sync failed or stalled before it delivered any. */
	| Readonly<{ _tag: "SyncFailed" }>
	| Readonly<{ _tag: "Ready"; form: SettingsForm }>

const ROW_COPY = {
	pages: {
		title: "Critical",
		help: "Urgent alerts and updates on open critical incidents.",
		noun: "critical alerts",
		empty: "No destination. Critical alerts are recorded and not sent.",
	},
	warnings: {
		title: "Warnings",
		help: "Lower-urgency alerts that can wait for review.",
		noun: "warnings",
		empty: "No destination. Warnings are recorded and not sent.",
	},
} as const satisfies Record<SettingsRow, unknown>

export const NOTIFICATIONS_HEADING_ID = "smart-alerts-notifications-heading"

/** A row's "Add destination" menu. */
export const addMenuIdOf = (row: SettingsRow): string => `smart-alerts-add-destination-${row}`

const Logo = (h: H, form: SettingsForm, destination: AlertDestinationDocument, hasErrorHandler: boolean) =>
	ProviderLogo(h, {
		type: destination.type,
		size: 30,
		isBare: true,
		className: "flex shrink-0",
		isLogoBroken: form.brokenLogos.includes(destination.type),
		chatConnector: destination.chatConnector ?? undefined,
		onLogoError: hasErrorHandler ? Msg.FailedLoadProviderLogo({ type: destination.type }) : undefined,
	})

/**
 * A destination as the card names it. Several destinations can deliver to one place (two webhooks
 * on a host), so the name a person gave it leads, and where it delivers follows.
 */
const namedTarget = (destination: AlertDestinationDocument) => {
	const { primary, name, context } = destinationTarget(destination)
	return name === null
		? { lead: primary, detail: context, spoken: primary }
		: { lead: name, detail: `${primary} · ${context}`, spoken: `${name}, ${primary}` }
}

const RemoveButton = (h: H, form: SettingsForm, row: SettingsRow, id: AlertDestinationId, name: string) =>
	IconButton(
		h,
		{
			label: `Stop sending ${ROW_COPY[row].noun} to ${name}`,
			variant: "ghost-muted",
			className: "-my-1 shrink-0",
			isDisabled: form.isSaving,
		},
		[Icon(h, "XmarkIcon")],
	).on("click", Msg.ClickedRemoveDestination({ row, id }))

const ChosenRow = (h: H, form: SettingsForm, row: SettingsRow, destination: AlertDestinationDocument) => {
	const { lead, detail, spoken } = namedTarget(destination)
	return HStack(h, { gap: "2.5", align: "center", className: "px-3 py-2" })
		.key(destination.id)
		.children(
			Logo(h, form, destination, true),
			MiddleTruncate(h, {
				text: lead,
				tail: 16,
				className: typographyClass({ size: "sm", weight: "medium" }),
			}),
			Typography(h, {
				size: "xs",
				tone: "muted",
				truncate: true,
				className: "min-w-0 flex-1",
			})
				.attr("title", detail)
				.children(detail),
			!destination.enabled &&
				Badge(h, { variant: "warn", size: "sm", className: "shrink-0" })
					.attrs(tooltipTrigger("Nothing is delivered while the destination is disabled"))
					.children("Disabled"),
			form.access === "manage" && RemoveButton(h, form, row, destination.id, spoken),
		)
}

/** A stored id the live list does not hold (deleted a moment ago, or of a type this build does not know). */
const UnresolvedRow = (h: H, form: SettingsForm, row: SettingsRow, id: AlertDestinationId) =>
	HStack(h, { gap: "2.5", align: "center", className: "px-3 py-2" })
		.key(id)
		.children(
			Typography(h, {
				size: "sm",
				tone: "muted",
				truncate: true,
				className: "min-w-0 flex-1",
			}).children("Destination unavailable"),
			form.access === "manage" && RemoveButton(h, form, row, id, "this unavailable destination"),
		)

const menuEntries = (
	h: H,
	form: SettingsForm,
	available: ReadonlyArray<AlertDestinationDocument>,
): ReadonlyArray<MenuEntry<Msg>> =>
	Arr.map(available, (destination): MenuEntry<Msg> => {
		const { lead, detail, spoken } = namedTarget(destination)
		return {
			_tag: "Item",
			value: destination.id,
			label: destination.enabled ? spoken : `${spoken}, disabled`,
			content: [
				Logo(h, form, destination, false),
				MiddleTruncate(h, { text: lead, tail: 16 }),
				Typography(h, {
					size: "xs",
					tone: "muted",
					truncate: true,
					className: "min-w-0 flex-1",
				})
					.attr("title", detail)
					.children(detail),
				!destination.enabled &&
					Badge(h, { variant: "warn", size: "sm", className: "shrink-0" }).children("Disabled"),
			],
		}
	})

/** The trigger row under a list, and the menu of the org's destinations not in it yet. */
const AddMenu = (
	h: H,
	form: SettingsForm,
	row: SettingsRow,
	available: ReadonlyArray<AlertDestinationDocument>,
) => {
	const id = addMenuIdOf(row)
	return Menu(h, {
		key: id,
		props: { id, align: "start" },
		onEmit: (event) =>
			event._tag === "SelectedItem" ? Msg.PickedDestination({ row, value: event.value }) : undefined,
		view: (menu) =>
			MenuView(h, menu, {
				entries: menuEntries(h, form, available),
				className: "w-96 max-w-[calc(100vw-2rem)]",
				toView: ({ trigger, withTrigger }) =>
					h.span.class("contents").children(
						...withTrigger(
							trigger(
								Pressable(h, {
									label: `Add destination for ${ROW_COPY[row].noun}`,
									isDisabled: form.isSaving,
									className: cn(
										// The list clips what it holds, so the focus ring is drawn inside the row.
										"flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-muted-foreground hover:bg-surface-sunken active:bg-surface-sunken hover:text-foreground active:text-foreground focus-visible:ring-inset",
										// Open, the menu's focus guards follow the trigger, so the panel's divider lands on it.
										menu.isOpen && "border-b border-border-subtle",
									),
								}).children(Icon(h, "PlusIcon", { size: 14 }), "Add destination"),
							),
						),
					),
			}),
	})
}

const ListNote = (h: H, text: string) =>
	Typography(h, { size: "sm", tone: "muted", as: "p", className: "px-3 py-2.5" }).children(text)

/** A row's chosen destinations in the order they were added, then what adds another. */
const DestinationList = (h: H, form: SettingsForm, row: SettingsRow) => {
	const ids = form.draft[row]
	const available = Arr.filter(form.destinations, (destination) => !ids.includes(destination.id))
	return Panel(h, { edge: "subtle", divided: true })
		.attr("aria-label", `${ROW_COPY[row].title} destinations`)
		.children(
			...Arr.map(ids, (id) =>
				Option.match(
					Arr.findFirst(form.destinations, (destination) => destination.id === id),
					{
						onNone: () => UnresolvedRow(h, form, row, id),
						onSome: (destination) => ChosenRow(h, form, row, destination),
					},
				),
			),
			ids.length === 0 && ListNote(h, ROW_COPY[row].empty),
			form.access === "manage" &&
				(isRowFull(ids)
					? ListNote(
							h,
							`${SMART_ALERTS_MAX_DESTINATIONS} destinations is the limit. Remove one to add another.`,
						)
					: available.length > 0 && AddMenu(h, form, row, available)),
		)
}

const FormRow = (h: H, form: SettingsForm, row: SettingsRow) =>
	VStack(h, { gap: "2.5", className: "min-w-0 p-4" })
		.key(row)
		.children(
			h.div
				.class("space-y-0.5")
				.children(
					Heading(h, { level: 3, variant: "subsection" }).children(ROW_COPY[row].title),
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(ROW_COPY[row].help),
				),
			DestinationList(h, form, row),
		)

/** Save and Discard while there are edits; a failed save says why and Save tries again. */
const Footer = (h: H, form: SettingsForm) =>
	HStack(h, { gap: "3", justify: "between", wrap: true, className: "px-4 py-3" }).children(
		form.saveError === null
			? Typography(h, { size: "xs", tone: "muted" }).children(
					form.isSaving ? "Saving" : "Unsaved changes",
				)
			: Typography(h, { size: "xs", tone: "destructive", as: "p", className: "min-w-0" })
					.attr("role", "alert")
					.children(`Couldn't save the destinations. ${form.saveError}`),
		HStack(h, { gap: "2", className: "ml-auto" }).children(
			Button(h, { variant: "outline", size: "sm", isDisabled: form.isSaving }, ["Discard"]).on(
				"click",
				Msg.ClickedDiscardSettings(),
			),
			Button(h, { size: "sm", isLoading: form.isSaving }, ["Save"]).on(
				"click",
				Msg.ClickedSaveSettings(),
			),
		),
	)

/** The org has no destination at all: open the inline destination dialog right here. */
const NoDestinations = (h: H, form: SettingsForm) =>
	VStack(h, { gap: "3", align: "start", className: "p-4" }).children(
		h.div
			.class("space-y-1")
			.children(
				Heading(h, { level: 3, variant: "subsection" }).children("No destinations yet"),
				Typography(h, { size: "sm", tone: "muted", as: "p", className: "font-prose" }).children(
					form.access === "read"
						? "Maple AI Alerts sends to the destinations your alert rules use, and none exist yet."
						: "Connect Slack, Discord, PagerDuty, email, or a webhook right here so Maple can alert you automatically when something goes wrong in production.",
				),
			),
		form.access === "manage" &&
			HStack(h, { gap: "2", align: "center", wrap: true }).children(
				Button(h, { size: "sm", variant: "default", isDisabled: form.isSaving }, [
					Icon(h, "PlusIcon", { size: 14 }),
					"Add a destination",
				]).on("click", Msg.ClickedNewDestination({ target: null })),
				LinkButton(h, { size: "sm", variant: "outline", href: routingTabHref() }, [
					"Routing settings",
				]),
			),
	)

const Ready = (h: H, form: SettingsForm) => {
	const isOrgEmpty = form.destinations.length === 0 && isDraftEmpty(form.draft)
	return [
		Panel(h, { divided: true }).children(
			isOrgEmpty
				? NoDestinations(h, form)
				: h.div
						.class(
							"grid grid-cols-1 divide-y divide-border-subtle md:grid-cols-2 md:divide-x md:divide-y-0",
						)
						.children(Arr.map(SETTINGS_ROWS, (row) => FormRow(h, form, row))),
			// Also under the empty state: removing the last, deleted destination leaves an edit to save.
			(form.isDirty || form.isSaving || form.saveError !== null) && Footer(h, form),
		),
		// The rows say it themselves once there is a destination to choose.
		...(isOrgEmpty
			? [
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"No destination set. Decisions are recorded and nothing is sent.",
					),
				]
			: []),
		...(form.access === "read" ? [AdminOnlyNote(h, [denialReason("alerts:manage")])] : []),
	]
}

/** The `alert_destinations_v2` stream stopped before its first answer. */
const SYNC_UNAVAILABLE = makeClientErrorBody({
	_tag: "@maple/web/errors/SyncUnavailable",
	code: "sync_unavailable",
	title: "Couldn't load the destinations",
	message: "Live sync is unavailable.",
	retryable: false,
	recovery: "retry",
})

const body = (h: H, state: SettingsState) => {
	switch (state._tag) {
		case "Loading":
			return [Skeleton(h, { className: "h-52 w-full" })]
		case "Failed":
			return [
				ErrorState(h, {
					failure: state.failure,
					title: "Couldn't load the destinations",
					variant: "row",
					onRetry: Msg.ClickedRetry(),
				}),
			]
		case "SyncFailed":
			return [
				ErrorState(h, {
					failure: SYNC_UNAVAILABLE,
					title: "Couldn't load the destinations",
					variant: "row",
					onRetry: Msg.ClickedReconnect(),
				}),
			]
		case "Ready":
			return Ready(h, state.form)
	}
}

/** Where Smart Alerts sends critical alerts and warnings: two lists of the org's destinations, saved together. */
export const Notifications = (h: H, state: SettingsState) => {
	const canCreate =
		state._tag === "Ready" && state.form.access === "manage" && state.form.destinations.length > 0
	return SettingsSection(
		h,
		{
			id: NOTIFICATIONS_HEADING_ID,
			title: "Notifications",
			description: ["Where Maple AI Alerts sends what it decides. A destination can be in both lists."],
			actions: canCreate
				? Button(h, { size: "sm", variant: "outline", isDisabled: state.form.isSaving }, [
						Icon(h, "PlusIcon", { size: 14 }),
						"New destination",
					]).on("click", Msg.ClickedNewDestination({ target: null }))
				: undefined,
			framed: false,
		},
		body(h, state),
	)
}

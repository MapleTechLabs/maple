// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** A `chat` destination's channel picker (Effect UI), as `page/alerts/destination/chat-fields-view`. */
import type { V2ChatDestination } from "@maple/domain/http/v2"
import type { Html } from "@effect/ui/html"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Combobox, inputId } from "@maple/views/kit/Combobox"
import { ComboboxView } from "@maple/views/kit/ComboboxView"
import { Field, FieldError, type FieldIds, FieldLabel, type FieldState } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { RefreshButton } from "@maple/views/kit/RefreshButton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	channelLabel,
	channelPickerView,
	resolveSearchQuery,
} from "../../../page/alerts/shared/channel-search"
import { destinationProvider } from "../../../page/alerts/shared/providers"
import { AppRoute, hrefOf } from "../../../route"
import type { DestinationForm } from "./form"
import { DestinationDialogMessage as Msg } from "./messages"

type H = Html.H<Msg>
type Channels = AsyncResult.AsyncResult<ReadonlyArray<V2ChatDestination>, LoadFailure>

export const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}

/** One dialog is open at a time, so the picker keeps a fixed id. */
export const CHANNEL_COMBOBOX_ID = "destination-chat-channel"

/** The label points at the combobox input. */
const IDS: FieldIds = {
	control: inputId(CHANNEL_COMBOBOX_ID),
	label: "destination-chat-channel-label",
	error: "destination-chat-channel-error",
}

/** The listed channels; a failed re-read keeps the last list, as the other channel pickers do. */
export const channelsOf = (channels: Channels): ReadonlyArray<V2ChatDestination> =>
	Option.getOrElse(AsyncResult.value(channels), () => [])

export const labelOf = (channel: V2ChatDestination): string =>
	channelLabel({ name: channel.name, is_private: channel.private })

/** The form's channel as the input shows it: its label, or `#name` / the id when not listed. */
export const selectedLabel = (channels: Channels, form: DestinationForm): string =>
	Option.match(
		Arr.findFirst(channelsOf(channels), (channel) => channel.id === form.chatChannelId),
		{
			onNone: () => (form.chatChannelId === "" ? "" : `#${form.chatChannelName || form.chatChannelId}`),
			onSome: labelOf,
		},
	)

const failureOf = (channels: Channels): Option.Option<LoadFailure> =>
	AsyncResult.isFailure(channels) ? AsyncResult.error(channels) : Option.none()

const status = (
	h: H,
	channels: Channels,
	form: DestinationForm,
	connectorName: string,
	isLoading: boolean,
) => {
	const failure = failureOf(channels)
	if (Option.isSome(failure) && failure.value.code === "integration_not_connected")
		return HStack(h, { gap: "2", wrap: true }).children(
			FieldError(h, { ids: IDS, className: "text-2xs", state: IDLE }).children(failure.value.message),
			LinkButton(
				h,
				{
					size: "xs",
					variant: "outline",
					href: hrefOf(
						AppRoute.Integrations({ search: { integration: `chat-${form.chatConnector}` } }),
					),
				},
				[`Open ${connectorName} integration`, Icon(h, "ArrowRightIcon")],
			).attrs({ target: "_blank", rel: "noreferrer" }),
		)
	if (Option.isSome(failure)) {
		const isPermission = failure.value.type === "permission_error"
		return HStack(h, { gap: "2" }).children(
			FieldError(h, { ids: IDS, className: "text-2xs", state: IDLE }).children(
				isPermission
					? "Listing a workspace's channels is limited to org admins."
					: `Couldn't load ${connectorName} channels.`,
			),
			!isPermission &&
				Button(h, { size: "xs", variant: "ghost" }, ["Try again"]).on(
					"click",
					Msg.ClickedRefreshChannels(),
				),
		)
	}
	return channelsOf(channels).length === 0 && !isLoading
		? Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
				"No channels returned. Make sure the Maple bot can see at least one channel, then hit Refresh.",
			)
		: undefined
}

const header = (h: H, form: DestinationForm, isEditing: boolean, isLoading: boolean) => {
	const storedName =
		isEditing && form.chatChannelId.length === 0 && form.chatChannelName.length > 0
			? form.chatChannelName
			: null
	return HStack(h, { gap: "2", justify: "between" }).children(
		FieldLabel(h, { ids: IDS, className: "text-xs", state: IDLE }).children("Channel"),
		HStack(h, { gap: "1.5", shrink: true }).children(
			storedName !== null &&
				Typography(h, { size: "2xs", tone: "muted", truncate: true }).children(
					"Currently ",
					Typography(h, { tone: "foreground", weight: "medium" }).children(`#${storedName}`),
				),
			RefreshButton(h, {
				size: "xs",
				variant: "ghost",
				className: "-my-1 h-6 gap-1 px-1.5 text-2xs text-muted-foreground",
				onRefresh: Msg.ClickedRefreshChannels(),
				isPending: isLoading,
			}),
		),
	)
}

export type ChatFieldsInputs = Readonly<{
	channels: Channels
	form: DestinationForm
	isEditing: boolean
	/** What the picker's input holds. */
	query: string
}>

/** The channel field of a `chat` destination, or why its workspace is gone. */
export const ChatFields = (h: H, { channels, form, isEditing, query }: ChatFieldsInputs) => {
	if (form.chatWorkspaceId === null)
		return h.div
			.class("space-y-2 rounded-md border border-dashed border-border-subtle p-3")
			.children(
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					"This destination's chat workspace isn't available. Create a new destination from a linked workspace instead.",
				),
			)
	const connectorName = destinationProvider("chat", form.chatConnector).label
	const isLoading = AsyncResult.isInitial(channels) || channels.waiting
	const listed = channelsOf(channels)
	const selected = Arr.findFirst(listed, (channel) => channel.id === form.chatChannelId)
	const resolved = resolveSearchQuery(
		query,
		Option.getOrUndefined(
			Option.map(selected, (channel) => ({ name: channel.name, is_private: channel.private })),
		),
	)
	const picker = channelPickerView(
		Arr.map(listed, (channel) => ({ ...channel, is_private: channel.private, is_member: true })),
		resolved,
		form.chatChannelId || null,
	)
	const byLabel = new Map(Arr.map(picker.visible, (channel) => [labelOf(channel), channel] as const))
	const items = [...byLabel.keys()]
	const label = selectedLabel(channels, form)
	return Field(h, { className: "items-stretch gap-1.5", state: IDLE }).children(
		header(h, form, isEditing, isLoading),
		Combobox(h, {
			// Restarted once the list answers, so the input reads the stored channel's label.
			key: `${CHANNEL_COMBOBOX_ID}-${listed.length > 0 ? "listed" : "empty"}`,
			props: { id: CHANNEL_COMBOBOX_ID, mode: "single", items, selected: label === "" ? [] : [label] },
			onEmit: (event) =>
				event._tag === "ChangedValue"
					? Msg.PickedChannel({ label: event.value })
					: event._tag === "ChangedInput"
						? Msg.TypedChannel({ value: event.value })
						: undefined,
			view: (combobox) => {
				const parts = ComboboxView(h, combobox, {
					items,
					placeholder: isLoading ? "Loading channels…" : "Search channels…",
					emptyText: isLoading
						? "Loading channels…"
						: listed.length === 0
							? "No channels loaded yet"
							: "No channels match",
					startAddon: Icon(h, "MagnifierIcon"),
					className: "w-full",
					renderItem: (value) => {
						const channel = byLabel.get(value)
						return [
							HStack(h, { gap: "2", as: "span" }).children(
								Typography(h, { truncate: true }).children(`#${channel?.name ?? value}`),
								channel?.private === true &&
									Typography(h, { size: "2xs", tone: "muted" }).children("private"),
							),
						]
					},
				})
				return h.div.class("contents").children(parts.field, parts.rest)
			},
		}),
		status(h, channels, form, connectorName, isLoading),
		h.p
			.class("flex items-start gap-1.5 text-2xs text-muted-foreground")
			.children(
				Icon(h, "CircleInfoIcon", { size: 12, className: "mt-0.5 shrink-0" }),
				h.span.children(
					"Private channels are listed once the Maple bot has been added to them. Use Send test after saving to check it can post.",
				),
			),
	)
}

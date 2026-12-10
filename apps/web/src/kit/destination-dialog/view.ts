// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The destination dialog's view (Effect UI), as `page/alerts/destination/view`. */
import type { AlertDestinationType } from "@maple/domain/http"
import type { V2ChatConnector } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { suggestedDestinationName } from "@maple/web-data/alerts/form-utils"
import { Button } from "@maple/views/kit/Button"
import { CardButton } from "@maple/views/kit/CardButton"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { FieldLabel } from "@maple/views/kit/Field"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Grid } from "@maple/views/kit/Grid"
import { Panel } from "@maple/views/kit/Panel"
import { SettingRow } from "@maple/views/kit/SettingRow"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack } from "@maple/views/kit/Stack"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { SwitchControl } from "@maple/views/kit/Switch"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { styleText } from "@maple/views/kit/style-text"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { waitingFor } from "../../pages/alerts/model/shared/chat-connect"
import { destinationProvider, destinationTypesFor, providerOf } from "../../pages/alerts/model/shared/providers"
import { GatedControl } from "../GatedControl"
import { ProviderLogo } from "../ProviderLogo"
import { ChatFields } from "./chat"
import type { DestinationDialogQueries } from "./def"
import { EmailFields } from "./email"
import { ConnectionFields, FieldBlock, idsOf, stateOf, TextInput } from "./fields"
import { isFormReady, toFormState } from "./form"
import { LinearFields } from "./linear"
import {
	type DestinationDialogModel,
	DestinationDialogMessage as Msg,
	type DestinationDialogProps,
} from "./messages"

type H = Html.H<Msg>
type Content = View.Content<Msg>

const Logo = (
	h: H,
	model: DestinationDialogModel,
	type: AlertDestinationType,
	size: number,
	chatConnector?: string,
) =>
	ProviderLogo(h, {
		type,
		chatConnector,
		size,
		isLogoBroken: Arr.contains(model.brokenLogos, type),
		onLogoError: Msg.FailedLoadProviderLogo({ type }),
	})

type TileOptions = Readonly<{
	key: string
	type: AlertDestinationType
	chatConnector?: string | undefined
	label?: string | undefined
	description?: string | undefined
	isSelected: boolean
	/** The tile's popup is out: it disables and spins. */
	isBusy?: boolean | undefined
	isLocked?: boolean | undefined
	onSelect: Msg
}>

const ProviderTile = (h: H, model: DestinationDialogModel, options: TileOptions) => {
	const provider = destinationProvider(options.type, options.chatConnector)
	return CardButton(h, {
		isSelected: options.isSelected,
		isDisabled: options.isBusy === true || options.isLocked === true,
		// Selection takes the provider's accent; a busy tile stays solid so its spinner reads.
		className: cn(
			"relative flex flex-col items-start gap-2 overflow-hidden p-3 disabled:opacity-100",
			options.isSelected &&
				"border-(--tile-accent) bg-surface-sunken hover:border-(--tile-accent) active:border-(--tile-accent) hover:bg-surface-sunken active:bg-surface-sunken",
		),
	})
		.key(options.key)
		.attr("style", styleText({ "--tile-accent": provider.accent }))
		.on("click", options.onSelect)
		.children(
			h.span.attrs({
				"aria-hidden": "true",
				class: cn(
					"pointer-events-none absolute inset-0 transition-opacity",
					options.isSelected ? "opacity-100" : "opacity-0",
				),
				style: styleText({
					background: `radial-gradient(circle at 0% 0%, ${provider.accentBg}, transparent 60%)`,
				}),
			}),
			HStack(h, { gap: "2.5", align: "center", className: "relative w-full" }).children(
				Logo(h, model, options.type, 32, options.chatConnector),
				Typography(h, { size: "sm", weight: "medium", truncate: true }).children(
					options.label ?? provider.label,
				),
				options.isBusy === true && Spinner(h, "ml-auto", 12),
			),
			h.p
				.class("relative text-2xs leading-snug text-muted-foreground")
				.children(options.description ?? provider.description),
		)
}

/** Linked chat workspaces first, then the provider types. Linking a workspace installs it: `integrations:manage`. */
const ProviderPicker = (
	h: H,
	model: DestinationDialogModel,
	connectors: ReadonlyArray<V2ChatConnector>,
	grants: ReadonlyArray<Policy.Permission>,
) => {
	const isDiscordLinked = Arr.some(connectors, (c) => c.id === "discord" && c.workspaces.length > 0)
	return Grid(h, { cols: 2, gap: "2" }).children(
		Arr.flatMap(connectors, (connector): ReadonlyArray<Content> => {
			if (connector.workspaces.length > 0)
				return Arr.map(connector.workspaces, (workspace) =>
					ProviderTile(h, model, {
						key: workspace.id,
						type: "chat",
						chatConnector: connector.id,
						label:
							connector.workspaces.length > 1
								? `${connector.name} · ${workspace.name}`
								: connector.name,
						description: `Post to a channel in ${workspace.name}.`,
						isSelected: model.form.type === "chat" && model.form.chatWorkspaceId === workspace.id,
						onSelect: Msg.ClickedChatWorkspace({
							connector: connector.id,
							workspaceId: workspace.id,
						}),
					}),
				)
			if (!connector.available || connector.id === "discord") return []
			// Not linked yet: the tile links a workspace in a popup, the form stays as it is.
			const isWaiting = waitingFor(model.chatConnect) === connector.id
			return [
				GatedControl(
					h,
					{ grants },
					"integrations:manage",
					(isLocked) =>
						ProviderTile(h, model, {
							key: connector.id,
							type: "chat",
							chatConnector: connector.id,
							label: connector.name,
							description: isWaiting
								? `Finish in the ${connector.name} window. This form stays as it is.`
								: `Connect a ${connector.name} workspace, then pick a channel.`,
							isSelected: false,
							isBusy: isWaiting,
							isLocked,
							onSelect: Msg.ClickedConnectChat({ connector: connector.id }),
						}),
					{ className: "w-full" },
				),
			]
		}),
		Arr.map(destinationTypesFor(isDiscordLinked), (type) =>
			ProviderTile(h, model, {
				key: type,
				type,
				...(type === "discord" && isDiscordLinked && { label: "Discord webhook" }),
				isSelected: model.form.type === type,
				onSelect: Msg.ClickedProvider({ type }),
			}),
		),
	)
}

const FieldHelper = (h: H, type: AlertDestinationType) => {
	const provider = providerOf(type)
	return provider.docsUrl === undefined
		? undefined
		: TextLink(h, { href: provider.docsUrl, size: "2xs", tone: "muted" })
				.attrs({ target: "_blank", rel: "noreferrer" })
				.children(provider.docsLabel ?? "Docs", " ↗")
}

const SendTo = (
	h: H,
	props: DestinationDialogProps,
	model: DestinationDialogModel,
	queries: DestinationDialogQueries,
) => {
	const provider = destinationProvider(model.form.type, model.form.chatConnector)
	return h.div.class("space-y-2").children(
		Eyebrow(h, { variant: "label", as: "div" }, ["Send to"]),
		model.isProviderLocked
			? Panel(h, { className: "flex-row items-center justify-between gap-3 px-3 py-2" }).children(
					HStack(h, { gap: "2.5", shrink: true, as: "span" }).children(
						Logo(h, model, model.form.type, 28, model.form.chatConnector),
						Typography(h, { size: "sm", weight: "medium", truncate: true }).children(
							provider.label,
						),
					),
					Button(h, { variant: "ghost", size: "xs" }, ["Change"]).on(
						"click",
						Msg.ClickedUnlockProvider(),
					),
				)
			: ProviderPicker(
					h,
					model,
					Option.getOrElse(AsyncResult.value(queries.connectors), () => []),
					props.grants,
				),
	)
}

/** The provider's own fields: the connection, or the email, Linear and chat pickers. */
const ProviderFields = (
	h: H,
	props: DestinationDialogProps,
	model: DestinationDialogModel,
	queries: DestinationDialogQueries,
): View.Children<Msg> => {
	const isEditing = props.editingId !== null
	const { form } = model
	switch (form.type) {
		case "email":
			return props.isEmailAvailable
				? [EmailFields(h, { members: queries.members, form, query: model.memberQuery })]
				: [
						Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
							"Email destinations target workspace members and require Clerk authentication, which is not enabled in this deployment.",
						),
					]
		case "linear":
			return [
				LinearFields(h, {
					status: queries.linearStatus,
					teams: queries.linearTeams,
					linear: model.linear,
					form,
					isEditing,
					grants: props.grants,
				}),
			]
		case "chat":
			return [ChatFields(h, { channels: queries.channels, form, isEditing, query: model.channelQuery })]
		default:
			return ConnectionFields(h, model, isEditing)
	}
}

const Connection = (
	h: H,
	props: DestinationDialogProps,
	model: DestinationDialogModel,
	queries: DestinationDialogQueries,
) => {
	const isEditing = props.editingId !== null
	const nameIds = idsOf("name")
	return h.div.class("space-y-2").children(
		HStack(h, { justify: "between" }).children(
			Eyebrow(h, { variant: "label", as: "div" }, ["Connection"]),
			FieldHelper(h, model.form.type),
		),
		Panel(h, { padded: true, className: "space-y-3" }).children(
			FieldBlock(h, [
				FieldLabel(h, {
					ids: nameIds,
					className: "text-xs",
					state: stateOf(model.form.name),
				}).children(
					"Name",
					!isEditing && Typography(h, { tone: "muted", weight: "normal" }).children("optional"),
				),
				TextInput(h, model.form, {
					name: "name",
					field: "name",
					placeholder: suggestedDestinationName(toFormState(model.form)) || "Production paging",
				}),
			]),
			ProviderFields(h, props, model, queries),
		),
	)
}

const Delivery = (h: H, model: DestinationDialogModel) =>
	h.div.class("space-y-2").children(
		Eyebrow(h, { variant: "label", as: "div" }, ["Delivery"]),
		SettingRow(h, {
			ids: {
				control: "destination-enabled-input",
				label: "destination-enabled-label",
				description: "destination-enabled-description",
			},
			framed: true,
			className: "border-border-subtle bg-card px-4 py-3",
			label: "Enabled",
			description: "Disabled destinations stay attached to rules but won't receive notifications.",
			filled: model.form.enabled,
			control: SwitchControl(h, {
				id: "destination-enabled",
				inputId: "destination-enabled-input",
				isChecked: model.form.enabled,
				labelledBy: "destination-enabled-label",
				onToggle: Msg.ToggledEnabled(),
			}),
		}),
	)

/** The add or edit form in its dialog. */
export const DestinationDialogView = (
	h: H,
	props: DestinationDialogProps,
	model: DestinationDialogModel,
	queries: DestinationDialogQueries,
) => {
	const isEditing = props.editingId !== null
	const provider = destinationProvider(model.form.type, model.form.chatConnector)
	return FormDialog(h, {
		id: props.id,
		open: props.open,
		onClose: Msg.RequestedClose(),
		className: "sm:max-w-xl",
		titleClassName: hstackClass({ gap: "2.5" }),
		title: [
			isEditing && Logo(h, model, model.form.type, 28, model.form.chatConnector),
			isEditing ? `Edit ${provider.label} destination` : "Add destination",
		],
		description: "Where Maple sends a rule's notifications. Any rule can reuse it.",
		panelClassName: "space-y-5",
		fields: [
			!isEditing && SendTo(h, props, model, queries),
			Connection(h, props, model, queries),
			isEditing && Delivery(h, model),
		],
		onSubmit: Msg.ClickedSave(),
		submitLabel: isEditing ? "Save changes" : `Add ${provider.label} destination`,
		isPending: model.isSaving,
		isSubmitDisabled: !isFormReady(model.form, isEditing),
	})
}

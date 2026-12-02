import {
	type AlertDestinationType,
	isIncidentIoAlertSourceId,
	TEAMS_WEBHOOK_URL_PROBLEM_MESSAGES,
	teamsWebhookUrlProblem,
} from "@maple/domain/http"
import { cn } from "@maple/ui/lib/utils"
import { suggestedDestinationName } from "@maple/web-data/alerts/form-utils"
import { isClerkAuthEnabled } from "../../../platform/auth-mode"
import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { button } from "@maple/views/ui/button"
import { cardButton } from "@maple/views/ui/card-button"
import { formDialog } from "@maple/views/ui/form-dialog"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { field, fieldDescription, fieldError, type FieldIds, fieldLabel, input } from "@maple/views/ui/field"
import type { FieldState } from "@maple/views/ui/input"
import { inlineCode } from "@maple/views/ui/inline-code"
import { listRow } from "@maple/views/ui/list-row"
import { panel } from "@maple/views/ui/panel"
import { settingRow } from "@maple/views/ui/setting-row"
import { switchControl } from "@maple/views/ui/switch"
import { destinationProvider, providerLogo, providerOf, destinationTypesFor } from "../shared/providers"
import {
	isFormReady,
	isValidGoogleChatWebhookUrl,
	isValidPagerDutyKey,
	isValidTelegramToken,
	Message,
	type Model,
} from "./dialog"
import { chatFields } from "./chat-fields-view"
import { emailFields } from "./email-fields-view"
import { linearFields } from "./linear-fields-view"
import { waitingFor } from "../shared/chat-connect"
import { spinner } from "@maple/views/ui/spinner"
import { type TextField, toFormState } from "./form"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { hstack, hstackClass } from "@maple/views/ui/stack"
import { grid } from "@maple/views/ui/grid"
import { Array as Arr, String as Str } from "effect"
import { textLink } from "@maple/views/ui/text-link"
import type * as Policy from "@maple/domain/policy"
import { gatedControl } from "../../kit/session-grants"

type H = HtmlBuilder<Message>

const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}
const TELEGRAM_CHAT_TYPE_LABELS = new Map([
	["private", "Direct message"],
	["group", "Group"],
	["supergroup", "Group"],
	["channel", "Channel"],
])

const ids = (name: string, hasDescription = false): FieldIds => {
	const base = {
		control: `destination-${name}`,
		label: `destination-${name}-label`,
		error: `destination-${name}-error`,
	}
	return hasDescription ? { ...base, description: `destination-${name}-description` } : base
}

const stateOf = (value: string): FieldState => ({ ...IDLE, isFilled: value !== "" })

const textInput = (
	h: H,
	model: Model,
	options: Readonly<{
		name: string
		field: TextField
		placeholder: string
		className?: string
		type?: string
		hasDescription?: boolean
	}>,
) =>
	input(h, {
		ids: ids(options.name, options.hasDescription),
		state: stateOf(model.form[options.field]),
		attributes: [
			h.Value(model.form[options.field]),
			h.Placeholder(options.placeholder),
			h.OnInput((value) => Message.ChangedField({ field: options.field, value })),
			...(options.type === undefined ? [] : [h.Type(options.type), h.Attribute("autocomplete", "off")]),
		],
		className: options.className,
	})

const logo = (h: H, model: Model, type: AlertDestinationType, size: number, chatConnector?: string) =>
	providerLogo(h, {
		type,
		chatConnector,
		size,
		isLogoBroken: model.brokenLogos.includes(type),
		onLogoError: Message.FailedLoadProviderLogo({ type }),
	})

const providerTile = (
	h: H,
	model: Model,
	options: Readonly<{
		key: string
		type: AlertDestinationType
		chatConnector?: string
		label?: string
		description?: string
		isSelected: boolean
		/** The tile's popup is out: it disables and spins. */
		isBusy?: boolean
		isLocked?: boolean
		onSelect: Message
	}>,
): Html => {
	const provider = destinationProvider(options.type, options.chatConnector)
	return cardButton(
		h,
		{
			onClick: options.onSelect,
			isSelected: options.isSelected,
			isDisabled: options.isBusy === true || options.isLocked === true,
			// Selection takes the provider's accent; a busy tile stays solid so its spinner reads.
			className: cn(
				"relative flex flex-col items-start gap-2 overflow-hidden p-3 disabled:opacity-100",
				options.isSelected &&
					"border-(--tile-accent) bg-surface-sunken hover:border-(--tile-accent) active:border-(--tile-accent) hover:bg-surface-sunken active:bg-surface-sunken",
			),
			attributes: [h.Key(options.key), h.Style({ "--tile-accent": provider.accent })],
		},
		[
			h.span([
				h.AriaHidden(true),
				h.Class(
					cn(
						"pointer-events-none absolute inset-0 transition-opacity",
						options.isSelected ? "opacity-100" : "opacity-0",
					),
				),
				h.Style({
					background: `radial-gradient(circle at 0% 0%, ${provider.accentBg}, transparent 60%)`,
				}),
			]),
			hstack(h, { gap: "2.5", align: "center", className: "relative w-full" }, [
				logo(h, model, options.type, 32, options.chatConnector),
				typography(h, { size: "sm", weight: "medium", truncate: true }, [
					options.label ?? provider.label,
				]),
				...(options.isBusy === true ? [spinner(h, "ml-auto", 12)] : []),
			]),
			h.p(
				[h.Class("relative text-2xs leading-snug text-muted-foreground")],
				[options.description ?? provider.description],
			),
		],
	)
}

/** Linked chat workspaces first, then the provider types. Linking a workspace installs it: `integrations:manage`. */
const providerPicker = (h: H, model: Model, grants: ReadonlyArray<Policy.Permission>): Html => {
	const connectors = model.connectors ?? []
	const isDiscordLinked = Arr.some(connectors, (c) => c.id === "discord" && c.workspaces.length > 0)
	return grid(h, { cols: 2, gap: "2" }, [
		...Arr.flatMap(connectors, (connector) => {
			if (connector.workspaces.length > 0)
				return Arr.map(connector.workspaces, (workspace) =>
					providerTile(h, model, {
						key: workspace.id,
						type: "chat",
						chatConnector: connector.id,
						label:
							connector.workspaces.length > 1
								? `${connector.name} · ${workspace.name}`
								: connector.name,
						description: `Post to a channel in ${workspace.name}.`,
						isSelected: model.form.type === "chat" && model.form.chatWorkspaceId === workspace.id,
						onSelect: Message.ClickedChatWorkspace({
							connector: connector.id,
							workspaceId: workspace.id,
						}),
					}),
				)
			if (!connector.available || connector.id === "discord") return []
			// Not linked yet: the tile links a workspace in a popup, the form stays as it is.
			const isWaiting = waitingFor(model.chatConnect) === connector.id
			return [
				gatedControl(
					h,
					{ grants },
					"integrations:manage",
					(isLocked) =>
						providerTile(h, model, {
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
							onSelect: Message.ClickedConnectChat({ connector: connector.id }),
						}),
					{ className: "w-full" },
				),
			]
		}),
		...Arr.map(destinationTypesFor(isDiscordLinked), (type) =>
			providerTile(h, model, {
				key: type,
				type,
				...(type === "discord" && isDiscordLinked && { label: "Discord webhook" }),
				isSelected: model.form.type === type,
				onSelect: Message.ClickedProvider({ type }),
			}),
		),
	])
}

const fieldBlock = (h: H, children: ReadonlyArray<Html>, state: FieldState = IDLE) =>
	field(h, { className: "items-stretch gap-1.5", state }, children)

const connectionFields = (
	h: H,
	model: Model,
	isEditing: boolean,
	isEmailAvailable: boolean,
): ReadonlyArray<Html> => {
	const { form } = model
	switch (form.type) {
		case "pagerduty": {
			const isBadKey =
				Str.trim(form.integrationKey).length > 0 && !isValidPagerDutyKey(form.integrationKey)
			const fieldIds = ids("integration", true)
			return [
				fieldBlock(h, [
					fieldLabel(
						h,
						{ ids: fieldIds, className: "text-xs", state: stateOf(form.integrationKey) },
						"Integration key",
					),
					textInput(h, model, {
						name: "integration",
						field: "integrationKey",
						placeholder: isEditing
							? "Leave blank to keep current key"
							: "e.g. R0XXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
						className: typographyClass({ size: "xs", mono: true }),
						hasDescription: true,
					}),
					...(isBadKey
						? [
								fieldError(
									h,
									{
										ids: fieldIds,
										className: "text-2xs",
										state: stateOf(form.integrationKey),
									},
									"That isn't a routing key (must be 32 characters). A ~20-character REST API token won't work. Copy the Events API v2 integration key.",
								),
							]
						: []),
					fieldDescription(
						h,
						{ ids: fieldIds, className: "text-2xs", state: stateOf(form.integrationKey) },
						[
							"In PagerDuty: open the service → Integrations → add or select an",
							" ",
							textLink(
								h,
								{
									href: "https://maple.dev/docs/alerting/notification-destinations#pagerduty",
									tone: "muted",
									className: "inline",
									attributes: [h.Target("_blank"), h.Rel("noreferrer")],
								},
								["Events API v2"],
							),
							" ",
							"integration → copy its Integration Key (32 characters). A REST API token won't work.",
						],
					),
				]),
			]
		}
		case "discord": {
			const fieldIds = ids("discord-webhook", true)
			return [
				fieldBlock(h, [
					fieldLabel(
						h,
						{ ids: fieldIds, className: "text-xs", state: stateOf(form.webhookUrl) },
						"Discord webhook URL",
					),
					textInput(h, model, {
						name: "discord-webhook",
						field: "webhookUrl",
						placeholder: isEditing
							? "Leave blank to keep current webhook"
							: "https://discord.com/api/webhooks/...",
						className: typographyClass({ size: "xs", mono: true }),
						hasDescription: true,
					}),
					fieldDescription(
						h,
						{ ids: fieldIds, className: "text-2xs", state: stateOf(form.webhookUrl) },
						"In Discord: Channel settings → Integrations → Webhooks → New Webhook, then copy the URL.",
					),
				]),
			]
		}
		case "google-chat": {
			const fieldIds = ids("google-chat-webhook", true)
			const isBadUrl =
				Str.trim(form.webhookUrl).length > 0 && !isValidGoogleChatWebhookUrl(form.webhookUrl)
			return [
				fieldBlock(h, [
					fieldLabel(
						h,
						{ ids: fieldIds, className: "text-xs", state: stateOf(form.webhookUrl) },
						"Google Chat webhook URL",
					),
					textInput(h, model, {
						name: "google-chat-webhook",
						field: "webhookUrl",
						placeholder: isEditing
							? "Leave blank to keep current webhook"
							: "https://chat.googleapis.com/v1/spaces/.../messages?key=...&token=...",
						className: typographyClass({ size: "xs", mono: true }),
						hasDescription: true,
					}),
					...(isBadUrl
						? [
								fieldError(
									h,
									{ ids: fieldIds, className: "text-2xs", state: stateOf(form.webhookUrl) },
									"That isn't a Google Chat webhook URL. It starts with https://chat.googleapis.com/v1/spaces/ and has a key and a token; a link to the space won't work.",
								),
							]
						: []),
					fieldDescription(
						h,
						{ ids: fieldIds, className: "text-2xs", state: stateOf(form.webhookUrl) },
						"In Google Chat: open the space → Apps & integrations → Webhooks → Add webhook, then copy the URL.",
					),
				]),
			]
		}
		case "microsoft-teams":
			return teamsFields(h, model, isEditing)
		case "incident-io":
			return incidentIoFields(h, model, isEditing)
		case "telegram":
			return telegramFields(h, model, isEditing)
		case "webhook":
			return [
				fieldBlock(h, [
					fieldLabel(
						h,
						{ ids: ids("url"), className: "text-xs", state: stateOf(form.url) },
						"Webhook URL",
					),
					textInput(h, model, {
						name: "url",
						field: "url",
						placeholder: isEditing
							? "Leave blank to keep current URL"
							: "https://example.com/maple-alerts",
						className: typographyClass({ size: "xs", mono: true }),
					}),
				]),
				fieldBlock(h, [
					fieldLabel(
						h,
						{ ids: ids("secret"), className: "text-xs", state: stateOf(form.signingSecret) },
						"Signing secret",
					),
					textInput(h, model, {
						name: "secret",
						field: "signingSecret",
						placeholder: isEditing
							? "Leave blank to keep current secret"
							: "Optional HMAC secret",
						className: typographyClass({ size: "xs", mono: true }),
					}),
				]),
			]
		case "email":
			return isEmailAvailable
				? [
						emailFields(h, {
							model: model.email,
							form,
							toMessage: (message) => Message.GotEmailFieldsMessage({ message }),
						}),
					]
				: [
						typography(h, { size: "2xs", tone: "muted", as: "p" }, [
							"Email destinations target workspace members and require Clerk authentication, which is not enabled in this deployment.",
						]),
					]
		case "linear":
			return [
				linearFields(h, {
					model: model.linear,
					form,
					isEditing,
					toMessage: (message) => Message.GotLinearFieldsMessage({ message }),
				}),
			]
		case "chat":
			return [
				chatFields(h, {
					model: model.chat,
					form,
					isEditing,
					toMessage: (message) => Message.GotChatFieldsMessage({ message }),
				}),
			]
		default:
			return []
	}
}

const teamsFields = (h: H, model: Model, isEditing: boolean): ReadonlyArray<Html> => {
	const { form } = model
	const fieldIds = ids("teams-webhook", true)
	const problem = Str.trim(form.webhookUrl).length > 0 ? teamsWebhookUrlProblem(form.webhookUrl) : null
	return [
		fieldBlock(h, [
			fieldLabel(
				h,
				{ ids: fieldIds, className: "text-xs", state: stateOf(form.webhookUrl) },
				"Workflows webhook URL",
			),
			textInput(h, model, {
				name: "teams-webhook",
				field: "webhookUrl",
				placeholder: isEditing
					? "Leave blank to keep current webhook"
					: "https://….environment.api.powerplatform.com/powerautomate/automations/direct/workflows/…",
				className: typographyClass({ size: "xs", mono: true }),
				hasDescription: true,
			}),
			...(problem === null
				? []
				: [
						fieldError(
							h,
							{ ids: fieldIds, className: "text-2xs", state: stateOf(form.webhookUrl) },
							TEAMS_WEBHOOK_URL_PROBLEM_MESSAGES[problem],
						),
					]),
			fieldDescription(
				h,
				{ ids: fieldIds, className: "text-2xs", state: stateOf(form.webhookUrl) },
				'In Teams: open the channel → ⋯ → Workflows → "Post to a channel when a webhook request is received", then copy the URL. Leave the trigger\'s "Who can trigger the flow" on Anyone.',
			),
		]),
	]
}

const incidentIoFields = (h: H, model: Model, isEditing: boolean): ReadonlyArray<Html> => {
	const { form } = model
	const sourceIds = ids("incident-io-source", true)
	const tokenIds = ids("incident-io-token", true)
	const isBadId =
		Str.trim(form.incidentIoAlertSourceId).length > 0 &&
		!isIncidentIoAlertSourceId(form.incidentIoAlertSourceId)
	return [
		fieldBlock(h, [
			fieldLabel(
				h,
				{ ids: sourceIds, className: "text-xs", state: stateOf(form.incidentIoAlertSourceId) },
				"Alert source config ID",
			),
			textInput(h, model, {
				name: "incident-io-source",
				field: "incidentIoAlertSourceId",
				placeholder: "e.g. 01GW2G3V0S59R238FAHPDS1R66",
				className: typographyClass({ size: "xs", mono: true }),
				hasDescription: true,
			}),
			...(isBadId
				? [
						fieldError(
							h,
							{
								ids: sourceIds,
								className: "text-2xs",
								state: stateOf(form.incidentIoAlertSourceId),
							},
							"Paste only the ID, the last part of https://api.incident.io/v2/alert_events/http/<ID>.",
						),
					]
				: []),
			fieldDescription(
				h,
				{ ids: sourceIds, className: "text-2xs", state: stateOf(form.incidentIoAlertSourceId) },
				"In incident.io, add an HTTP alert source and pick Default. The ID is the last part of its URL, …/alert_events/http/<ID>.",
			),
		]),
		fieldBlock(h, [
			fieldLabel(
				h,
				{ ids: tokenIds, className: "text-xs", state: stateOf(form.incidentIoToken) },
				"Token",
			),
			textInput(h, model, {
				name: "incident-io-token",
				field: "incidentIoToken",
				type: "password",
				placeholder: isEditing
					? "Leave blank to keep current token (a new source ID needs its token)"
					: "The alert source's secret token",
				className: typographyClass({ size: "xs", mono: true }),
				hasDescription: true,
			}),
			fieldDescription(
				h,
				{ ids: tokenIds, className: "text-2xs", state: stateOf(form.incidentIoToken) },
				"Shown with the source's URL. Maple sends it as a Bearer token and never shows it again.",
			),
		]),
	]
}

const telegramFields = (h: H, model: Model, isEditing: boolean): ReadonlyArray<Html> => {
	const { form } = model
	const tokenIds = ids("telegram-token", true)
	const chatIds = ids("telegram-chat")
	const isTokenReady = isValidTelegramToken(form.telegramBotToken)
	return [
		fieldBlock(h, [
			fieldLabel(
				h,
				{ ids: tokenIds, className: "text-xs", state: stateOf(form.telegramBotToken) },
				"Bot token",
			),
			textInput(h, model, {
				name: "telegram-token",
				field: "telegramBotToken",
				placeholder: isEditing ? "Leave blank to keep current token" : "123456789:ABC-DEF...",
				className: typographyClass({ size: "xs", mono: true }),
				type: "password",
				hasDescription: true,
			}),
			fieldDescription(
				h,
				{ ids: tokenIds, className: "text-2xs", state: stateOf(form.telegramBotToken) },
				[
					"In Telegram: message @BotFather, send",
					" ",
					inlineCode(h, {}, ["/newbot"]),
					", then copy the token it replies with.",
				],
			),
		]),
		h.div(
			[h.Class("space-y-1.5")],
			[
				field(h, { className: "items-stretch gap-2", state: IDLE }, [
					hstack(h, { gap: "2", justify: "between" }, [
						fieldLabel(h, { ids: chatIds, className: "text-xs", state: IDLE }, "Chat ID"),
						button(
							h,
							{
								variant: "ghost",
								size: "2xs",
								className: "px-2",
								isDisabled: !isTokenReady,
								isLoading: model.isDetectingChats,
								attributes: [
									h.OnClick(Message.ClickedDetectChats()),
									...(isTokenReady
										? []
										: [
												h.Title(
													"Enter the bot token first. Detection reads the bot's chats.",
												),
											]),
								],
							},
							["Detect chats"],
						),
					]),
					...(model.telegramError !== null
						? [
								fieldError(
									h,
									{ ids: chatIds, className: "text-2xs", state: IDLE },
									model.telegramError,
								),
							]
						: []),
					...(model.telegramChats !== null && model.telegramChats.length === 0
						? [
								typography(h, { size: "2xs", tone: "muted", as: "p" }, [
									"No recent chats. Add the bot to the group or channel (or send it a message), then detect again. Telegram only keeps the last 24 hours.",
								]),
							]
						: []),
					...(model.telegramChats !== null && model.telegramChats.length > 0
						? [
								h.div(
									[h.Class("space-y-1 rounded-md border border-border-subtle p-1")],
									Arr.map(model.telegramChats, (chat) =>
										listRow(
											h,
											{
												density: "compact",
												className: "gap-2 rounded-sm px-2",
												title: chat.title,
												trailing: typography(h, { size: "3xs", tone: "muted" }, [
													TELEGRAM_CHAT_TYPE_LABELS.get(chat.type) ?? chat.type,
												]),
												onClick: Message.ClickedTelegramChat({ chatId: chat.id }),
											},
											[h.Key(chat.id)],
										),
									),
								),
							]
						: []),
				]),
				textInput(h, model, {
					name: "telegram-chat",
					field: "telegramChatId",
					placeholder: "-1001234567890 or @mychannel",
					className: typographyClass({ size: "xs", mono: true }),
				}),
				typography(h, { size: "2xs", tone: "muted", as: "p" }, [
					"Add the bot to the chat, then hit ",
					h.strong([], ["Detect chats"]),
					", or enter the id by hand. Maple checks the bot can reach it when you save.",
				]),
			],
		),
	]
}

const fieldHelper = (h: H, type: AlertDestinationType): ReadonlyArray<Html> => {
	const provider = providerOf(type)
	return provider.docsUrl === undefined
		? []
		: [
				textLink(
					h,
					{
						href: provider.docsUrl,
						size: "2xs",
						tone: "muted",
						attributes: [h.Target("_blank"), h.Rel("noreferrer")],
					},
					[provider.docsLabel ?? "Docs", " ↗"],
				),
			]
}

/** `grants`: the opener's permissions, which decide whether a chat workspace may be linked from here. */
export const view = Submodel.defineView<
	Model,
	Message,
	Readonly<{
		id: string
		grants: ReadonlyArray<Policy.Permission>
		/** Email recipients need Clerk; a test draws them with it on. */
		isEmailAvailable?: boolean
	}>
>((model, inputs, h) => {
	const isEditing = model.editingId !== null
	const provider = destinationProvider(model.form.type, model.form.chatConnector)
	const nameIds = ids("name")
	return formDialog(h, {
		slotId: `${inputs.id}-dialog`,
		model: model.dialog,
		toParentMessage: (message) => Message.GotDialogMessage({ message }),
		className: "sm:max-w-xl",
		titleClassName: hstackClass({ gap: "2.5" }),
		title: [
			...(isEditing ? [logo(h, model, model.form.type, 28, model.form.chatConnector)] : []),
			isEditing ? `Edit ${provider.label} destination` : "Add destination",
		],
		description: "Where Maple sends a rule's notifications. Any rule can reuse it.",
		panelClassName: "space-y-5",
		fields: [
			...(isEditing
				? []
				: [
						h.div(
							[h.Class("space-y-2")],
							[
								eyebrow(h, { variant: "label", as: "div" }, ["Send to"]),
								model.isProviderLocked
									? panel(
											h,
											{
												className:
													"flex-row items-center justify-between gap-3 px-3 py-2",
											},
											[
												hstack(h, { gap: "2.5", shrink: true, as: "span" }, [
													logo(
														h,
														model,
														model.form.type,
														28,
														model.form.chatConnector,
													),
													typography(
														h,
														{ size: "sm", weight: "medium", truncate: true },
														[provider.label],
													),
												]),
												button(
													h,
													{
														variant: "ghost",
														size: "xs",
														attributes: [
															h.OnClick(Message.ClickedUnlockProvider()),
														],
													},
													["Change"],
												),
											],
										)
									: providerPicker(h, model, inputs.grants),
							],
						),
					]),
			h.div(
				[h.Class("space-y-2")],
				[
					hstack(h, { justify: "between" }, [
						eyebrow(h, { variant: "label", as: "div" }, ["Connection"]),
						...fieldHelper(h, model.form.type),
					]),
					panel(h, { padded: true, className: "space-y-3" }, [
						fieldBlock(h, [
							fieldLabel(
								h,
								{
									ids: nameIds,
									className: "text-xs",
									state: stateOf(model.form.name),
								},
								[
									"Name",
									...(isEditing
										? []
										: [typography(h, { tone: "muted", weight: "normal" }, ["optional"])]),
								],
							),
							textInput(h, model, {
								name: "name",
								field: "name",
								placeholder:
									suggestedDestinationName(toFormState(model.form)) || "Production paging",
							}),
						]),
						...connectionFields(
							h,
							model,
							isEditing,
							inputs.isEmailAvailable ?? isClerkAuthEnabled,
						),
					]),
				],
			),
			...(isEditing
				? [
						h.div(
							[h.Class("space-y-2")],
							[
								eyebrow(h, { variant: "label", as: "div" }, ["Delivery"]),
								settingRow(h, {
									ids: {
										control: "destination-enabled-input",
										label: "destination-enabled-label",
										description: "destination-enabled-description",
									},
									framed: true,
									className: "border-border-subtle bg-card px-4 py-3",
									label: "Enabled",
									description:
										"Disabled destinations stay attached to rules but won't receive notifications.",
									filled: model.form.enabled,
									control: switchControl(h, {
										id: "destination-enabled",
										inputId: "destination-enabled-input",
										isChecked: model.form.enabled,
										labelledBy: "destination-enabled-label",
										onToggle: Message.ToggledEnabled(),
									}),
								}),
							],
						),
					]
				: []),
		],
		onSubmit: Message.ClickedSave(),
		submitLabel: isEditing ? "Save changes" : `Add ${provider.label} destination`,
		isPending: model.isSaving,
		isSubmitDisabled: !isFormReady(model.form, isEditing),
	})
})

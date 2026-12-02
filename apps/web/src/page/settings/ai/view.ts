import type { AiTriageSettingsDocument, OpenRouterKeyDocument } from "@maple/domain/http"
import { formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import {
	PASSES_PER_DAY_LIMITS,
	parseDailyLimit,
	RUNS_PER_DAY_LIMITS,
} from "../../../native/pages/settings/ai/ai-triage-limits"
import { limitsUpdate } from "../../../native/pages/settings/ai/ai-triage-limits"
import { AsyncData, Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { button, linkButton } from "@maple/views/ui/button"
import { collapsible } from "@maple/views/ui/collapsible"
import { confirmDialog } from "@maple/views/ui/confirm-dialog"
import { badge } from "@maple/views/ui/display"
import { errorState } from "@maple/views/ui/error-state"
import * as Field from "@maple/views/ui/field"
import {
	field,
	fieldDescription,
	fieldError,
	type FieldIds,
	fieldLabel,
	input,
	type FieldState,
} from "@maple/views/ui/field"
import { icon } from "@maple/views/ui/icon"
import { input as plainInput } from "@maple/views/ui/input"
import { label } from "@maple/views/ui/label"
import { meter } from "@maple/views/ui/meter"
import { panel } from "@maple/views/ui/panel"
import * as RadioGroup from "@maple/views/ui/radio-group"
import { settingRow } from "@maple/views/ui/setting-row"
import { skeleton } from "@maple/views/ui/skeleton"
import { switchControl } from "@maple/views/ui/switch"
import { saveBar } from "../../kit/save-bar"
import { adminOnlyNote, settingsSection, settingsSections } from "../../kit/settings-section"
import * as Policy from "@maple/domain/policy"
import { denialReason, gatedControl, type Grants } from "../../kit/session-grants"
import { Message, type Model, type Provider } from "./model"
import { isLimitsDirty, limitsDraftOf } from "./update"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { hstack, vstack, vstackClass } from "@maple/views/ui/stack"
import { gridClass } from "@maple/views/ui/grid"
import { String as Str } from "effect"

type H = HtmlBuilder<Message>

const ADD_ON_PRICE = "$15/month"
const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}
const TRIAGE_DESCRIPTION =
	"When an error or anomaly incident opens, an agent investigates it with read-only tools and attaches a triage summary. Runs on the model provider above."

const fieldIds = (name: string): FieldIds => ({
	control: name,
	label: `${name}-label`,
	error: `${name}-error`,
	description: `${name}-description`,
})

const RADIO_ITEMS = [
	{ value: "managed", id: "ai-provider-managed", inputId: "ai-provider-managed-input" },
	{ value: "openrouter", id: "ai-provider-openrouter", inputId: "ai-provider-openrouter-input" },
] as const

const radioInputId = (value: Provider) => `ai-provider-${value}-input`

const toProviderMessage = (message: RadioGroup.Message): Message =>
	message._tag === "SelectedRadio" || message._tag === "PressedArrowKey"
		? Message.PickedProvider({ provider: message.value === "openrouter" ? "openrouter" : "managed" })
		: Message.CompletedFocusProvider()

const providerCard = (
	h: H,
	options: Readonly<{
		value: Provider
		selected: Provider
		title: string
		badge?: Html | undefined
		description: string
		children?: ReadonlyArray<Html> | undefined
	}>,
): Html => {
	const isSelected = options.value === options.selected
	const radioConfig: RadioGroup.RadioGroupViewConfig<Message> = {
		model: RadioGroup.init(options.selected),
		toParentMessage: toProviderMessage,
		items: RADIO_ITEMS,
	}
	return h.div(
		[
			h.Class(
				cn(
					"flex flex-col gap-3 rounded-md border bg-card p-4",
					isSelected && "border-primary-a4 bg-primary-a1",
				),
			),
		],
		[
			label(
				h,
				{
					// Stacked like a block: the kit label's centring and medium weight stay off.
					className: "flex cursor-pointer flex-col items-stretch gap-2 font-normal",
					attributes: [h.Id(RadioGroup.labelId(radioInputId(options.value)))],
				},
				[
					hstack(h, { gap: "2.5", as: "span" }, [
						...RadioGroup.radio(h, radioConfig, options.value),
						typography(h, { size: "sm", tone: "foreground", weight: "medium" }, [options.title]),
						...(options.badge === undefined ? [] : [options.badge]),
					]),
					h.span(
						[h.Class("pl-6.5 text-xs leading-relaxed text-muted-foreground")],
						[options.description],
					),
				],
			),
			...(isSelected && options.children !== undefined
				? [h.div([h.Class("pl-6.5")], options.children)]
				: []),
		],
	)
}

const keyForm = (h: H, model: Model, isReplacing: boolean): Html => {
	const state = Field.stateOf(model.keyDraft, false)
	const ids = fieldIds("openrouter-api-key")
	return h.form(
		[h.Class(vstackClass({ gap: "3" })), h.OnSubmit(Message.SubmittedKey())],
		[
			field(h, { state }, [
				fieldLabel(h, { ids, state }, isReplacing ? "New OpenRouter API key" : "OpenRouter API key"),
				input(h, {
					ids,
					state,
					attributes: [
						h.Type("password"),
						h.Attribute("autocomplete", "off"),
						h.Placeholder("sk-or-v1-..."),
						...(model.keyWrite === "Saving" ? [h.Disabled(true)] : []),
						...Field.controlAttributes(h, model.keyDraft, (message) =>
							Message.GotKeyDraftMessage({ message }),
						),
					],
				}),
				fieldDescription(
					h,
					{ ids, state },
					"Create one at openrouter.ai/settings/keys. Maple checks it with OpenRouter, then stores it encrypted.",
				),
			]),
			hstack(h, { gap: "1.5" }, [
				button(
					h,
					{
						type: "submit",
						size: "sm",
						isLoading: model.keyWrite === "Saving",
						isDisabled: Str.trim(model.keyDraft.value) === "",
					},
					["Save key"],
				),
				...(isReplacing
					? [
							button(
								h,
								{
									variant: "ghost",
									size: "sm",
									isDisabled: model.keyWrite === "Saving",
									attributes: [h.OnClick(Message.ClickedCancelReplace())],
								},
								["Cancel"],
							),
						]
					: []),
			]),
		],
	)
}

/** A lapsed key's notice, the add-on's price and "Add to plan" (a plan change: `billing:manage`) behind a confirm. */
const addOnUpsell = (h: H, model: Model, inputs: Inputs, current: OpenRouterKeyDocument): Html =>
	vstack(h, { gap: "3" }, [
		...(current.configured
			? [
					hstack(
						h,
						{
							gap: "2",
							align: "center",
							justify: "between",
							className: "rounded-md border bg-background py-1.5 pr-1.5 pl-2.5",
						},
						[
							typography(
								h,
								{ size: "xs", tone: "muted", as: "p", className: "leading-relaxed" },
								[
									"Your saved key (sk-or-...",
									current.keyHint ?? "",
									") is not in use because the add-on has lapsed.",
								],
							),
							button(
								h,
								{
									variant: "destructive-ghost",
									size: "sm",
									className: "shrink-0",
									isDisabled: model.keyWrite !== "Idle",
									attributes: [h.OnClick(Message.ClickedRemoveKey())],
								},
								["Remove"],
							),
						],
					),
				]
			: []),
		typography(h, { size: "xs", tone: "muted", as: "p", className: "leading-relaxed" }, [
			"Needs the OpenRouter add-on, ",
			ADD_ON_PRICE,
			", billed with your plan. Cancel any time from billing.",
		]),
		gatedControl(h, inputs, "billing:manage", (isLocked) =>
			button(
				h,
				{
					size: "sm",
					className: "w-fit",
					isDisabled: model.isAttachingAddOn || isLocked,
					attributes: [h.OnClick(Message.ClickedAddOn())],
				},
				["Add to plan"],
			),
		),
		confirmDialog(h, {
			slotId: "openrouter-add-on-dialog",
			model: model.addOnDialog,
			toParentMessage: (message) => Message.GotAddOnDialogMessage({ message }),
			tone: "default",
			title: `Add the OpenRouter add-on for ${ADD_ON_PRICE}?`,
			description:
				"If your organization has a payment method on file, the add-on is attached right away and billed with your plan. Otherwise you continue to checkout.",
			confirmLabel: "Add to plan",
			onConfirm: Message.ClickedConfirmAddOn(),
			isPending: model.isAttachingAddOn,
		}),
	])

const keyPanel = (
	h: H,
	model: Model,
	inputs: Inputs,
	current: OpenRouterKeyDocument,
): ReadonlyArray<Html> => {
	if (!current.entitled) return [addOnUpsell(h, model, inputs, current)]
	if (current.configured && !model.isReplacing)
		return [
			hstack(
				h,
				{
					gap: "2",
					align: "center",
					justify: "between",
					className: "rounded-md border bg-background py-1.5 pr-1.5 pl-2.5",
				},
				[
					h.code(
						[h.Class(typographyClass({ size: "sm", mono: true, truncate: true }))],
						["sk-or-...", current.keyHint ?? ""],
					),
					hstack(h, { gap: "1", className: "shrink-0" }, [
						button(
							h,
							{
								variant: "outline",
								size: "sm",
								isDisabled: model.keyWrite === "Removing",
								attributes: [h.OnClick(Message.ClickedReplace())],
							},
							["Replace"],
						),
						button(
							h,
							{
								variant: "destructive-ghost",
								size: "sm",
								isDisabled: model.keyWrite !== "Idle",
								attributes: [h.OnClick(Message.ClickedRemoveKey())],
							},
							["Remove"],
						),
					]),
				],
			),
		]
	return [keyForm(h, model, current.configured)]
}

const providerChoice = (
	h: H,
	model: Model,
	inputs: Inputs,
	current: OpenRouterKeyDocument,
): ReadonlyArray<Html> => {
	const isInUse = current.entitled && current.configured
	const selected: Provider = model.picked ?? (isInUse ? "openrouter" : "managed")
	return [
		RadioGroup.radioGroup(h, { label: "Model provider", className: gridClass({ sm: 2, gap: "3" }) }, [
			providerCard(h, {
				value: "managed",
				selected,
				title: "Maple managed",
				description: "No setup. AI usage is billed on your plan.",
			}),
			providerCard(h, {
				value: "openrouter",
				selected,
				title: "Your OpenRouter key",
				badge: isInUse ? badge(h, { variant: "ok" }, ["In use"]) : undefined,
				description: "OpenRouter bills the tokens. Maple stops charging for AI usage.",
				children: keyPanel(h, model, inputs, current),
			}),
		]),
		confirmDialog(h, {
			slotId: "openrouter-remove-dialog",
			model: model.removeDialog,
			toParentMessage: (message) => Message.GotRemoveDialogMessage({ message }),
			title: "Remove your OpenRouter key?",
			description: "Maple managed models take over, and AI usage is billed on your plan again.",
			confirmLabel: "Remove key",
			onConfirm: Message.ClickedConfirmRemove(),
			isPending: model.keyWrite === "Removing",
		}),
	]
}

/** The key is `llm_keys:manage`'s: a viewer here for auto-triage alone sees why, not the key's controls. */
const providerSection = (h: H, model: Model, inputs: Inputs): Html =>
	settingsSection(
		h,
		{
			id: "ai-provider-heading",
			title: "Model provider",
			description: ["Runs investigations and pull request reviews. Models stay the same either way."],
			framed: false,
		},
		Policy.can(inputs.grants, "llm_keys:manage")
			? AsyncData.matchData(model.key, {
					onEmpty: () => [skeleton(h, "h-28 w-full")],
					onFailure: (failure) => [
						errorState(h, {
							failure,
							title: "Couldn't load the model provider",
							variant: "row",
							onRetry: Message.ClickedRetryKey(),
						}),
					],
					onData: (current) => providerChoice(h, model, inputs, current),
				})
			: [adminOnlyNote(h, [denialReason("llm_keys:manage")])],
	)

const limitRow = (
	h: H,
	options: Readonly<{
		id: string
		label: string
		help: string
		value: string
		error: string | null
		limit: number
		spent: number
		isDisabled: boolean
		onInput: (value: string) => Message
	}>,
): Html => {
	const state: FieldState = { ...IDLE, isInvalid: options.error !== null, isFilled: options.value !== "" }
	const ids = fieldIds(options.id)
	return field(h, { className: "flex-row items-start justify-between gap-6 p-4", state }, [
		vstack(h, { gap: "0.5", shrink: true }, [
			fieldLabel(h, { ids, state }, options.label),
			fieldDescription(h, { ids, state, className: "max-w-sm leading-relaxed" }, options.help),
		]),
		vstack(h, { gap: "2", className: "w-48 shrink-0" }, [
			input(h, {
				ids,
				state,
				attributes: [
					h.Attribute("inputmode", "numeric"),
					// A valid input carries `aria-invalid="false"` too, which the input chrome keys on.
					...(options.error === null ? [h.AriaInvalid(false)] : []),
					h.Value(options.value),
					...(options.isDisabled ? [h.Disabled(true)] : []),
					h.OnInput(options.onInput),
				],
			}),
			...(options.error === null
				? [
						meter(h, {
							value: options.spent,
							max: options.limit,
							label: `${options.label} used today`,
						}),
						typography(h, { size: "2xs", tone: "muted", mono: true }, [
							formatNumber(options.spent),
							" used today",
						]),
					]
				: [fieldError(h, { ids, state }, options.error)]),
		]),
	])
}

const switchRow = (
	h: H,
	options: Readonly<{
		id: string
		label: string
		description: string
		isChecked: boolean
		isDisabled?: boolean
		onToggle?: Message
		className: string
	}>,
): Html =>
	settingRow(h, {
		ids: {
			control: `${options.id}-input`,
			label: `${options.id}-label`,
			description: `${options.id}-description`,
		},
		label: options.label,
		description: options.description,
		className: options.className,
		filled: options.isChecked,
		disabled: options.isDisabled,
		control: switchControl(h, {
			id: options.id,
			inputId: `${options.id}-input`,
			isChecked: options.isChecked,
			isDisabled: options.isDisabled,
			labelledBy: `${options.id}-label`,
			describedBy: `${options.id}-description`,
			isFilled: options.isChecked,
			onToggle: options.onToggle,
		}),
	})

/** `canConfigure`: the viewer holds `ai_triage:configure`, which saving these settings needs. */
const triageForm = (
	h: H,
	model: Model,
	current: AiTriageSettingsDocument,
	canConfigure: boolean,
): ReadonlyArray<Html> => {
	const draft = limitsDraftOf(model)
	const runs = parseDailyLimit(draft.maxRunsPerDay, RUNS_PER_DAY_LIMITS)
	const passes = parseDailyLimit(draft.maxPassesPerDay, PASSES_PER_DAY_LIMITS)
	// An invalid ceiling keeps the section open.
	const isAdvancedOpen = model.isAdvancedOpen || !passes.ok
	return [
		...(canConfigure ? [] : [adminOnlyNote(h, [denialReason("ai_triage:configure")])]),
		panel(h, { className: "divide-y" }, [
			switchRow(h, {
				id: "ai-triage-enabled",
				label: "Investigate new incidents",
				description: "Applies right away.",
				isChecked: current.enabled,
				isDisabled: model.isToggling || !canConfigure,
				onToggle: Message.ToggledTriage(),
				className: "p-4",
			}),
			limitRow(h, {
				id: "ai-triage-max-runs",
				label: "Investigations per day",
				help: "Per UTC day. Investigations you start or retry yourself are never blocked.",
				value: draft.maxRunsPerDay,
				error: runs.ok ? null : runs.message,
				limit: current.maxRunsPerDay,
				spent: current.usage.runs,
				isDisabled: model.isSavingLimits || !canConfigure,
				onInput: (value) => Message.ChangedLimit({ field: "maxRunsPerDay", value }),
			}),
			collapsible(
				h,
				{
					isOpen: isAdvancedOpen,
					onToggle: Message.ToggledAdvanced(),
					panelId: "ai-triage-advanced",
					triggerClassName: "group flex w-full items-center gap-2 px-4 py-3 text-left",
					trigger: [
						icon(h, "ChevronRightIcon", {
							size: 14,
							className:
								"shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-90",
						}),
						typography(h, { size: "xs", tone: "foreground", weight: "medium" }, [
							"Advanced limits",
						]),
						typography(h, { size: "2xs", tone: "muted", truncate: true }, [
							"Model passes per day, reserve for high and critical incidents",
						]),
					],
				},
				[
					h.div(
						[],
						[
							limitRow(h, {
								id: "ai-triage-max-passes",
								label: "Model passes per day",
								help: "The spend ceiling. An investigation is one model pass. Three tenths of it is reserved for high and critical incidents.",
								value: draft.maxPassesPerDay,
								error: passes.ok ? null : passes.message,
								limit: current.maxPassesPerDay,
								spent: current.usage.passes,
								isDisabled: model.isSavingLimits || !canConfigure,
								onInput: (value) => Message.ChangedLimit({ field: "maxPassesPerDay", value }),
							}),
						],
					),
				],
			),
		]),
		...saveBar(h, {
			isDirty: isLimitsDirty(model),
			isPending: model.isSavingLimits,
			onDiscard: Message.ClickedDiscardLimits(),
			onSave: Message.ClickedSaveLimits(),
			isSaveDisabled: !limitsUpdate(draft, current).ok,
		}),
	]
}

const triageTeaser = (h: H): Html =>
	settingsSection(
		h,
		{
			id: "ai-triage-heading",
			title: "Auto-triage",
			description: [TRIAGE_DESCRIPTION],
			badge: badge(h, { variant: "muted" }, ["Coming soon"]),
			framed: false,
		},
		[
			panel(h, { className: "divide-y" }, [
				switchRow(h, {
					id: "ai-triage-teaser-enabled",
					label: "Investigate new incidents",
					description: "Not yet available for your organization.",
					isChecked: false,
					isDisabled: true,
					className: "p-4",
				}),
				settingRow(h, {
					ids: {
						control: "ai-triage-teaser-runs",
						label: "ai-triage-teaser-runs-label",
						description: "ai-triage-teaser-runs-description",
					},
					label: "Investigations per day",
					description: "Per UTC day. Investigations you start or retry yourself are never blocked.",
					className: "p-4",
					disabled: true,
					control: [
						plainInput(h, {
							id: "ai-triage-teaser-runs",
							className: "w-48",
							isDisabled: true,
							attributes: [
								// The server's default (`DEFAULT_MAX_RUNS_PER_DAY`), shown greyed so the box is not blank.
								h.Value("250"),
								h.Readonly(true),
								h.AriaLabel("Investigations per day"),
							],
						}),
					],
				}),
			]),
		],
	)

const triageSection = (h: H, model: Model, canConfigure: boolean): Html =>
	model.isTriageAvailable
		? settingsSection(
				h,
				{
					id: "ai-triage-heading",
					title: "Auto-triage",
					description: [TRIAGE_DESCRIPTION],
					framed: false,
				},
				AsyncData.matchData(model.triage, {
					onEmpty: () => [skeleton(h, "h-40 w-full")],
					onFailure: (failure) => [
						errorState(h, {
							failure,
							title: "Couldn't load auto-triage settings",
							variant: "row",
							onRetry: Message.ClickedRetryTriage(),
						}),
					],
					onData: (current) => triageForm(h, model, current, canConfigure),
				}),
			)
		: triageTeaser(h)

const escalationCard = (h: H): Html =>
	hstack(
		h,
		{ gap: "4", align: "start", justify: "between", className: "rounded-md border border-dashed p-4" },
		[
			hstack(h, { gap: "3", align: "stretch", shrink: true }, [
				icon(h, "BellIcon", {
					size: 16,
					className: typographyClass({ tone: "muted", className: "mt-0.5 shrink-0" }),
				}),
				vstack(h, { gap: "0.5", shrink: true }, [
					typography(h, { size: "sm", tone: "foreground", weight: "medium" }, [
						"Escalation routing",
					]),
					h.span(
						[h.Class("font-prose text-xs leading-relaxed text-muted-foreground")],
						["Route triaged issues by severity and confidence to your alert destinations."],
					),
				]),
			]),
			linkButton(
				h,
				{ variant: "outline", size: "sm", className: "shrink-0", href: "/settings/automation" },
				["Open automation"],
			),
		],
	)

/** The viewer's permissions: the tab opens with `llm_keys:manage` or `ai_triage:configure`. */
type Inputs = Grants

export const view = Submodel.defineView<Model, Message, Inputs>((model, inputs, h) =>
	settingsSections(h, [
		providerSection(h, model, inputs),
		triageSection(h, model, Policy.can(inputs.grants, "ai_triage:configure")),
		escalationCard(h),
	]),
)

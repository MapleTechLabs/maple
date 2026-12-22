/** The create-key dialog's markup: the form step, then the created key with its one-time secret. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import * as Policy from "@maple/domain/policy"
import { Button } from "@maple/views/kit/Button"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogFooter,
	DialogFooterHint,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import {
	Field,
	FieldDescription,
	type FieldIds,
	FieldInput,
	FieldLabel,
	type FieldState,
} from "@maple/views/kit/Field"
import * as FieldModel from "@maple/views/kit/Field"
import { FormDialogForm } from "@maple/views/kit/FormDialog"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, String as Str } from "effect"
import {
	accessModeOf,
	blockedReason,
	canCreate,
	canGrantFullAccess,
	canGrantLevel,
	CreateKeyMessage,
	type CreateKeyModel,
	type CreateKeyProps,
	EXPIRATION_OPTIONS,
	SCOPE_FAMILIES,
	type ScopeLevel,
	selectedFamilyCount,
} from "./create-key"

type H = Html.H<CreateKeyMessage>

const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}

const ids = (name: string, hasDescription = false): FieldIds => {
	const base = {
		control: `api-key-${name}`,
		label: `api-key-${name}-label`,
		error: `api-key-${name}-error`,
	}
	return hasDescription ? { ...base, description: `api-key-${name}-description` } : base
}

const LEVEL_OPTIONS: ReadonlyArray<{ readonly value: ScopeLevel; readonly label: string }> = [
	{ value: "none", label: "None" },
	{ value: "read", label: "Read" },
	{ value: "write", label: "Write" },
]

const textField = (
	h: H,
	options: Readonly<{
		name: string
		label: ReadonlyArray<View.Content<CreateKeyMessage> | string>
		placeholder: string
		model: FieldModel.Model
		onInput: (value: string) => CreateKeyMessage
		onFocus: CreateKeyMessage
		onBlur: CreateKeyMessage
	}>,
) => {
	const state = FieldModel.stateOf(options.model, false)
	const fieldIds = ids(options.name)
	return Field(h, { state }).children(
		FieldLabel(h, { ids: fieldIds, state }).children(options.label),
		FieldInput(h, { ids: fieldIds, state })
			.attr("placeholder", options.placeholder)
			.value(options.model.value)
			.on("input", ({ value }) => options.onInput(value))
			.on("focus", options.onFocus)
			.on("blur", options.onBlur),
	)
}

const EXPIRATION_ENTRIES = Arr.map(EXPIRATION_OPTIONS, (item): SelectEntry => ({ _tag: "Item", item }))

const expirationField = (h: H, model: CreateKeyModel, props: CreateKeyProps) => {
	const state: FieldState = { ...IDLE, isFilled: true }
	const fieldIds = ids("expiration")
	return Select(h, {
		key: "expiration",
		props: { id: `${props.id}-expiration`, value: model.expiration, entries: EXPIRATION_ENTRIES },
		onEmit: { ChangedValue: ({ value }) => CreateKeyMessage.ChangedExpiration({ value }) },
		view: (select) =>
			Field(h, { state }).children(
				FieldLabel(h, { ids: fieldIds, state }).children("Expiration"),
				SelectView(h, select, {
					entries: EXPIRATION_ENTRIES,
					className: "w-full",
					// The accessible name matches the field label.
					ariaLabel: "Expiration",
					renderValue: (value) => [
						Option.match(
							Arr.findFirst(EXPIRATION_OPTIONS, (option) => option.value === value),
							{ onNone: () => value, onSome: (option) => option.label },
						),
					],
				}),
			),
	})
}

const scopeRows = (h: H, model: CreateKeyModel, props: CreateKeyProps) => {
	const needle = Str.toLowerCase(Str.trim(model.scopeFilter))
	const visible = Arr.filter(
		SCOPE_FAMILIES,
		(family) => needle.length === 0 || Str.includes(needle)(Str.toLowerCase(family.label)),
	)
	return [
		visible.length === 0 &&
			EmptyMessage(h, { className: "py-2 text-left" }).children(
				`No resource family matches "${Str.trim(model.scopeFilter)}"`,
			),
		...Arr.map(visible, (family) =>
			HStack(h, { gap: "3", justify: "between" })
				.key(family.id)
				.children(
					Typography(h, { size: "sm", tone: "foreground" }).children(family.label),
					SegmentedSelect(h, {
						ariaLabel: `${family.label} access`,
						value: model.scopeLevels[family.id] ?? "none",
						onChange: (level) => CreateKeyMessage.ClickedScopeLevel({ family: family.id, level }),
						size: "sm",
						options: Arr.map(LEVEL_OPTIONS, (option) => ({
							...option,
							isDisabled: !canGrantLevel(props, family, option.value),
						})),
					}),
				),
		),
	]
}

const accessField = (h: H, model: CreateKeyModel, props: CreateKeyProps) => {
	const fieldIds = ids("access", true)
	const isRestricted = accessModeOf(model, props) === "restricted"
	const count = selectedFamilyCount(model)
	return Field(h, { state: IDLE }).children(
		FieldLabel(h, { ids: fieldIds, state: IDLE }).children("Access"),
		SegmentedSelect(h, {
			ariaLabel: "Access",
			value: accessModeOf(model, props),
			onChange: (mode) => CreateKeyMessage.ClickedAccessMode({ mode }),
			size: "sm",
			options: [
				{ value: "full", label: "Full access", isDisabled: !canGrantFullAccess(props) },
				{ value: "restricted", label: "Restricted" },
			],
		}),
		!canGrantFullAccess(props) &&
			FieldDescription(h, { ids: fieldIds, state: IDLE }).children(
				`Your key can reach what your role can. Full access and admin-only families need ${Policy.permissions["api_keys:manage"].label}.`,
			),
		isRestricted
			? h.div.class("space-y-2 pt-1").children(
					HStack(h, { gap: "2", wrap: true }).children(
						Button(h, { variant: "outline", size: "sm" }, ["All read"]).on(
							"click",
							CreateKeyMessage.ClickedAllScopes({ level: "read" }),
						),
						Button(h, { variant: "outline", size: "sm" }, ["All write"]).on(
							"click",
							CreateKeyMessage.ClickedAllScopes({ level: "write" }),
						),
						Button(h, { variant: "ghost", size: "sm", isDisabled: count === 0 }, ["Clear"]).on(
							"click",
							CreateKeyMessage.ClickedClearScopes(),
						),
						Typography(h, { size: "xs", tone: "muted" }).children(
							String(count),
							" of ",
							String(SCOPE_FAMILIES.length),
							" selected",
						),
					),
					SearchInput(h, {
						id: "api-key-scope-filter",
						value: model.scopeFilter,
						onInput: (value) => CreateKeyMessage.ChangedScopeFilter({ value }),
						onClear: CreateKeyMessage.ClickedClearScopeFilter(),
						placeholder: "Filter resource families…",
					}).on(
						"keydown",
						({ key }) =>
							key === "Enter" ? CreateKeyMessage.PressedScopeFilterEnter() : undefined,
						{ preventDefault: true },
					),
					...(model.scopeLevels.probe_reports === "write"
						? Arr.map(["probeService", "probeEnvironment"] as const, (field) =>
								textField(h, {
									name: field,
									label: [field === "probeService" ? "Probe service" : "Probe environment"],
									placeholder: field === "probeService" ? "checkout" : "staging",
									model: model[field],
									onInput: (value) => CreateKeyMessage.ChangedProbeScope({ field, value }),
									onFocus: CreateKeyMessage.FocusedProbeScope({ field }),
									onBlur: CreateKeyMessage.BlurredProbeScope({ field }),
								}),
							)
						: []),
					...scopeRows(h, model, props),
					FieldDescription(h, { ids: fieldIds, state: IDLE }).children(
						"Write includes read. Scopes are fixed at creation; create a new key to change access.",
					),
				)
			: FieldDescription(h, { ids: fieldIds, state: IDLE }).children(
					"Full access to the organization's API.",
				),
	)
}

const formContent = (h: H, model: CreateKeyModel, props: CreateKeyProps) => {
	const isMcp = props.kind === "mcp"
	const reason = blockedReason(model, props)
	return [
		DialogHeader(h, "dialog").children(
			DialogTitle(h, "dialog", props.id).children(isMcp ? "Create MCP key" : "Create API key"),
			DialogDescription(h, "dialog", props.id).children(
				isMcp
					? "MCP keys authenticate clients with the Maple MCP server."
					: "API keys authenticate clients with the Maple API.",
			),
		),
		DialogPanel(h, "dialog", props.id, { className: "space-y-4" }).children(
			textField(h, {
				name: "name",
				label: ["Name"],
				placeholder: "e.g. CI/CD Pipeline",
				model: model.name,
				onInput: (value) => CreateKeyMessage.ChangedName({ value }),
				onFocus: CreateKeyMessage.FocusedName(),
				onBlur: CreateKeyMessage.BlurredName(),
			}),
			textField(h, {
				name: "description",
				label: [
					"Description",
					" ",
					Typography(h, { tone: "muted", weight: "normal" }).children("(optional)"),
				],
				placeholder: "What is this key used for?",
				model: model.description,
				onInput: (value) => CreateKeyMessage.ChangedDescription({ value }),
				onFocus: CreateKeyMessage.FocusedDescription(),
				onBlur: CreateKeyMessage.BlurredDescription(),
			}),
			expirationField(h, model, props),
			!isMcp && accessField(h, model, props),
		),
		DialogFooter(h, "dialog").children(
			reason !== null && DialogFooterHint(h, reason),
			Button(h, { variant: "outline" }, ["Cancel"]).on("click", CreateKeyMessage.RequestedClose()),
			Button(h, { type: "submit", isLoading: model.isCreating, isDisabled: !canCreate(model, props) }, [
				"Create key",
			]),
		),
	]
}

const createdContent = (h: H, model: CreateKeyModel, props: CreateKeyProps) => {
	const created = model.created
	if (created === null) return []
	return [
		DialogHeader(h, "dialog").children(
			DialogTitle(h, "dialog", props.id).children(
				props.kind === "mcp" ? "MCP key created" : "API key created",
			),
			DialogDescription(h, "dialog", props.id).children(
				"Copy your API key now. You won't be able to see it again.",
			),
		),
		DialogPanel(h, "dialog", props.id, { className: "space-y-3" }).children(
			HStack(h, { gap: "1.5", wrap: true }).children(
				Typography(h, { size: "sm", tone: "foreground", weight: "medium" }).children(created.name),
				InlineCode(h, { variant: "plain", size: "2xs", isTight: true }).children(
					created.key_prefix,
					"…",
				),
				Arr.map(created.scopes ?? [], (scope) =>
					Badge(h, { variant: "outline", size: "sm", mono: true }).children(scope),
				),
			),
			SecretReveal(h, {
				id: "api-key-created-secret",
				secret: created.secret,
				isVisible: model.isSecretVisible,
				onToggle: CreateKeyMessage.ToggledSecretVisible(),
			}),
		),
		DialogFooter(h, "dialog").children(
			Button(h, { variant: "outline" }, ["Done"]).on("click", CreateKeyMessage.RequestedClose()),
		),
	]
}

/** A one-time secret: masked until revealed, with copy, and the store-it-now note. */
export const SecretReveal = <M>(
	h: Html.H<M>,
	options: Readonly<{ id: string; secret: string; isVisible: boolean; onToggle: M }>,
) =>
	h.div.class("space-y-3").children(
		CopyableField(h, {
			id: options.id,
			value: options.secret,
			copyLabel: "API key",
			masked: { isVisible: options.isVisible, onToggle: options.onToggle },
		}),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			"Store this key in a secure location. It will not be shown again.",
		),
	)

/** One dialog across both steps (a remount replays the open animation); only the create step is a form. */
export const createKeyView = (h: H, model: CreateKeyModel, props: CreateKeyProps) =>
	Dialog(h, {
		key: props.id,
		props: { id: props.id, kind: "dialog", open: props.open, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? CreateKeyMessage.RequestedClose() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { hasDescription: true })?.children(
				model.created === null
					? FormDialogForm(h, CreateKeyMessage.ClickedCreate()).children(
							formContent(h, model, props),
						)
					: createdContent(h, model, props),
			) ?? h.text(""),
	})

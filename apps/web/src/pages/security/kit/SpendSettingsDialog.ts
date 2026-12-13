// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Spend & models dialog (Effect UI), as `page/security/kit/spend-settings`: the org's monthly
 * spend limit and the models audits run on. Mounted afresh on each open, so it starts from `settings`.
 */
import {
	SECURITY_AUDIT_MAX_MONTHLY_SPEND_USD,
	SecurityAuditSettings,
	SecurityAuditUpdateSettingsRequest,
} from "@maple/domain/http"
import { SecurityAuditDiscoveryModel, SecurityAuditValidationModel } from "@maple/domain/security-audit"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import * as Field from "@maple/views/kit/Field"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@maple/views/kit/InputGroup"
import { Meter } from "@maple/views/kit/Meter"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { DateTime, Number as Num, Effect, Schema, String as Str } from "effect"
import { updateSettings } from "./api"
import { MapleSecurityAuditClient } from "../../../platform/api-clients"
import { formatUsd } from "./format"
import { SecuritySettingsTag } from "../../../queries/security-code"
import { ModelPicker } from "./ModelPicker"

export const DIALOG_ID = "security-spend-settings"

export const SpendSettingsProps = Schema.Struct({ settings: SecurityAuditSettings, open: Schema.Boolean })

export const SpendSettingsModel = Schema.Struct({
	limit: Field.Model,
	discovery: Schema.String,
	validation: Schema.String,
	isSubmitted: Schema.Boolean,
	isPending: Schema.Boolean,
	failure: Schema.NullOr(LoadFailure),
})
export type SpendSettingsModel = typeof SpendSettingsModel.Type

export const SpendSettingsMessage = UiSchema.TaggedEnum({
	ClosedDialog: {},
	ChangedLimit: { value: Schema.String },
	FocusedLimit: {},
	BlurredLimit: {},
	PickedDiscovery: { value: Schema.String },
	PickedValidation: { value: Schema.String },
	Submitted: {},
	SucceededSave: { settings: SecurityAuditSettings },
	FailedSave: { failure: LoadFailure },
})
export type SpendSettingsMessage = typeof SpendSettingsMessage.Type
const Msg = SpendSettingsMessage

export const SpendSettingsEvents = UiSchema.TaggedEnum({
	Closed: {},
	Saved: { settings: SecurityAuditSettings },
})

/** Saves the settings; the page's settings read goes again. */
export class SaveSecuritySettings extends Command.Service<SaveSecuritySettings>()(
	"securityCode/SaveSettings",
	{
		args: { payload: SecurityAuditUpdateSettingsRequest },
		success: SecurityAuditSettings,
		error: LoadFailure,
		invalidates: () => [SecuritySettingsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleSecurityAuditClient,
			(client) =>
				({ payload }) =>
					Effect.flatMap(updateSettings(payload), (result) => Effect.fromResult(result)).pipe(
						Effect.provideService(MapleSecurityAuditClient, client),
					),
		),
	)
}

/** Whole dollars, with or without a thousands separator: `1,000` is 1000, `12,50` is refused. */
const parseLimit = (value: string): number | null => {
	const trimmed = Str.trim(value)
	const parsed = Number(/^\d{1,3}(,\d{3})+$/u.test(trimmed) ? Str.replaceAll(",", "")(trimmed) : trimmed)
	return trimmed !== "" &&
		Number.isInteger(parsed) &&
		parsed >= 1 &&
		parsed <= SECURITY_AUDIT_MAX_MONTHLY_SPEND_USD
		? parsed
		: null
}

type Errors = Readonly<{ limit: string | undefined; validation: string | undefined }>
const NO_ERRORS: Errors = { limit: undefined, validation: undefined }

const errorsOf = (model: SpendSettingsModel): Errors => ({
	limit:
		parseLimit(model.limit.value) === null
			? `Enter whole dollars from 1 to ${SECURITY_AUDIT_MAX_MONTHLY_SPEND_USD.toLocaleString("en-US")}.`
			: undefined,
	validation:
		model.validation === model.discovery
			? "Pick a different model than the one hunting, so it does not share the hunter's blind spots."
			: undefined,
})

/** The limit the form would save, for the usage bar while it is typed; the saved one otherwise. */
const draftLimitOf = (model: SpendSettingsModel, current: SecurityAuditSettings): number =>
	parseLimit(model.limit.value) ?? current.monthlySpendLimitUsd

const isDiscoveryModel = Schema.is(SecurityAuditDiscoveryModel)
const isValidationModel = Schema.is(SecurityAuditValidationModel)

const requestOf = (model: SpendSettingsModel): SecurityAuditUpdateSettingsRequest | null => {
	const monthlySpendLimitUsd = parseLimit(model.limit.value)
	const { discovery, validation } = model
	return monthlySpendLimitUsd === null ||
		discovery === validation ||
		!isDiscoveryModel(discovery) ||
		!isValidationModel(validation)
		? null
		: { monthlySpendLimitUsd, discoveryModel: discovery, validationModel: validation }
}

const SpendSettingsDef = Html.component({
	name: "SecuritySpendSettingsDialog",
	props: SpendSettingsProps,
	model: SpendSettingsModel,
	message: SpendSettingsMessage,
	events: SpendSettingsEvents,
})

type H = Html.H<SpendSettingsMessage>

const ids: Field.FieldIds = {
	control: `${DIALOG_ID}-limit`,
	label: `${DIALOG_ID}-limit-label`,
	description: `${DIALOG_ID}-limit-description`,
	error: `${DIALOG_ID}-limit-error`,
}

/** A UTC month boundary as `Nov 1`, with the timezone card on hover. */
const MonthDay = (h: H, epochMs: number) =>
	Timestamp(h, {
		value: epochMs,
		timeZone: "UTC",
		label: DateTime.toDateUtc(DateTime.makeUnsafe(epochMs)).toLocaleDateString("en-US", {
			month: "short",
			day: "numeric",
			timeZone: "UTC",
		}),
	})

/** This month's spend against the limit as typed, so raising it shows the room it makes. */
const Usage = (h: H, model: SpendSettingsModel, current: SecurityAuditSettings) => {
	const limit = draftLimitOf(model, current)
	return [
		VStack(h, { gap: "1.5", className: "w-full pt-1" }).children(
			Meter(h, {
				value: Num.ReducerMin.combine(current.spentUsd, limit),
				max: limit,
				tone: current.spentUsd >= limit ? "warn" : undefined,
				label: `${formatUsd(current.spentUsd)} of ${formatUsd(limit)} spent this month`,
			}),
			HStack(h, {
				gap: "3",
				align: "center",
				justify: "between",
				className: "w-full text-xs",
			}).children(
				h.span.children(`${formatUsd(current.spentUsd)} spent since `, MonthDay(h, current.since)),
				Typography(h, { tone: "muted" }).children("resets ", MonthDay(h, current.resetsAt)),
			),
		),
	]
}

const LimitField = (h: H, model: SpendSettingsModel, current: SecurityAuditSettings, error?: string) => {
	const state = { ...Field.stateOf(model.limit, error !== undefined), isFilled: model.limit.value !== "" }
	return Field.Field(h, { state }).children(
		Field.FieldLabel(h, { ids, state }).children("Monthly spend limit"),
		InputGroup(h, { className: "max-w-64" }).children(
			InputGroupAddon(h, {}).children("$"),
			InputGroupInput(h, { id: ids.control })
				.attrs({
					"aria-labelledby": ids.label,
					"aria-describedby": error === undefined ? (ids.description ?? "") : ids.error,
					"aria-invalid": error === undefined ? undefined : "true",
					inputmode: "numeric",
					autocomplete: "off",
				})
				.value(model.limit.value)
				.on("input", ({ value }) => Msg.ChangedLimit({ value }))
				.on("focus", Msg.FocusedLimit())
				.on("blur", Msg.BlurredLimit()),
			InputGroupAddon(h, { align: "inline-end" }).children(
				h.span.class("whitespace-nowrap").children("per month"),
			),
		),
		...Usage(h, model, current),
		Field.FieldDescription(h, { ids, state }).children(
			"Paid in AI credits: each agent's model cost plus a small sandbox fee. When the org reaches the limit, running audits stop and list what they did not cover. Raise it to run again.",
		),
		...(error === undefined
			? []
			: [Field.FieldError(h, { ids, state }).attr("role", "alert").children(error)]),
	)
}

const ModelsField = (h: H, model: SpendSettingsModel, error?: string) =>
	VStack(h, { gap: "3", className: "border-t pt-5" }).children(
		VStack(h, { gap: "1" }).children(
			Typography(h, { size: "sm", weight: "medium" }).children("Default models"),
			Typography(h, { size: "xs", tone: "muted" }).children(
				"Verification runs on a different model than hunting, so it does not share the hunter's blind spots. A target can override both.",
			),
		),
		Grid(h, { cols: 2, gap: "2" }).children(
			ModelPicker(h, {
				stage: "discovery",
				id: `${DIALOG_ID}-discovery`,
				value: model.discovery,
				idPrefix: DIALOG_ID,
				onPick: (value) => Msg.PickedDiscovery({ value }),
			}),
			ModelPicker(h, {
				stage: "validation",
				id: `${DIALOG_ID}-validation`,
				value: model.validation,
				idPrefix: DIALOG_ID,
				onPick: (value) => Msg.PickedValidation({ value }),
			}),
		),
		...(error === undefined
			? []
			: [
					Typography(h, { size: "xs", tone: "destructive", as: "p" })
						.attr("role", "alert")
						.children(error),
				]),
	)

const FailureAlert = (h: H, failure: LoadFailure | null) =>
	failure === null
		? []
		: [
				Alert(h, { variant: "crit" }).children(
					Icon(h, "CircleWarningIcon"),
					AlertTitle(h).children(failure.title),
					AlertDescription(h).children(failure.message),
				),
			]

/** The dialog opened on `seed` over the settings' form, for tests and labs. */
export const makeSpendSettingsDialog = (seed: Partial<SpendSettingsModel> = {}) =>
	SpendSettingsDef.make({
		init: ($) =>
			$.set({
				limit: Field.init(String($.props.settings.monthlySpendLimitUsd)),
				discovery: $.props.settings.discoveryModel,
				validation: $.props.settings.validationModel,
				isSubmitted: false,
				isPending: false,
				failure: null,
				...seed,
			}),
		update: {
			// A save in flight keeps the dialog: the answer has a form to land in.
			ClosedDialog: ($) => ($.model.isPending ? $.model : $.emit(SpendSettingsEvents.Closed())),
			ChangedLimit: ($, { value }) => $.evolve({ limit: Field.changedValue($.model.limit, value) }),
			FocusedLimit: ($) => $.evolve({ limit: Field.focusedControl($.model.limit) }),
			BlurredLimit: ($) => $.evolve({ limit: Field.blurredControl($.model.limit) }),
			PickedDiscovery: ($, { value }) => $.evolve({ discovery: value, failure: null }),
			PickedValidation: ($, { value }) => $.evolve({ validation: value, failure: null }),
			Submitted: ($) => {
				if ($.model.isPending) return $.model
				const payload = requestOf($.model)
				if (payload === null) return $.evolve({ isSubmitted: true })
				return $.evolve({ isSubmitted: true, isPending: true, failure: null }).run(
					SaveSecuritySettings.make({ payload }).pipe(
						Command.match({
							onSuccess: (settings) => Msg.SucceededSave({ settings }),
							onFailure: (failure) => Msg.FailedSave({ failure }),
						}),
					),
				)
			},
			SucceededSave: ($, { settings }) =>
				$.evolve({ isPending: false }).emit(SpendSettingsEvents.Saved({ settings })),
			FailedSave: ($, { failure }) => $.evolve({ isPending: false, failure }),
		},
		view: (h, model) => {
			const current = h.props.settings
			const errors = model.isSubmitted ? errorsOf(model) : NO_ERRORS
			return FormDialog(h, {
				id: DIALOG_ID,
				open: h.props.open,
				onClose: Msg.ClosedDialog(),
				title: "Spend & models",
				description: "Applies to every security audit in this organization.",
				onSubmit: Msg.Submitted(),
				submitLabel: "Save changes",
				isPending: model.isPending,
				panelClassName: vstackClass({ gap: "5" }),
				fields: [
					...FailureAlert(h, model.failure),
					LimitField(h, model, current, errors.limit),
					ModelsField(h, model, errors.validation),
				],
			})
		},
	})

export const SpendSettingsDialog = makeSpendSettingsDialog()

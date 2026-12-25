/**
 * `/cli-login`: approve a terminal's device code. The root draws it outside the shell for a
 * signed-in session with an org.
 */
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { MapleRegion } from "@maple/domain/organization-regions"
import * as OtpField from "@maple/views/kit/OtpField"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { CODE_FIELD_ID, normalizeCliUserCode } from "../model/cli-login"
import { currentRegion } from "../../../platform/region"
import { CreateOrganization, SwitchOrganization } from "../../../kit/org-switcher-messages"
import { Workspace } from "../workspace"
import { CliLoginMessage, CliLoginState, DecideCliDevice, InspectCliDevice } from "./messages"
import { CliLoginModel, CliLoginView } from "./view"

export const CliLoginProps = Schema.Struct({
	/** The route's `user_code`, inspected at once when present. */
	userCode: Schema.optional(Schema.String),
	/** The route's `region`: the region whose API issued the code. */
	region: Schema.optional(Schema.String),
	workspace: Workspace,
	/** The dashboard's region (the build's), for tests. */
	here: Schema.optional(MapleRegion),
})
export type CliLoginProps = typeof CliLoginProps.Type

const ENTER_CODE = "Enter the eight-character code shown in your terminal."

const decodeRegion = Schema.decodeUnknownOption(MapleRegion)

const initialOtp = (code: string | undefined) =>
	OtpField.init({
		id: CODE_FIELD_ID,
		length: 8,
		value: Str.replace("-", "")(normalizeCliUserCode(code ?? "")),
		validation: "alphanumeric",
		isUppercase: true,
	})

/** A full code is inspected; anything shorter asks for the code again. */
const inspection = (code: string) => {
	const normalized = normalizeCliUserCode(code)
	return Str.replace("-", "")(normalized).length === 8 ? Option.some(normalized) : Option.none<string>()
}

const CliLoginDef = Html.component({
	name: "CliLoginPage",
	props: CliLoginProps,
	model: CliLoginModel,
	message: CliLoginMessage,
})

/** The screen with no requests wired: tests, labs and parity renders give its Commands fakes. */
export const CliLoginPageNoDeps = CliLoginDef.make({
	// A link naming another region is never looked up here: that region alone holds the code.
	init: ($) => {
		const base: CliLoginModel = {
			state: CliLoginState.Entry(),
			otp: initialOtp($.props.userCode),
			pendingCode: null,
		}
		const here = $.props.here ?? currentRegion
		const elsewhere = Option.filter(decodeRegion($.props.region), (region) => region !== here)
		if (Option.isSome(elsewhere))
			return $.set({ ...base, state: CliLoginState.OtherRegion({ region: elsewhere.value }) })
		const code = $.props.userCode
		if (code === undefined || code === "") return $.set(base)
		return Option.match(inspection(code), {
			onNone: () => $.set({ ...base, state: CliLoginState.Failed({ message: ENTER_CODE }) }),
			onSome: (userCode) =>
				$.set({ ...base, state: CliLoginState.Loading(), pendingCode: userCode }).run(
					InspectCliDevice.make({ userCode }),
				),
		})
	},
	update: {
		// Each full code is inspected once: the first, and any other typed or pasted over it.
		EditedCode: ($, { edit }) => {
			const step = OtpField.applyOtpEdit($.model.otp, edit)
			const focus = Option.match(step.focus, {
				onNone: () => [],
				onSome: (index) => [
					OtpField.focusOtpSlot(CODE_FIELD_ID, index, CliLoginMessage.FocusedCodeSlot()),
				],
			})
			const isChanged = OtpField.valueOf(step.model) !== OtpField.valueOf($.model.otp)
			const isNewlyComplete = OtpField.isComplete(step.model) && isChanged
			// Typing over a full code goes slot by slot: the field has to stay for the next one.
			const isTypingOver =
				OtpField.isComplete($.model.otp) &&
				Arr.filter(step.model.slots, (slot, index) => slot !== $.model.otp.slots[index]).length === 1
			const maybeCode = isNewlyComplete
				? inspection(OtpField.valueOf(step.model))
				: Option.none<string>()
			if (isNewlyComplete && Option.isNone(maybeCode))
				return $.evolve({
					otp: step.model,
					state: CliLoginState.Failed({ message: ENTER_CODE }),
				}).run(...focus)
			return Option.match(maybeCode, {
				// An edited code is no longer the one being checked.
				onNone: () =>
					$.evolve({ otp: step.model, pendingCode: isChanged ? null : $.model.pendingCode }).run(
						...focus,
					),
				onSome: (userCode) =>
					$.evolve({
						otp: step.model,
						state: isTypingOver ? CliLoginState.Entry() : CliLoginState.Loading(),
						pendingCode: userCode,
					}).run(...focus, InspectCliDevice.make({ userCode })),
			})
		},
		FocusedCodeSlot: ($) => $.model,
		SucceededInspectCliDevice: ($, { userCode, info, status }) =>
			$.model.pendingCode !== userCode
				? $.model
				: $.evolve({
						pendingCode: null,
						state:
							status === "denied"
								? CliLoginState.Denied()
								: status === "approved" || status === "complete"
									? CliLoginState.Approved()
									: CliLoginState.Ready({ info }),
					}),
		FailedInspectCliDevice: ($, { userCode, message }) =>
			$.model.pendingCode !== userCode
				? $.model
				: $.evolve({ pendingCode: null, state: CliLoginState.Failed({ message }) }),
		// Reads the device again, so a decision that did go through shows as made.
		ClickedRetry: ($) =>
			$.model.state._tag !== "Failed"
				? $.model
				: Option.match(inspection(OtpField.valueOf($.model.otp)), {
						onNone: () => $.model,
						onSome: (userCode) =>
							$.evolve({ state: CliLoginState.Loading(), pendingCode: userCode }).run(
								InspectCliDevice.make({ userCode }),
							),
					}),
		// The in-flight guard: a decision is only taken from the ready card.
		ClickedDecision: ($, { action }) =>
			$.model.state._tag === "Ready"
				? $.evolve({ state: CliLoginState.Loading() }).run(
						DecideCliDevice.make({ userCode: $.model.state.info.userCode, action }),
					)
				: $.model,
		SucceededDecideCliDevice: ($, { action }) =>
			$.evolve({ state: action === "approve" ? CliLoginState.Approved() : CliLoginState.Denied() }),
		FailedDecideCliDevice: ($, { message }) => $.evolve({ state: CliLoginState.Failed({ message }) }),
	},
	view: (h, model) => CliLoginView(h, model, h.props.workspace),
})

/** The screen with the API and the Clerk switcher's Commands. */
export const CliLoginPage = CliLoginPageNoDeps.pipe(
	Component.provide([
		InspectCliDevice.layer,
		DecideCliDevice.layer,
		SwitchOrganization.layer,
		CreateOrganization.layer,
	]),
)

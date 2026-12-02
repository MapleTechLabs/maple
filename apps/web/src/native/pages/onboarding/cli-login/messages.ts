// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/cli-login`'s states and messages, and the reads and writes that answer them. */
import { Command, UiSchema } from "@effect/ui"
import { MapleRegion } from "@maple/domain/organization-regions"
import { OtpEdit } from "@maple/views/kit/OtpField"
import { Effect, Redacted, Schema } from "effect"
import { endpointMessage, localeTimeOf } from "../../../../page/onboarding/request"
import { MapleApiClient } from "../../../../platform/api-clients"

export const DeviceInfo = Schema.Struct({
	userCode: Schema.String,
	deviceName: Schema.String,
	/** `new Date(expiresAt).toLocaleTimeString()`, formatted by the Command that read it. */
	expiresAtLabel: Schema.String,
})
export type DeviceInfo = typeof DeviceInfo.Type

export const CliLoginState = UiSchema.TaggedEnum({
	Entry: {},
	Loading: {},
	Ready: { info: DeviceInfo },
	Approved: {},
	Denied: {},
	Failed: { message: Schema.String },
	/** The code was issued by another region's API, so only that region can approve it. */
	OtherRegion: { region: MapleRegion },
})
export type CliLoginState = typeof CliLoginState.Type

export const Decision = Schema.Literals(["approve", "deny"])

export const DeviceStatus = Schema.Literals(["pending", "approved", "denied", "complete"])

export const CliLoginMessage = UiSchema.TaggedEnum({
	EditedCode: { edit: OtpEdit },
	FocusedCodeSlot: {},
	SucceededInspectCliDevice: { userCode: Schema.String, info: DeviceInfo, status: DeviceStatus },
	FailedInspectCliDevice: { userCode: Schema.String, message: Schema.String },
	ClickedDecision: { action: Decision },
	SucceededDecideCliDevice: { action: Decision },
	FailedDecideCliDevice: { message: Schema.String },
})
export type CliLoginMessage = typeof CliLoginMessage.Type

const INSPECT_FALLBACK = "This CLI login code is invalid or expired."

/** `GET /api/auth/cli/device/:userCode`. */
export class InspectCliDevice extends Command.Service<InspectCliDevice>()("onboarding/InspectCliDevice", {
	args: { userCode: Schema.String },
	success: CliLoginMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiClient
			return ({ userCode }) =>
				Effect.gen(function* () {
					const response = yield* client.authSession.cliDeviceInspect({
						params: { userCode: Redacted.make(userCode) },
					})
					const expiresAtLabel = yield* localeTimeOf(response.expiresAt)
					return CliLoginMessage.SucceededInspectCliDevice({
						userCode,
						info: {
							userCode: response.userCode,
							deviceName: response.deviceName,
							expiresAtLabel,
						},
						status: response.status,
					})
				}).pipe(
					Effect.catch((error) =>
						Effect.succeed(
							CliLoginMessage.FailedInspectCliDevice({
								userCode,
								message: endpointMessage(error, INSPECT_FALLBACK),
							}),
						),
					),
				)
		}),
	)
}

/** `POST /api/auth/cli/device/:userCode/approve|deny`. */
export class DecideCliDevice extends Command.Service<DecideCliDevice>()("onboarding/DecideCliDevice", {
	args: { userCode: Schema.String, action: Decision },
	success: CliLoginMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiClient
			return ({ userCode, action }) =>
				(action === "approve"
					? client.authSession.cliDeviceApprove({ params: { userCode: Redacted.make(userCode) } })
					: client.authSession.cliDeviceDeny({ params: { userCode: Redacted.make(userCode) } })
				).pipe(
					Effect.as(CliLoginMessage.SucceededDecideCliDevice({ action })),
					Effect.catch((error) =>
						Effect.succeed(
							CliLoginMessage.FailedDecideCliDevice({
								message: endpointMessage(error, `Unable to ${action} CLI access.`),
							}),
						),
					),
				)
		}),
	)
}

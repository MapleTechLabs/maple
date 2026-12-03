// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The CLI login screen over fake requests, for the lab: any full code is found, decisions succeed. */
import { Component } from "@effect/ui"
import { Effect } from "effect"
import { CreateOrganization, SwitchOrganization } from "../../../kit/org-switcher-messages"
import { CliLoginPageNoDeps } from "./CliLoginPage"
import { CliLoginMessage, DecideCliDevice, InspectCliDevice } from "./messages"

/** The inspect finds a pending device, or reports the code invalid. */
export type FixtureInspect = "pending" | "invalid"

export const cliLoginFixturePage = (inspect: FixtureInspect) =>
	CliLoginPageNoDeps.pipe(
		Component.provide([
			InspectCliDevice.toLayer(({ userCode }) =>
				Effect.succeed(
					inspect === "pending"
						? CliLoginMessage.SucceededInspectCliDevice({
								userCode,
								info: {
									userCode,
									deviceName: "Maple CLI on ada-macbook-pro",
									expiresAtLabel: "12:10:00 PM",
								},
								status: "pending",
							})
						: CliLoginMessage.FailedInspectCliDevice({
								userCode,
								message: "This CLI login code is invalid or expired.",
							}),
				),
			),
			DecideCliDevice.toLayer(({ action }) =>
				Effect.succeed(CliLoginMessage.SucceededDecideCliDevice({ action })),
			),
			SwitchOrganization.toLayer(() => Effect.never),
			CreateOrganization.toLayer(() => Effect.never),
		]),
	)

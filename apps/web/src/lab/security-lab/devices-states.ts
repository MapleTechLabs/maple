import { IntegrationsForbiddenError, IntegrationsPersistenceError } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Result, Schema } from "effect"
import { Message } from "../../page/security/devices/model"
import * as Devices from "../../page/security/devices/update"
import { AppRoute } from "../../route"
import { context, isLocalCommand } from "./scenarios"
import {
	allClearDevices,
	staleAllClearDevices,
	authFailedDevices,
	firstSyncDevices,
	freeDevices,
	notConnectedDevices,
	premiumDevices,
	syncErrorDevices,
	twoSourceDevices,
} from "../security-devices-fixture"

// `/lab/security-devices?state=<state>`: the Devices page in each state over fixtures, in the real
// shell. API Commands are dropped, so nothing leaves the browser.

export const STATES = [
	"premium",
	"free",
	"two-sources",
	"not-connected",
	"first-sync",
	"auth-failed",
	"sync-error",
	"all-clear",
	"all-clear-stale",
	"forbidden",
	"error",
	"loading",
] as const
const State = Schema.Literals(STATES)
type State = typeof State.Type
export const isState = Schema.is(State)

const resultOf = (state: State, nowMs: number) => {
	switch (state) {
		case "premium":
			return Result.succeed(premiumDevices(nowMs))
		case "free":
			return Result.succeed(freeDevices(nowMs))
		case "two-sources":
			return Result.succeed(twoSourceDevices(nowMs))
		case "not-connected":
			return Result.succeed(notConnectedDevices)
		case "first-sync":
			return Result.succeed(firstSyncDevices(nowMs))
		case "auth-failed":
			return Result.succeed(authFailedDevices(nowMs))
		case "sync-error":
			return Result.succeed(syncErrorDevices(nowMs))
		case "all-clear":
			return Result.succeed(allClearDevices(nowMs))
		case "all-clear-stale":
			return Result.succeed(staleAllClearDevices(nowMs))
		case "forbidden":
			return Result.fail(
				toLoadFailure(new IntegrationsForbiddenError({ message: "Missing security:manage" })),
			)
		case "error":
			return Result.fail(
				toLoadFailure(new IntegrationsPersistenceError({ message: "Database unavailable" })),
			)
		case "loading":
			return null
	}
}

export const Flags = Schema.Struct({ nowMs: Schema.Finite, state: State })

/** The lab's first model for `flags`, also drawn as the Effect UI port's baselines. */
export const labInit = ({ nowMs, state }: typeof Flags.Type) => {
	const started = Devices.init(AppRoute.SecurityDevices(), context)
	const result = resultOf(state, nowMs)
	const clocked = Devices.update(started.model, Message.ReadClock({ nowMs }), context).model
	const model =
		result === null
			? clocked
			: Devices.update(
					clocked,
					Message.CompletedFetchDevices({ key: clocked.devices.key ?? "", result }),
					context,
				).model
	return { model, commands: Arr.filter(started.commands ?? [], isLocalCommand) }
}

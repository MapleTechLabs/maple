import {
	DEFAULT_SECURITY_DUE_DAYS,
	IntegrationsPersistenceError,
	SecurityFindingOwnersResponse,
	SecurityFindingsForbiddenError,
	SecurityPostureDisabledError,
} from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Result, Schema } from "effect"
import { Message } from "../../page/security/findings/model"
import * as Findings from "../../page/security/findings/update"
import { AppRoute } from "../../route"
import { context, isLocalCommand } from "./scenarios"
import {
	clearFindings,
	findingOwners,
	partialFindings,
	populatedFindings,
} from "../security-findings-fixture"

// `/lab/security-findings?state=<state>`: All findings in each state over fixtures, in the real
// shell. API Commands are dropped, so nothing leaves the browser.

export const STATES = [
	"populated",
	"partial",
	"empty",
	"filtered-empty",
	"disabled",
	"forbidden",
	"error",
	"loading",
] as const
const State = Schema.Literals(STATES)
type State = typeof State.Type
export const isState = Schema.is(State)

const resultOf = (state: State, nowMs: number) => {
	switch (state) {
		case "populated":
			return Result.succeed(populatedFindings(nowMs))
		case "partial":
			return Result.succeed(partialFindings(nowMs))
		case "empty":
		case "filtered-empty":
			return Result.succeed(clearFindings(nowMs))
		case "disabled":
			return Result.fail(
				toLoadFailure(new SecurityPostureDisabledError({ message: "All findings is not enabled." })),
			)
		case "forbidden":
			return Result.fail(
				toLoadFailure(new SecurityFindingsForbiddenError({ message: "Missing security:manage" })),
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
	const search = state === "filtered-empty" ? { source: "cloud", severity: "critical" } : {}
	const started = Findings.init(AppRoute.SecurityFindings({ search }), context)
	const result = resultOf(state, nowMs)
	const clocked = Findings.update(started.model, Message.ReadClock({ nowMs }), context).model
	const answered =
		result === null
			? clocked
			: Findings.update(
					clocked,
					Message.CompletedFetchFirstPage({ key: clocked.firstPage.key ?? "", result }),
					context,
				).model
	// Members, the default due-date policy and a connected Linear, as their reads would answer.
	const model = Arr.reduce(
		[
			Message.CompletedFetchOwners({
				result: Result.succeed(
					Schema.decodeSync(SecurityFindingOwnersResponse)({ owners: findingOwners }),
				),
			}),
			Message.CompletedFetchPolicy({
				result: Result.succeed({ dueDays: DEFAULT_SECURITY_DUE_DAYS, overdueDestinationIds: [] }),
			}),
			Message.CompletedFetchLinear({
				result: Result.succeed({
					connected: true,
					teams: [{ id: "team_sec", key: "SEC", name: "Security" }],
					defaultTeamId: "team_sec",
				}),
			}),
		],
		answered,
		(current, message) => Findings.update(current, message, context).model,
	)
	return { model, commands: Arr.filter(started.commands ?? [], isLocalCommand) }
}

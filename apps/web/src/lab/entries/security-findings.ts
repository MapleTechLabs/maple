import {
	DEFAULT_SECURITY_DUE_DAYS,
	IntegrationsPersistenceError,
	SecurityFindingOwnersResponse,
	SecurityFindingsForbiddenError,
	SecurityPostureDisabledError,
} from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Clock, Effect, Option, Result, Schema } from "effect"
import { Command } from "foldkit"
import { breadcrumbsOf } from "../../page/security/kit/layout"
import { Message, Model } from "../../page/security/findings/model"
import * as Findings from "../../page/security/findings/update"
import { view } from "../../page/security/findings/view"
import { AppRoute } from "../../route"
import { context, isLocalCommand } from "../security-lab/scenarios"
import {
	clearFindings,
	findingOwners,
	partialFindings,
	populatedFindings,
} from "../security-findings-fixture"
import { defineShellLab } from "../shell-lab"

// `/lab/security-findings?state=<state>`: All findings in each state over fixtures, in the real
// shell. API Commands are dropped, so nothing leaves the browser.

const STATES = [
	"populated",
	"due-dates",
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
const isState = Schema.is(State)

const resultOf = (state: State, nowMs: number) => {
	switch (state) {
		case "populated":
		case "due-dates":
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

const Flags = Schema.Struct({ nowMs: Schema.Finite, state: State })

export const lab = defineShellLab("Security findings", {
	Model,
	Message,
	Flags,
	flags: Effect.all({
		nowMs: Clock.currentTimeMillis,
		state: Effect.sync(() => {
			const state = Option.getOrNull(
				Option.fromNullishOr(new URLSearchParams(window.location.search).get("state")),
			)
			return isState(state) ? state : "populated"
		}),
	}),
	init: ({ nowMs, state }) => {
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
		// Members and the default due-date policy, as their reads would answer.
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
			],
			answered,
			(current, message) => Findings.update(current, message, context).model,
		)
		// `due-dates` opens the policy dialog over the populated list.
		const opened =
			state === "due-dates" ? Findings.update(model, Message.ClickedEditPolicy(), context) : { model }
		return {
			model: opened.model,
			commands: Arr.filter([...(started.commands ?? []), ...(opened.commands ?? [])], isLocalCommand),
		}
	},
	update: (model, message) => {
		const next = Findings.update(model, message, context)
		return {
			model: next.model,
			commands: Command.mapMessages(Arr.filter(next.commands ?? [], isLocalCommand), (child) => child),
		}
	},
	view: (model, h) =>
		h.submodel({
			slotId: "security-findings-lab",
			model,
			view,
			viewInputs: { context },
			toParentMessage: (message) => message,
		}),
	currentPath: "/security/findings",
	breadcrumbs: breadcrumbsOf("findings"),
})

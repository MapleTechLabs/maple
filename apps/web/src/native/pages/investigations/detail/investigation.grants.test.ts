// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect } from "effect"
import { describe } from "vitest"
import { rowInvestigation } from "./fixture-row"
import { scenario, story, synced } from "./scene"

// With a session (Clerk) the page follows the session's grants: resolving, reopening and running
// an investigation again need `investigations:run`, as the API's status and restart endpoints do.

const ANALYST = Policy.grantsOf(["org:analyst"])
const MEMBER = Policy.grantsOf(["org:member"])
const FAILED = { status: "failed", report_json: null, diagnosed_at: null }

const resolve = HtmlLocator.role("button", { name: "Resolve" })
const runAgain = HtmlLocator.role("button", { name: "Run again" })
const reopen = HtmlLocator.role("button", { name: "Reopen" })
const more = HtmlLocator.role("button", { name: "More investigation actions" })
const followUp = HtmlLocator.role("button", { name: /Ask a follow-up/ })

describe("investigation grants", () => {
	scenario("an analyst follows a diagnosis without the controls that drive it; a member has them", () =>
		story(
			Effect.gen(function* () {
				const analyst = yield* synced(rowInvestigation(), { grants: ANALYST })
				analyst.expect(Locator.text("payment-svc 3.5.0 exhausts its connection pool.")).toExist()
				analyst.expect(resolve).toBeAbsent()
				analyst.expect(more).toBeAbsent()
				analyst.expect(followUp).toBeAbsent()
				const member = yield* synced(rowInvestigation(), { grants: MEMBER })
				member.expect(resolve).toExist()
				member.expect(more).toExist()
				member.expect(followUp).toExist()
			}),
		),
	)

	scenario("restart needs investigations:run: Run again and Reopen show only to a member", () =>
		story(
			Effect.gen(function* () {
				const failedAnalyst = yield* synced(rowInvestigation(FAILED), { grants: ANALYST })
				failedAnalyst.expect(runAgain).toBeAbsent()
				const failedMember = yield* synced(rowInvestigation(FAILED), { grants: MEMBER })
				failedMember.expect(runAgain).toExist()
				const resolvedAnalyst = yield* synced(rowInvestigation({ status: "resolved" }), {
					grants: ANALYST,
				})
				resolvedAnalyst.expect(reopen).toBeAbsent()
				const resolvedMember = yield* synced(rowInvestigation({ status: "resolved" }), {
					grants: MEMBER,
				})
				resolvedMember.expect(reopen).toExist()
			}),
		),
	)

	scenario("a session without investigations:run sees nothing that drives the run", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(rowInvestigation(), { grants: [] })
				s.expect(resolve).toBeAbsent()
				s.expect(followUp).toBeAbsent()
			}),
		),
	)
})

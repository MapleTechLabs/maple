// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Who may change AWS: a member reads every connection and its modules, and flips nothing.
import { HtmlLocator } from "@effect/ui/html/testing"
import * as Policy from "@maple/domain/policy"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { MEMBER } from "../detail/piece-states"
import { AwsCardMessage as Msg } from "./aws"
import { UpdateAwsModules } from "./aws-model"
import { given, run, story, text } from "./aws-scene"
import { awsStatus, INGEST, MODULES, MODULES_INFO } from "./aws-states"

const CASE = {
	status: { ok: awsStatus([MODULES], { modules: MODULES_INFO }) },
	ingest: { [MODULES.id]: { ok: INGEST } },
}
const toggle = (name: string) => HtmlLocator.role("switch", { name })

describe("AWS card grants", () => {
	it("a member reads the modules' state, every switch locked, and a toggle sends nothing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const view = yield* given({ ...CASE, grants: MEMBER })
					view.expect(text("Needs a stack update")).toExist()
					view.expect(toggle("Cost")).toHaveAttribute("aria-disabled", "true")
					view.expect(toggle("Security scan")).toHaveAttribute("aria-disabled", "true")
					const s = yield* story({ ...CASE, grants: MEMBER })
					s.send(Msg.ToggledModule({ id: MODULES.id, module: "security" }))
					expect(s.pending).toHaveLength(0)
					expect(s.model.moduleSave).toEqual({ _tag: "Idle" })
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a manager's switches are live", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const view = yield* given({ ...CASE, grants: Policy.allPermissions })
					view.expect(toggle("Security scan")).toHaveAttribute("aria-disabled", false)
					const s = yield* story(CASE)
					s.send(Msg.ToggledModule({ id: MODULES.id, module: "security" })).expectExact(
						UpdateAwsModules,
					)
					s.fail(UpdateAwsModules, "Not allowed.")
				}),
			),
		).resolves.toBeUndefined()
	})
})

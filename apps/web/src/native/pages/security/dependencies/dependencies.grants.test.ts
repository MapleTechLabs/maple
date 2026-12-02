// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Triage writes need `security:manage`: the session's grants decide whether the sheet offers the
// reason and unlocks Dismiss and Accept risk. Reading the findings needs nothing more.
import * as Policy from "@maple/domain/policy"
import { HtmlLocator } from "@effect/ui/html/testing"
import { describe, it } from "vitest"
import { FINDING_IDS } from "../../../../lab/security-dependencies-fixture"
import { button, expectScene, text } from "./story-helpers"

const OPEN = { selectedId: FINDING_IDS.axios, isSheetOpen: true }
const reason = HtmlLocator.role("textbox", { name: "Reason" })
const locked = HtmlLocator.role("group", { name: Policy.denialFor("security:manage").message })

describe("security dependencies grants", () => {
	it("an engineer triages: the reason is offered and the actions are live", () =>
		expectScene({ seed: OPEN }, (s) => {
			s.expect(reason).toExist()
			s.expect(button("Dismiss")).toBeDisabled(false)
			s.expect(button("Accept risk")).toBeDisabled(false)
			s.expect(locked).toBeAbsent()
		}))

	it("a member sees the finding with its triage actions locked", () =>
		expectScene({ seed: OPEN, canEdit: false }, (s) => {
			s.expect(text("Last seen")).toExist()
			s.expect(button("Dismiss")).toBeDisabled()
			s.expect(button("Accept risk")).toBeDisabled()
			s.expect(locked).toExist()
			s.expect(reason).toBeAbsent()
		}))
})

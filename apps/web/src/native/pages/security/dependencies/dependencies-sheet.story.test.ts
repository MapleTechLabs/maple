// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit Dependencies scene tests, on the Effect UI page (part 4): the finding's sheet and
// its triage.
import { DependencyScanForbiddenError } from "@maple/domain/http"
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { formatRelativeTimeOrDate } from "@maple/ui/lib/time-format"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { FINDING_IDS, findingsOf, PAYMENTS_ID } from "../../../../lab/security-dependencies-fixture"
import { ShowToast } from "../../../app-requests"
import { TriageDependencyFinding } from "../../../queries/security-dependencies"
import { DependenciesMessage as Msg } from "./messages"
import {
	argsOf,
	button,
	expectRun,
	expectScene,
	matching,
	NOW,
	type Scene,
	story,
	text,
} from "./story-helpers"

const forbiddenFailure = toLoadFailure(
	new DependencyScanForbiddenError({ message: "Only org admins can triage findings" }),
)

/** The advisories table's row of the axios finding (GHSA-jr5f-v2jv-69x6). */
const axiosRow = Locator.make("axios finding row", (root) =>
	Arr.filter(Locator.all(root, Locator.tag("tr")), (row) =>
		Str.includes("CVE-2025-27152")(Locator.textOf(row)),
	),
)

/** The axios finding's sheet open at entry. */
const OPEN = { selectedId: FINDING_IDS.axios, isSheetOpen: true }
const reason = HtmlLocator.role("textbox", { name: "Reason" })
const typeReason = (s: Scene, value: string) => {
	s.fire(reason, "input", { value })
}

describe("security dependencies: a finding's sheet", () => {
	it("a row opens the finding's sheet with the advisory and where the package is locked", () =>
		expectScene({ search: { view: "advisories" } }, (s) => {
			s.click(Locator.inside(axiosRow, button(/^axios/)))
			s.expect(HtmlLocator.role("dialog")).toExist()
			s.expect(matching(/ignore baseURL/)).toExist()
			s.expect(text("1.8.2")).toExist()
			s.expect(text("pnpm-lock.yaml")).toExist()
			s.expect(button("Accept risk")).toExist()
		}))

	it("an upgrade opens to the advisories it clears, and each opens its finding", () =>
		expectScene({ search: { repo: PAYMENTS_ID } }, (s) => {
			const plan = HtmlLocator.role("table", { name: "Upgrade plan for acme/payments-api" })
			s.click(Locator.inside(plan, button(/^axios/)))
			s.expect(Locator.inside(plan, button(/CVE-2025-58754/))).toExist()
			s.click(Locator.inside(plan, button(/CVE-2025-27152/)))
			s.expect(HtmlLocator.role("dialog")).toExist()
			s.expect(matching(/ignore baseURL/)).toExist()
		}))

	it("one repository's advisories name the lockfile, not the repository on every row", async () => {
		const table = HtmlLocator.role("table", { name: "Vulnerable packages" })
		await expectScene({ search: { repo: PAYMENTS_ID, view: "advisories" } }, (s) => {
			s.expect(Locator.inside(table, HtmlLocator.role("columnheader", { name: "Lockfile" }))).toExist()
			s.expect(Locator.inside(table, text("payments-api"))).toBeAbsent()
		})
		await expectScene({ search: { view: "advisories" } }, (s) =>
			s.expect(Locator.inside(table, HtmlLocator.role("columnheader", { name: "Location" }))).toExist(),
		)
	})

	it("the sheet does not date Last seen by the finding's last triage", () => {
		const triagedAt = NOW - 3 * 60 * 1000
		const findings = findingsOf(NOW)
		return expectScene(
			{
				findings: {
					...findings,
					findings: Arr.map(findings.findings, (finding) =>
						finding.id === FINDING_IDS.axios ? { ...finding, updatedAt: triagedAt } : finding,
					),
				},
				seed: OPEN,
			},
			(s) => {
				s.expect(text("Last seen")).toExist()
				s.expect(text(formatRelativeTimeOrDate(triagedAt, NOW, "UTC"))).toBeAbsent()
			},
		)
	})

	it("Dismiss needs a reason, then writes the status with it", () =>
		expectScene({ seed: OPEN }, (s) => {
			s.click(button("Dismiss"))
			expect(s.pending).toEqual([])
			s.expect(text("Add a reason. It is shown on the finding with your name.")).toExist()
			typeReason(s, "Not reachable")
			s.click(button("Dismiss")).expectExact(TriageDependencyFinding)
			expect(argsOf(s)).toEqual({
				findingId: FINDING_IDS.axios,
				status: "dismissed",
				reason: "Not reachable",
			})
			// The server refuses a member's write with a 403; it comes back as an error toast.
			s.fail(TriageDependencyFinding, forbiddenFailure).expectExact(ShowToast)
			expect(argsOf(s)).toEqual({
				type: "error",
				title: forbiddenFailure.title,
				description: forbiddenFailure.message,
			})
			s.resolve(ShowToast, Component.noop)
		}))

	it("a reason at the cap with a trailing space is written without a length error", () => {
		const capped = Str.repeat(500)("x")
		return expectScene({ seed: OPEN }, (s) => {
			typeReason(s, `${capped} `)
			s.click(button("Dismiss")).expectExact(TriageDependencyFinding)
			expect(argsOf(s)).toEqual({ findingId: FINDING_IDS.axios, status: "dismissed", reason: capped })
			s.expect(matching(/Keep the reason under/)).toBeAbsent()
			s.fail(TriageDependencyFinding, forbiddenFailure).expectExact(ShowToast)
			s.resolve(ShowToast, Component.noop)
		})
	})

	it("a dismissed finding is reopened without a reason", () =>
		expectScene(
			{ seed: { statusFilter: "dismissed", selectedId: FINDING_IDS.lodash, isSheetOpen: true } },
			(s) => {
				s.expect(text("Only used by the docs build, never with user input.")).toExist()
				s.click(button("Reopen")).expectExact(TriageDependencyFinding)
				expect(argsOf(s)).toEqual({ findingId: FINDING_IDS.lodash, status: "open", reason: "" })
				s.fail(TriageDependencyFinding, forbiddenFailure).expectExact(ShowToast)
				s.resolve(ShowToast, Component.noop)
			},
		))

	it("a saved triage says what changed and clears the reason", () =>
		expectRun(
			Effect.gen(function* () {
				const finding = Arr.getUnsafe(findingsOf(NOW).findings, 0)
				const s = yield* story({ seed: OPEN })
				s.send(Msg.ChangedReason({ value: "Not reachable" }))
				s.send(Msg.ClickedTriage({ status: "accepted_risk" })).expectExact(TriageDependencyFinding)
				s.resolve(TriageDependencyFinding, { ...finding, status: "accepted_risk" }).expectExact(
					ShowToast,
				)
				expect(argsOf(s)).toMatchObject({ title: "Marked accepted risk" })
				s.resolve(ShowToast, Component.noop)
				expect(s.model.reason.value).toBe("")
			}),
		))
})

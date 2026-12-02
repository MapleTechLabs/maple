// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2Investigation } from "@maple/domain/http/v2"
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { agentDeepLink, type AgentTarget } from "@maple/web-data/investigations/agent-handoff"
import { Array as Arr, Effect, Option } from "effect"
import { assert, describe } from "vitest"
import { investigationRow, ROW_ID, rowInvestigation } from "./fixture-row"
import { CopyHandoffPrompt, InvestigationMessage as Msg, OpenHandoff, SaveHandoffTarget } from "./messages"
import { ShowToast } from "../../../app-requests"
import { expectToast, ORIGIN, propsOf, reads, scenario, storied, story, synced } from "./scene"

const REPO = "acme/payments"
const RUNNING = { status: "investigating", report_json: null, diagnosed_at: null }

const linkFor = (target: AgentTarget, investigation: V2Investigation, repo = REPO) =>
	agentDeepLink(target, {
		investigation,
		investigationUrl: `${ORIGIN}/investigations/${ROW_ID}`,
		repo,
		focus: null,
	})

const argsOf = (s: Effect.Success<ReturnType<typeof storied>>, name: string) =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(s.queryInfo, (info) => info.name === name),
			(info) => info.args,
		),
	)

describe("fix in your coding agent", () => {
	scenario("the org's repository is read only when there is a report to hand off", () =>
		story(
			Effect.gen(function* () {
				const running = yield* storied(rowInvestigation(RUNNING))
				assert.notInclude(reads(running), "repo")
				const diagnosed = yield* storied(rowInvestigation())
				assert.include(reads(diagnosed), "repo")
			}),
		),
	)

	scenario("a diagnosis opens Claude Code in the org's repository with the diagnosis as the prompt", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(rowInvestigation())
				s.loaded("repo", REPO)
				s.expect(HtmlLocator.role("link", { name: "Fix in Claude Code" })).toHaveAttribute(
					"href",
					linkFor("claude-code", rowInvestigation()),
				)
			}),
		),
	)

	scenario("the suspect commit's repository wins over the org's only one", () =>
		story(
			Effect.gen(function* () {
				const blamed = rowInvestigation({
					report_json: {
						...investigationRow({}).report_json,
						suspectCommit: { sha: "8f21c4a", repo: "acme/payments-svc" },
					},
				})
				const s = yield* synced(blamed)
				s.loaded("repo", REPO)
				s.expect(HtmlLocator.role("link", { name: "Fix in Claude Code" })).toHaveAttribute(
					"href",
					linkFor("claude-code", blamed, "acme/payments-svc"),
				)
				s.expect(HtmlLocator.role("link", { name: "8f21c4a" })).toHaveAttribute(
					"href",
					"https://github.com/acme/payments-svc/commit/8f21c4a",
				)
			}),
		),
	)

	scenario("a run without a report offers no handoff", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(rowInvestigation(RUNNING))
				s.expect(HtmlLocator.role("link", { name: "Fix in Claude Code" })).toBeAbsent()
			}),
		),
	)

	scenario("picking Cursor opens it and makes it the default", () =>
		story(
			Effect.gen(function* () {
				const s = yield* storied(rowInvestigation())
				s.loaded("repo", REPO)
				s.send(Msg.PickedHandoff({ value: "cursor" })).expectExact(
					SaveHandoffTarget,
					OpenHandoff,
					ShowToast,
				)
				assert.deepStrictEqual(s.pending[0]?.command.args, { target: "cursor" })
				assert.deepStrictEqual(s.pending[1]?.command.args, {
					href: linkFor("cursor", rowInvestigation()),
					target: "cursor",
				})
				s.resolve(SaveHandoffTarget, Component.noop).resolve(OpenHandoff, Component.noop)
				expectToast(s, {
					type: "success",
					title: "Opening Cursor",
					description: "Nothing opened? Install it, or choose Copy prompt from the same menu.",
				})
				assert.strictEqual(s.model.handoff.target, "cursor")
				// Remembered: the next visit's button opens Cursor.
				const next = yield* synced(rowInvestigation(), { agent: "cursor" })
				next.loaded("repo", REPO)
				next.expect(HtmlLocator.role("link", { name: "Fix in Cursor" })).toHaveAttribute(
					"href",
					linkFor("cursor", rowInvestigation()),
				)
			}),
		),
	)

	scenario("copy prompt writes the clipboard and confirms", () =>
		story(
			Effect.gen(function* () {
				const s = yield* storied(rowInvestigation())
				s.send(Msg.PickedHandoff({ value: "copy" })).expectExact(CopyHandoffPrompt)
				assert.strictEqual(s.model.handoff.target, "claude-code")
				s.resolve(CopyHandoffPrompt, Msg.CompletedCopyHandoffPrompt({ isOk: true }))
				expectToast(s, {
					type: "success",
					title: "Prompt copied",
					description: "Paste it into your coding agent.",
				})
			}),
		),
	)
})

describe("the namespace pin", () => {
	scenario("the traces row reads under the pin, and a pin change re-reads it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* storied(rowInvestigation())
				assert.propertyVal(argsOf(s, "traces"), "namespace", null)
				const pinned = propsOf({ pinnedNamespace: "payments" })
				s.props(pinned)
				assert.propertyVal(argsOf(s, "traces"), "namespace", "payments")
				s.keepPending("traces")
			}),
		),
	)
})

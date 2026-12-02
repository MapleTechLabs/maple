// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { EscalationChainId } from "@maple/domain/http"
import type { V2EscalationChain } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { CHAIN_IN_USE_CODE } from "../../../../page/alerts/shared/escalation-chains"
import {
	chainDestinations,
	chainOf,
	chainUuid,
	populatedChains,
} from "../../../../page/alerts/shared/escalation-test-fixtures"
import {
	memberId,
	membersWithAnalysts,
	oncallMembers,
} from "../../../../page/alerts/shared/oncall-test-fixtures"
import type { OrgMember } from "../../../../page/alerts/shared/org-members"
import { ruleId, ruleRow } from "../../../../page/kit/alert-test-rows"
import { Navigate } from "../../../app-requests"
import { chainMenuId } from "./def"
import { HubMessage as Msg } from "./messages"
import { button, given, inside, link, run, story, text } from "./scene"
import { ENGINEER, LOADED, MEMBER } from "./states"
import { DeleteChain } from "./writes"

const RULES = [ruleRow(1, { name: "Checkout errors" }), ruleRow(2, { name: "Checkout p95" }), ruleRow(3)]
const CHAINS = populatedChains([ruleId(1), ruleId(2), ruleId(3)])
const CHAIN_1 = Schema.decodeSync(EscalationChainId)(chainUuid(1))
const dialog = HtmlLocator.role("alertdialog")
const confirm = inside(dialog, button("Delete chain"))

const onRouting = (
	grants: ReadonlyArray<Policy.Permission>,
	chains: ReadonlyArray<V2EscalationChain>,
	extra: Readonly<{
		members?: ReadonlyArray<OrgMember>
		isRulesPending?: boolean
		model?: Parameters<typeof given>[0]["model"]
	}> = {},
) =>
	given({
		...LOADED,
		at: { tab: "routing" },
		grants,
		destinations: chainDestinations,
		rules: extra.isRulesPending === true ? undefined : RULES,
		chains: { ok: chains },
		members: extra.members,
		model: extra.model,
	})

const IN_USE = {
	_tag: "@maple/http/errors/EscalationChainInUseError",
	type: "conflict_error" as const,
	code: CHAIN_IN_USE_CODE,
	title: "Escalation chain is in use",
	message: "The escalation chain is used by one or more alert rules.",
	retryable: false,
	recovery: "fix_request" as const,
}

describe("alerts hub, escalation chains", () => {
	it("an org without chains learns what one is and can create the first", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onRouting(ENGINEER, [])
					s.expect(text("No escalation chains yet")).toExist()
					s.expect(text(/waits for someone to acknowledge, then pages the next/u)).toExist()
					s.expect(link("Create chain")).toHaveAttribute("href", "/alerts/escalation-chains/new")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("each chain reads as its steps in one line and the rules that start it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onRouting(ENGINEER, CHAINS)
					s.expect(text("Checkout on-call")).toExist()
					s.expect(
						text(
							"Slack #alerts-api, then PagerDuty Checkout after 10m, then Email on-call after 15m; repeats twice",
						),
					).toExist()
					s.expect(text("Used by 2 rules")).toExist()
					s.expect(text("Not used by any rule")).toExist()
					s.expect(button("Actions for Checkout on-call")).toExist()
					s.expect(link("New chain")).toHaveAttribute("href", "/alerts/escalation-chains/new")
					s.expect(link("Checkout on-call")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a chain that pages people who cannot respond says how many, and no other chain does", async () => {
		const warning = /who can't acknowledge and resolve incidents/u
		const people = chainOf({
			n: 4,
			name: "Data platform",
			steps: [
				{ destinations: [1], users: [memberId(5), memberId(6)], wait: 10 },
				{ destinations: [], users: [memberId(5), memberId(0)], wait: 20 },
			],
		})
		await expect(
			run(
				Effect.gen(function* () {
					const analysts = yield* onRouting(ENGINEER, [...CHAINS, people], {
						members: membersWithAnalysts,
					})
					analysts.expect(text("Data platform")).toExist()
					// Mei Chen is on both steps and counted once.
					analysts.expect(text(/^Pages 2 people who can't/u)).toExist()
					const everyone = yield* onRouting(ENGINEER, [...CHAINS, people], {
						members: oncallMembers,
					})
					everyone.expect(text("Data platform")).toExist()
					everyone.expect(text(warning)).toBeAbsent()
					// Until the members load, nobody is guessed at.
					const loading = yield* onRouting(ENGINEER, [...CHAINS, people])
					loading.expect(text(warning)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a chain counts the rules that start it before the rules list has loaded", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onRouting(ENGINEER, CHAINS, { isRulesPending: true })
					s.expect(text("Used by 2 rules")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member sees the chains with create, edit and delete locked", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const empty = yield* onRouting(MEMBER, [])
					empty.expect(button("Create chain")).toBeDisabled()
					empty
						.expect(
							HtmlLocator.role("group", { name: Policy.denialFor("oncall:manage").message }),
						)
						.toExist()
					// The row menus' locked Edit and Delete are held in hub.grants.test.ts.
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Edit in a chain's menu opens its editor page", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						...LOADED,
						at: { tab: "routing" },
						rules: RULES,
						chains: { ok: CHAINS },
					})
					s.send(Msg.PickedRowAction({ menuId: chainMenuId(CHAIN_1), value: "edit" })).expectExact(
						Navigate,
					)
					expect(s.pending[0]?.command.args).toMatchObject({
						url: expect.stringMatching(/^\/alerts\/escalation-chains\/esc_/u),
					})
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Delete on a chain that rules start lists them and holds the delete, as its own page does", async () => {
		const askToDelete = (n: number, isRulesPending = false) =>
			onRouting(ENGINEER, CHAINS, {
				isRulesPending,
				model: { confirmDeleteChainId: Schema.decodeSync(EscalationChainId)(chainUuid(n)) },
			})
		await expect(
			run(
				Effect.gen(function* () {
					const used = yield* askToDelete(1)
					used.expect(text(/These rules would stop escalating/u)).toExist()
					used.expect(inside(dialog, text("Checkout errors"))).toExist()
					used.expect(inside(dialog, text("Checkout p95"))).toExist()
					used.expect(confirm).toBeDisabled()
					// Before the rules list has loaded they are counted instead of named, and still hold it.
					const counted = yield* askToDelete(1, true)
					counted.expect(inside(dialog, text("2 rules"))).toExist()
					counted.expect(confirm).toBeDisabled()
					// A chain no rule starts deletes as before.
					const unused = yield* askToDelete(3)
					unused.expect(text(/Escalations already running finish on their own copy/u)).toExist()
					unused.expect(confirm).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a refused delete stays open and names the rules that still start the chain", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						...LOADED,
						at: { tab: "routing" },
						rules: RULES,
						chains: { ok: CHAINS },
					})
					s.send(Msg.PickedRowAction({ menuId: chainMenuId(CHAIN_1), value: "delete" }))
					s.send(Msg.ClickedConfirmDeleteChain()).expectExact(
						DeleteChain.make({ chainId: CHAIN_1 }),
					)
					s.resolve(DeleteChain, Msg.FailedDeleteChain({ chainId: CHAIN_1, failure: IN_USE }))
					expect(s.model.confirmDeleteChainId).toBe(CHAIN_1)
					expect(s.model.isDeleteChainInUse).toBe(true)
					const refused = { confirmDeleteChainId: CHAIN_1, isDeleteChainInUse: true }
					const named = yield* onRouting(ENGINEER, CHAINS, { model: refused })
					named
						.expect(
							text(
								"Still used by Checkout errors, Checkout p95. Remove it from their severity tiers first.",
							),
						)
						.toExist()
					// The delete invalidates the chains, so the message names a rule attached since the tab opened.
					const reread = yield* onRouting(ENGINEER, populatedChains([ruleId(3)]), {
						model: refused,
					})
					reread
						.expect(text("Still used by Rule 3. Remove it from its severity tiers first."))
						.toExist()
					// Before the rules list has loaded the rules cannot be named, only counted.
					const unloaded = yield* onRouting(ENGINEER, CHAINS, {
						model: refused,
						isRulesPending: true,
					})
					unloaded
						.expect(
							text(
								"Alert rules still start this chain. Remove it from their severity tiers first.",
							),
						)
						.toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

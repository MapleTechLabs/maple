import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { ErrorNotificationPolicyDocument, GroupingConfigDocument } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"

import { GroupingConfig, OrgGroupingRule } from "@maple/domain/tinybird/grouping-rules"
import { Array as Arr, Effect, Schema, String as Str, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import {
	AutomationTab,
	AutomationTabMessage as Msg,
	draftOfPolicy,
	EvaluateEscalationPolicy,
	SaveEscalationPolicy,
} from "./AutomationTab"
import * as fx from "./fixture-automation"
import {
	ErrorNotifications,
	ErrorNotificationsMessage as Notif,
	SaveErrorNotificationPolicy,
} from "./ErrorNotifications"
import { GroupingRules, GroupingRulesMessage as Rules, SaveGroupingRules } from "./GroupingRules"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])

const STORED = new GroupingConfigDocument({
	rules: [
		new OrgGroupingRule({ id: "rule-1", kind: "merge", message: "*timeout*" }),
		new OrgGroupingRule({ id: "rule-3", kind: "library-frames", frame: "*pool*" }),
	],
	updatedAt: null,
})

const rules = (grants = ADMIN, stored = STORED) =>
	Effect.gen(function* () {
		const s = yield* Story.make(GroupingRules, { orgId: "org_parity", grants, isKnownMember: true })
		s.loaded("rules", stored)
		return s
	})

const tab = (grants = ADMIN) =>
	Effect.gen(function* () {
		const s = yield* Story.make(AutomationTab, {
			orgId: "org_parity",
			grants,
			nowMs: Date.UTC(2026, 10, 20, 12),
			timeZone: "UTC",
			isKnownMember: true,
		})
		s.loaded("policy", fx.escalationPolicy())
		s.loaded("attempts", fx.escalationAttempts())
		s.loaded("destinations", fx.escalationDestinations())
		return s
	})

it("Grouping rules", async () => {
	// a new rule takes an id no earlier save can hold, and the save sends only filled fields the kind reads
	await run(
		Effect.gen(function* () {
			const s = yield* rules()
			s.send(Rules.ClickedAddRule())
			s.send(
				Rules.ChangedRuleField({
					id: "rule-0-1",
					field: "exceptionType",
					value: "  ECONNRESET ",
				}),
			)
			s.send(
				Rules.ChangedRuleField({
					id: "rule-3",
					field: "message",
					value: "  scoped to timeouts ",
				}),
			)
			// A title on a frame rule is not a field it reads, so the save leaves it out.
			s.send(Rules.ChangedRuleField({ id: "rule-3", field: "title", value: "Pool timeouts" }))
			s.send(Rules.ClickedSaveRules()).expectExact(SaveGroupingRules)
			const args = argsOf(s)
			expect(args).toMatchObject({ expectedUpdatedAt: null })
			const sent = Schema.is(Schema.Struct({ config: GroupingConfig }))(args) ? args.config.rules : []
			expect(Arr.map(sent, (rule) => rule.id)).toEqual(["rule-1", "rule-3", "rule-0-1"])
			expect(sent[2]).toEqual(
				new OrgGroupingRule({ id: "rule-0-1", kind: "merge", exceptionType: "ECONNRESET" }),
			)
			expect(sent[1]?.message).toBe("scoped to timeouts")
			expect(sent[1]?.title).toBeUndefined()
			expect(s.model.isSaving).toBe(true)
			s.resolve(
				SaveGroupingRules,
				Rules.RefusedSave({ refusal: { message: "Try again", problems: [] } }),
			)
		}),
	)

	// a member reads the rules but cannot edit, add or save them
	await run(
		Effect.gen(function* () {
			const s = yield* rules(MEMBER)
			s.send(Rules.ClickedAddRule()).expectNone()
			s.send(Rules.ChangedRuleField({ id: "rule-1", field: "message", value: "x" })).expectNone()
			s.send(Rules.ClickedSaveRules()).expectNone()
			expect(s.model.edits).toBeNull()
		}),
	)
})

describe("Escalation policy", () => {
	it("an edit is saved, and the simulator waits for the save", async () => {
		await run(
			Effect.gen(function* () {
				const s = yield* tab()
				s.send(Msg.ToggledEnabled())
				s.send(Msg.ClickedEvaluate()).expectNone()
				s.send(Msg.ClickedSavePolicy()).expectExact(SaveEscalationPolicy)
				expect(argsOf(s)).toMatchObject({ request: { enabled: false } })
				s.resolve(SaveEscalationPolicy, Msg.SavedPolicy({ policy: fx.escalationPolicy(false) }))
				s.resolve(ShowToast, Component.noop)
				expect(s.model.edits).toBeNull()
				s.send(Msg.ClickedEvaluate()).expectExact(EvaluateEscalationPolicy)
				expect(argsOf(s)).toMatchObject({
					request: { severity: "high", source: "ai", confidence: "high" },
				})
				s.resolve(
					EvaluateEscalationPolicy,
					Msg.Evaluated({
						draft: draftOfPolicy(fx.escalationPolicy(false)),
						decision: fx.escalationDecision(),
					}),
				)
				expect(s.model.evaluated?.decision.outcome).toBe("route")
			}),
		)

		// a manual decision is evaluated without a confidence
		await run(
			Effect.gen(function* () {
				const s = yield* tab()
				s.send(Msg.ChangedSource({ value: "manual" }))
				s.send(Msg.PickedSeverity({ value: "critical" }))
				s.send(Msg.ClickedEvaluate()).expectExact(EvaluateEscalationPolicy)
				expect(argsOf(s)).toMatchObject({ request: { severity: "critical", source: "manual" } })
				expect(argsOf(s)).not.toMatchObject({ request: { confidence: "high" } })
				s.resolve(EvaluateEscalationPolicy, Msg.FailedEvaluate({ error: "down" }))
				expect(argsOf(s)).toMatchObject({ type: "error", title: "Policy evaluation failed" })
				s.resolve(ShowToast, Component.noop)
			}),
		)
	})

	it("changes the policy and the rules only with `error_policy:manage`", async () => {
		for (const [_name, grants] of [
			["an admin", ADMIN],
			["a member", MEMBER],
			[
				"a custom role with error_policy:manage",
				[...Policy.grantsOf(["org:analyst"]), "error_policy:manage"] as const,
			],
		] as const) {
			await run(
				Effect.gen(function* () {
					const s = yield* tab(grants)
					s.send(Msg.ToggledEnabled())
					expect(s.model.edits !== null, String(_name)).toBe(
						Policy.can(grants, "error_policy:manage"),
					)
					s.send(Msg.ClickedSavePolicy())
					expect(s.model.isSaving, String(_name)).toBe(Policy.can(grants, "error_policy:manage"))
					if (s.model.isSaving) {
						s.resolve(SaveEscalationPolicy, Msg.FailedSavePolicy({ error: "down" }))
						s.resolve(ShowToast, Component.noop)
					}
				}),
			)
		}
	})
})

describe("Error tracking notifications", () => {
	const notifications = (grants = ADMIN) =>
		Effect.gen(function* () {
			const s = yield* Story.make(ErrorNotifications, {
				orgId: "org_parity",
				grants,
				isKnownMember: true,
			})
			s.loaded("policy", fx.errorNotificationPolicy())
			s.loaded("destinations", fx.escalationDestinations())
			return s
		})

	it("edits environment routing rules and saves normalized environmentRoutes", async () => {
		await run(
			Effect.gen(function* () {
				const s = yield* notifications()
				const destinations = fx.escalationDestinations()
				const firstDest = destinations[0]?.id ?? ""
				s.send(Notif.ClickedAddRoute())
				s.send(Notif.ChangedRouteEnvironments({ id: "route-3", value: " staging , STAGING " }))
				s.send(Notif.ToggledRouteDestination({ id: "route-3", destinationId: firstDest }))
				s.send(Notif.ClickedSave()).expectExact(SaveErrorNotificationPolicy)
				expect(argsOf(s)).toMatchObject({
					request: {
						enabled: true,
						environmentRoutes: [
							{ environments: ["qa"] },
							{ environments: ["uat", "prod"] },
							{ environments: ["staging"], destinationIds: [firstDest] },
						],
					},
				})
				s.resolve(SaveErrorNotificationPolicy, Notif.Saved({ policy: fx.errorNotificationPolicy() }))
				s.resolve(ShowToast, Component.noop)
				expect(s.model.edits).toBeNull()
			}),
		)

		// rejects saving an environment route with no environment names and flags the offending route
		await run(
			Effect.gen(function* () {
				const s = yield* notifications()
				s.send(Notif.ClickedAddRoute())
				s.send(Notif.ClickedSave()).expectNone()
				expect(s.model.validationError).toContain("needs at least one environment name")
				expect(s.model.validationRouteId).toBe("route-3")
			}),
		)

		// keeps saved routes and defaults visible and removable when no alert destinations exist
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ErrorNotifications, {
						orgId: "org_parity",
						grants: ADMIN,
						isKnownMember: true,
					})
					s.loaded("policy", fx.errorNotificationPolicy())
					s.loaded("destinations", [])
					s.expect(Locator.text("Environment routing rules")).toExist()
					s.expect(HtmlLocator.role("button", { name: "Remove environment route qa" })).toExist()
					s.expect(HtmlLocator.role("button", { name: "Clear saved defaults" })).toExist()
					s.click(HtmlLocator.role("button", { name: "Remove environment route qa" }))
					s.expect(HtmlLocator.role("button", { name: "Remove environment route qa" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// forbids a member without error_policy:manage from editing or saving
		await run(
			Effect.gen(function* () {
				const s = yield* notifications(MEMBER)
				s.send(Notif.ToggledRegression()).expectNone()
				s.send(Notif.ClickedAddRoute()).expectNone()
				s.send(Notif.ClickedSave()).expectNone()
				expect(s.model.edits).toBeNull()
			}),
		)

		// edits and saves environment and service scoping filters normalized and deduplicated
		await run(
			Effect.gen(function* () {
				const s = yield* notifications()
				s.send(Notif.ChangedEnvironments({ value: " production , PRODUCTION " }))
				s.send(Notif.ChangedExcludeEnvironments({ value: " qa , preview-* , QA " }))
				s.send(Notif.ChangedServiceNames({ value: " checkout-api , payments " }))
				s.send(Notif.ChangedExcludeServiceNames({ value: " noisy-worker , cron-* " }))
				s.send(Notif.ClickedSave()).expectExact(SaveErrorNotificationPolicy)
				expect(argsOf(s)).toMatchObject({
					request: {
						environments: ["production"],
						excludeEnvironments: ["qa", "preview-*"],
						serviceNames: ["checkout-api", "payments"],
						excludeServiceNames: ["noisy-worker", "cron-*"],
					},
				})
				s.resolve(SaveErrorNotificationPolicy, Notif.Saved({ policy: fx.errorNotificationPolicy() }))
				s.resolve(ShowToast, Component.noop)
				expect(s.model.edits).toBeNull()
			}),
		)

		// flags the offending scope field when an entry exceeds the max pattern length
		await run(
			Effect.gen(function* () {
				const s = yield* notifications()
				s.send(Notif.ChangedExcludeEnvironments({ value: Str.repeat(129)("a") }))
				s.send(Notif.ClickedSave()).expectNone()
				expect(s.model.validationError).toContain("Exclude environments")
				expect(s.model.validationField).toBe("excludeEnvironments")
			}),
		)

		// preserves literal commas in untouched scope patterns on unrelated edits and round-trips escaped commas when edited
		await run(
			Effect.gen(function* () {
				const withComma = new ErrorNotificationPolicyDocument({
					...fx.errorNotificationPolicy(),
					environments: ["prod,canary"],
				})
				const s = yield* Story.make(ErrorNotifications, {
					orgId: "org_parity",
					grants: ADMIN,
					isKnownMember: true,
				})
				s.loaded("policy", withComma)
				s.loaded("destinations", fx.escalationDestinations())
				// Unrelated edit: omits untouched scope arrays so saved literal commas are never rewritten
				s.send(Notif.ChangedSeverity({ value: "critical" }))
				s.send(Notif.ClickedSave()).expectExact(SaveErrorNotificationPolicy)
				const unrelatedArgs = argsOf(s)
				expect(unrelatedArgs).toMatchObject({ request: { severity: "critical" } })
				expect(unrelatedArgs).not.toMatchObject({ request: { environments: expect.anything() } })
				expect(unrelatedArgs).not.toMatchObject({
					request: { excludeEnvironments: expect.anything() },
				})
				expect(unrelatedArgs).not.toMatchObject({ request: { serviceNames: expect.anything() } })
				expect(unrelatedArgs).not.toMatchObject({
					request: { excludeServiceNames: expect.anything() },
				})
				s.resolve(SaveErrorNotificationPolicy, Notif.Saved({ policy: withComma }))
				s.resolve(ShowToast, Component.noop)

				// Editing the escaped value preserves the literal comma when appending another pattern
				s.send(Notif.ChangedEnvironments({ value: "prod\\,canary, staging" }))
				s.send(Notif.ChangedServiceNames({ value: "team\\worker, a\\\\b" }))
				s.send(Notif.ClickedSave()).expectExact(SaveErrorNotificationPolicy)
				expect(argsOf(s)).toMatchObject({
					request: {
						environments: ["prod,canary", "staging"],
						serviceNames: ["team\\worker", "a\\b"],
					},
				})
				s.resolve(SaveErrorNotificationPolicy, Notif.Saved({ policy: withComma }))
				s.resolve(ShowToast, Component.noop)
			}),
		)

		// renders the environment & service scope inputs in the form
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ErrorNotifications, {
						orgId: "org_parity",
						grants: ADMIN,
						isKnownMember: true,
					})
					s.loaded("policy", fx.errorNotificationPolicy())
					s.loaded("destinations", fx.escalationDestinations())
					s.expect(Locator.text("Environment & service scope")).toExist()
					s.expect(HtmlLocator.role("textbox", { name: "Only environments" })).toExist()
					s.expect(HtmlLocator.role("textbox", { name: "Exclude environments" })).toExist()
					s.expect(HtmlLocator.role("textbox", { name: "Only services" })).toExist()
					s.expect(HtmlLocator.role("textbox", { name: "Exclude services" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

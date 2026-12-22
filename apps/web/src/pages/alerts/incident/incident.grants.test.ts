// Acknowledging and resolving need `incidents:respond`, starting an investigation
// `investigations:run`, silencing `alerts:manage`, and the audit log link `audit_log:read`.
import { AlertRulePreviewResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { DateTime, Effect, type Scope } from "effect"
import { expect, it } from "vitest"
import { incidentRow, NOW, ORG, ruleRow } from "../../../kit/alert-test-rows"
import { smartAlertsRows } from "../../../lab/smart-alerts-fixture"
import { AppRoute, hrefOf } from "../../../route"
import { incidentChecks, incidentInvestigation, incidentPreview } from "./fixture-wire"
import { incidentFixtureProps, incidentSeed } from "./fixtures"
import { IncidentPageNoDeps } from "./IncidentPage"
import { ADMIN, ANALYST, ENGINEER, MEMBER } from "./states"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const rows = <A>(value: ReadonlyArray<A>) => ({ _tag: "Rows" as const, rows: value })

type Fixture = Readonly<{
	grants: ReadonlyArray<Policy.Permission>
	row?: Parameters<typeof incidentRow>[0]
	rule?: Parameters<typeof ruleRow>[1]
	hasRules?: boolean
	hasInvestigation?: boolean
}>

/** The open incident and its rule, with the session and every read it starts answered. */
const loaded = (fixture: Fixture) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(IncidentPageNoDeps, incidentFixtureProps(ORG, {}))
		const common = {
			incidents: rows([incidentRow(fixture.row)]),
			states: [],
			grants: fixture.grants,
			chartRuntime: {},
			themeColors: {},
			silences: [],
			deliveries: [],
			escalation: null,
			activity: [],
			investigation: fixture.hasInvestigation === true ? incidentInvestigation() : null,
		}
		const isAudit = fixture.rule?.signal_type === "audit"
		if (fixture.hasRules === false) s.given(incidentSeed({}, NOW), common).keepPending("rules")
		else if (isAudit)
			s.given(incidentSeed({}, NOW), { ...common, rules: rows([ruleRow(2, fixture.rule)]) })
		else
			s.given(incidentSeed({}, NOW), {
				...common,
				rules: rows([ruleRow(2, fixture.rule)]),
				// Nothing to plot, so no chart mounts: these checks are about the header.
				checks: { ...incidentChecks(), points: [] },
				preview: new AlertRulePreviewResponse({ ...incidentPreview(), series: [] }),
			})
		return s
	})

const ACKNOWLEDGED = {
	acknowledged_at: DateTime.formatIso(DateTime.makeUnsafe(NOW - 60_000)),
	acknowledged_by_name: "Dana Kim",
	acknowledged_via: "slack",
}
const denied = (permission: Policy.Permission) =>
	HtmlLocator.role("group", { name: Policy.denialFor(permission).message })

it("keeps what Maple AI Alerts found on an incident after the org's plan ended", async () => {
	const props = incidentFixtureProps(ORG, {})
	await expect(
		scene(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(IncidentPageNoDeps, {
					...props,
					context: { ...props.context, hasSmartAlerts: false, canReadSmartAlerts: true },
				})
				s.given(incidentSeed({}, NOW), {
					incidents: rows([
						incidentRow({
							signal_type: "smart_alert",
							rule_name: "Maple AI Alerts",
							group_key: "checkout-api",
							group_label: "checkout-api",
							labels_json: { service: "checkout-api", reason: "severe_errors" },
						}),
					]),
					rules: rows([ruleRow(2, { signal_type: "smart_alert", name: "Maple AI Alerts" })]),
					states: [],
					grants: ADMIN,
					chartRuntime: {},
					themeColors: {},
					silences: [],
					deliveries: [],
					escalation: null,
					activity: [],
					investigation: null,
					smartAlertDecisions: smartAlertsRows().slice(0, 1),
				})
				s.expect(Locator.text("Maple AI diagnosis · checkout-api")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("alert incident grants", async () => {
	// an analyst sees Acknowledge, Resolve, Silence and Investigate locked with who can use them
	await expect(
		scene(
			Effect.gen(function* () {
				const s = yield* loaded({ grants: ANALYST })
				s.expect(HtmlLocator.role("button", { name: "Acknowledge" })).toBeDisabled()
				s.expect(HtmlLocator.role("button", { name: "Resolve" })).toBeDisabled()
				s.expect(denied("incidents:respond")).toExist()
				s.expect(HtmlLocator.role("button", { name: "Investigate" })).toBeDisabled()
				s.expect(denied("investigations:run")).toExist()
				s.expect(HtmlLocator.role("button", { name: "Silence" })).toBeDisabled()
				s.expect(denied("alerts:manage")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a member acknowledges and investigates, but Silence stays locked
	await expect(
		scene(
			Effect.gen(function* () {
				const s = yield* loaded({ grants: MEMBER })
				s.expect(HtmlLocator.role("button", { name: "Acknowledge" })).toBeDisabled(false)
				s.expect(HtmlLocator.role("button", { name: "Investigate" })).toBeDisabled(false)
				s.expect(HtmlLocator.role("button", { name: "Silence" })).toBeDisabled()
				s.expect(denied("alerts:manage")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// an engineer may silence once the rule is known
	await expect(
		scene(
			Effect.gen(function* () {
				const s = yield* loaded({ grants: ENGINEER })
				s.expect(HtmlLocator.role("button", { name: "Silence" })).toBeDisabled(false)
				const early = yield* loaded({ grants: ENGINEER, hasRules: false })
				early.expect(HtmlLocator.role("button", { name: "Silence" })).toBeDisabled()
			}),
		),
	).resolves.toBeUndefined()

	// an analyst reads who acknowledged it and sees Unacknowledge locked; a member can use it
	await expect(
		scene(
			Effect.gen(function* () {
				const s = yield* loaded({ grants: ANALYST, row: ACKNOWLEDGED })
				s.expect(Locator.text("Acknowledged by Dana Kim at")).toExist()
				s.expect(HtmlLocator.role("button", { name: "Unacknowledge" })).toBeDisabled()
				const member = yield* loaded({ grants: MEMBER, row: ACKNOWLEDGED })
				member.expect(HtmlLocator.role("button", { name: "Unacknowledge" })).toBeDisabled(false)
			}),
		),
	).resolves.toBeUndefined()

	// an analyst can still open an investigation that already ran
	await expect(
		scene(
			Effect.gen(function* () {
				const s = yield* loaded({ grants: ANALYST, hasInvestigation: true })
				s.expect(HtmlLocator.role("link", { name: "Open investigation" })).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// an audit detection links the audit log for an admin only
	const audit = {
		row: { rule_name: "Members added", signal_type: "audit", group_key: "__total__" },
		rule: { signal_type: "audit", name: "Members added" },
	} as const
	await expect(
		scene(
			Effect.gen(function* () {
				const admin = yield* loaded({ grants: ADMIN, ...audit })
				admin
					.expect(HtmlLocator.role("link", { name: "Open audit log" }))
					.toHaveAttribute("href", hrefOf(AppRoute.SecurityAuditLog({ search: {} })))
				const member = yield* loaded({ grants: MEMBER, ...audit })
				member.expect(HtmlLocator.role("link", { name: "Open audit log" })).toBeAbsent()
				member.expect(Locator.text("your role can't open it")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

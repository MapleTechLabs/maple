// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { DashboardWidgetSchema } from "@maple/domain/http"
import { V2DashboardTemplatePreview } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Effect, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { READER } from "../list-states"
import { ENGINEER, METRICS, TEMPLATES, TEMPLATES_NOW } from "../templates-states"
import { entryModel, type TemplatesModel } from "./def"
import { templatesFixtureProps } from "./fixtures"
import { planPreviewGates, TemplatesPageNoDeps } from "./TemplatesPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const { role } = HtmlLocator
const DENIAL = Policy.denialFor("dashboards:edit").message

const MODEL: TemplatesModel = {
	...entryModel({ template: "service-health" }),
	nowMs: TEMPLATES_NOW,
	armingFor: "service-health",
}

/** The gallery with Service Health selected, read by a viewer holding `grants`, on `isBelowLg`. */
const over = (grants: ReadonlyArray<Policy.Permission>, isBelowLg = false) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(
			TemplatesPageNoDeps,
			templatesFixtureProps("org_scene", { template: "service-health", isBelowLg }),
		)
		s.given(MODEL, { templates: TEMPLATES, metrics: METRICS, grants })
		s.keepPending("themeColors").keepPending("chartRuntime")
		return s
	})

describe("dashboard templates view", () => {
	it.each([
		["a reader (telemetry:read only)", READER, false],
		["org:member", Policy.grantsOf(["org:member"]), true],
		["org:engineer", ENGINEER, true],
	] as const)("%s: Create dashboard follows dashboards:edit", (_, grants, canEdit) =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* over(grants)
					s.expect(role("group", { name: DENIAL }))[canEdit ? "toBeAbsent" : "toExist"]()
					if (!canEdit) s.expect(role("button", { name: "Create dashboard" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined(),
	)

	it("below lg the selected template's panel opens in a sheet", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* over(ENGINEER, true)
					s.expect(role("dialog", { name: "Service Health" })).toExist()
					s.expect(role("button", { name: "Create dashboard" })).toExist()
				}),
			),
		).resolves.toBeUndefined())
})

const preview = Schema.decodeUnknownSync(Schema.toType(V2DashboardTemplatePreview))({
	object: "dashboard_template_preview",
	name: "Google Cloud",
	timeRange: { type: "relative", value: "6h" },
	widgets: [],
	variables: [{ name: "project", type: "textbox", defaultValue: "acme-prod" }],
})

describe("template preview variables", () => {
	it("preview tiles query with each variable's default, never the literal `$project`", () => {
		const widget = {
			id: "spans",
			visualization: "chart",
			dataSource: {
				kind: "query",
				resultShape: "timeseries",
				queries: [
					{
						id: "q",
						name: "Spans",
						dataSource: "traces",
						aggregation: "count",
						whereClause: 'resource.cloud.account.id = "$project"',
						addOns: {
							groupBy: false,
							having: false,
							orderBy: false,
							limit: false,
							legend: false,
						},
						groupBy: [],
					},
				],
			},
			display: { title: "Spans in $project" },
			layout: { x: 0, y: 0, w: 6, h: 4 },
		}
		const gates = planPreviewGates(
			{ orgId: "org_acme", timeZone: "UTC", nowMs: TEMPLATES_NOW },
			preview,
			Schema.decodeUnknownSync(Schema.Array(DashboardWidgetSchema))([widget]),
		)
		const sent = JSON.stringify(gates)
		expect(sent).toContain("acme-prod")
		expect(sent).not.toContain("$project")
	})
})

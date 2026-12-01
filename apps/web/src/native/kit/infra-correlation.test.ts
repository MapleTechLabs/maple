// @effect-diagnostics experimentalApiUsage:off
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { parityDifference } from "@maple/views/parity/render"
import { Array as Arr, Effect, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { getActiveInfraCorrelations } from "../../page/kit/infra-correlation/correlations"
import { correlationHeader, noCorrelation } from "../../page/kit/infra-correlation/view"
import { InfraCorrelationEmpty, InfraCorrelationHeader, InfraCorrelationSection } from "./InfraCorrelation"

const POD = {
	"k8s.pod.name": "payment-svc-7f9c-p0",
	"k8s.namespace.name": "shop",
	"k8s.node.name": "ip-10-0-12-84",
}
const CONTAINER = { "container.name": "checkout", "host.name": "web-1" }
const HOST = { "host.name": "web-1" }
const BARE_POD = { "k8s.pod.name": "worker-0" }

const correlationsOf = (attributes: Readonly<Record<string, string>>) =>
	getActiveInfraCorrelations({ ...attributes })

describe("infra correlation parity", () => {
	it("each kind's header: pod with namespace, node, container with host, host, pod alone", async () => {
		const all = Arr.flatMap([POD, CONTAINER, HOST, BARE_POD], correlationsOf)
		expect(Arr.map(all, (correlation) => correlation.kind)).toEqual(
			expect.arrayContaining(["pod", "node", "container", "host"]),
		)
		for (const correlation of all) {
			expect(
				await parityDifference(
					(h) => correlationHeader(h, correlation),
					(h) => InfraCorrelationHeader(h, correlation),
				),
			).toBeNull()
		}
	})

	it("the empty state", async () => {
		expect(await parityDifference(noCorrelation, InfraCorrelationEmpty)).toBeNull()
	})

	it("a section is its header above the charts it is handed", async () => {
		for (const correlation of correlationsOf(POD)) {
			expect(
				await parityDifference(
					(h) =>
						h.section(
							[h.Class("space-y-2")],
							[correlationHeader(h, correlation), h.div([], ["charts"])],
						),
					(h) => InfraCorrelationSection(h, correlation, h.div.children("charts")),
				),
			).toBeNull()
		}
	})
})

/** The panel's frame for a record: its sections, or the empty state. */
const Panel = Html.component({
	name: "InfraCorrelationPanel",
	props: Schema.Struct({ attributes: Schema.Record(Schema.String, Schema.String) }),
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => {
		const correlations = correlationsOf(h.props.attributes)
		return correlations.length === 0
			? InfraCorrelationEmpty(h)
			: h.div.children(
					Arr.map(correlations, (correlation) => InfraCorrelationSection(h, correlation, h.div)),
				)
	},
})

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

describe("infra correlation panel", () => {
	it("each group links to its infra page", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Panel, { attributes: POD })
				const links = HtmlLocator.role("link", { name: "View in Infrastructure" })
				s.expect(Locator.text("Pod"))
					.toExist()
					.expect(Locator.text("Node"))
					.toExist()
					.expect(links)
					.toHaveCount(2)
					.expect(Locator.text("payment-svc-7f9c-p0"))
					.toExist()
			}),
		))

	it("a record with no infra identity explains which attributes link it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Panel, { attributes: { "service.name": "checkout" } })
				s.expect(Locator.text("No Kubernetes, container, or host metadata on this record"))
					.toExist()
					.expect(HtmlLocator.role("link", { name: "Read the docs" }))
					.toExist()
			}),
		))
})

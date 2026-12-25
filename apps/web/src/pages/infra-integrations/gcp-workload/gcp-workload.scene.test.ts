import { MirrorTooltipBody, MountChart } from "@maple/views/kit/charts/ChartMounts"
import { LINKED_ZOOM_CLASS, MountLinkedZoom } from "@maple/views/kit/charts/LinkedCursor"
import { Effect } from "effect"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { expect, it } from "vitest"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { link, run, text } from "../../../testing/scene-helpers"
import { GCP_INFRA_CHARTS } from "../model/gcp/charts"
import { NOW } from "./fixture-data"
import { WorkloadPageNoDeps } from "./WorkloadPage"

const EXPLORER = link(/in the metrics explorer$/)
const HINT = text("each opens in the metrics explorer")
const STRIPS = Locator.className("block")
const ZOOM = Locator.className(LINKED_ZOOM_CLASS)

/** A GKE container's page with one point no chart reads: only the restart counter draws, at zero. */
const drawn = (name: string) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(WorkloadPageNoDeps, {
			service: "gke",
			name,
			search: { project: "acme-prod" },
			context: fixtureNativeContext({ orgId: "org_acme", timeZone: "UTC" }),
			media: DESKTOP_MEDIA,
		})
		s.loaded("chartRuntime", {})
		s.loaded("themeColors", {})
		s.loaded("window", {
			window: { startTime: "2026-10-23 06:00:00", endTime: "2026-10-23 12:00:00" },
			nowMs: NOW,
			locale: "en-US",
		})
		s.keepPending("resource").keepPending("overview").keepPending("nodes")
		s.loaded("timeseries", [
			{ bucket: "2026-10-23T11:00:00.000Z", metric: "undrawn", label: "", total: 1, samples: 1 },
		])
		s.expectMount(Locator.and(ZOOM, STRIPS), MountLinkedZoom({ timeZone: "UTC" }))
		s.expectMount(Locator.and(ZOOM, Locator.not(STRIPS)), MountLinkedZoom({ timeZone: "UTC" }))
		s.expectMount(
			MountChart({
				chartId: "gcp-chart-Restarts",
				ariaLabel: "Utilization",
				renderer: "canvas",
				reportPlot: false,
			}),
		)
		s.expectMount(MirrorTooltipBody())
		return s
	})

it("the charts say they open in the explorer only when they do", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn("checkout")
				s.expect(HINT).toHaveCount(1)
				s.expect(EXPLORER).toHaveCount(GCP_INFRA_CHARTS.gke.length)
			}),
		),
	).resolves.toBeUndefined()

	// no filter can hold both quote kinds
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn(`it's "on"`)
				s.expect(text("All charts")).toHaveCount(1)
				s.expect(HINT).toHaveCount(0)
				s.expect(EXPLORER).toHaveCount(0)
			}),
		),
	).resolves.toBeUndefined()
})

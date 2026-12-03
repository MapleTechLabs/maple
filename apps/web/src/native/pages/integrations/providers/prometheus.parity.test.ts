// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state of the Prometheus/WarpStream card held to the baseline the Foldkit card drew
// (`__parity__/prometheus-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { prometheusLayer, prometheusProps, seededPrometheusCard } from "./prometheus-fixtures"
import { PROMETHEUS_STATES } from "./prometheus-states"

describe("Prometheus card parity", () => {
	it.each(PROMETHEUS_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(seededPrometheusCard(c), prometheusProps(c), prometheusLayer(c))
		await expect(html).toMatchFileSnapshot(`__parity__/prometheus-${name}.html`)
	})
})

// Baselines: the Foldkit Prometheus/WarpStream card's HTML per state (the card under the header, its
// dialogs included), written while it still renders. The card draws several siblings; an Effect UI view
// has one root, so the native card holds them in a `display: contents` div, and each baseline wraps
// them in the same div (intended: a framework limit, no layout change).
import { ScrapeTargetId } from "@maple/domain/http"
import { foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import { Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { PrometheusMessage } from "../../../../page/integrations/prometheus"
import { Message } from "../../../../page/integrations/message"
import type { Model } from "../../../../page/integrations/model"
import { cardView } from "../../../../page/integrations/view"
import { foldkitModelOf, sendAll } from "../detail/foldkit-model"
import { PROMETHEUS_STATES, type PrometheusCase } from "./prometheus-states"

const prom = (message: PrometheusMessage) => Message.GotPrometheusMessage({ message })
const idOf = Schema.decodeSync(ScrapeTargetId)

const beforeChecks = (c: PrometheusCase): ReadonlyArray<Message> => [
	...(c.selected === undefined ? [] : [prom(PrometheusMessage.ClickedTarget({ id: idOf(c.selected) }))]),
	...(c.toggling === undefined
		? []
		: [prom(PrometheusMessage.ClickedToggleTarget({ id: idOf(c.toggling) }))]),
	...(c.probing === undefined ? [] : [prom(PrometheusMessage.ClickedProbe({ id: idOf(c.probing) }))]),
	...(c.edit === undefined ? [] : [prom(PrometheusMessage.ClickedEditTarget({ id: idOf(c.edit) }))]),
	...(c.saving === true ? [prom(PrometheusMessage.SubmittedTargetForm())] : []),
	...(c.deleting === undefined
		? []
		: [prom(PrometheusMessage.ClickedDeleteTarget({ id: idOf(c.deleting.id) }))]),
	...(c.deleting?.pending === true ? [prom(PrometheusMessage.ConfirmedTargetDelete())] : []),
]

/** The checks' answer, under the key the card's read went out with. */
const checksAnswer = (model: Model, c: PrometheusCase): ReadonlyArray<Message> =>
	c.checks === undefined
		? []
		: [
				prom(
					PrometheusMessage.CompletedFetchChecks({
						key: model.prometheusCard.checks.key ?? "",
						result: "ok" in c.checks ? Result.succeed(c.checks.ok) : Result.fail(c.checks.failed),
					}),
				),
			]

/** Dialogs settled open, as the kit's dialog baselines draw them (no opening transition frame). */
const settled = (model: Model, c: PrometheusCase): Model => ({
	...model,
	prometheusCard: {
		...model.prometheusCard,
		formDialog:
			c.edit === undefined
				? model.prometheusCard.formDialog
				: FoldkitDialog.init("scrape-target-form", "dialog", { isOpen: true }),
		deleteDialog:
			c.deleting === undefined
				? model.prometheusCard.deleteDialog
				: FoldkitDialog.init("scrape-target-delete", "alert-dialog", { isOpen: true }),
	},
})

const prometheusFoldkitModelOf = (c: PrometheusCase): Model => {
	const entered = foldkitModelOf({
		integration: c.integration ?? "prometheus",
		statuses: c.status === undefined ? {} : { scrapeTargets: c.status },
		...(c.grants !== undefined && { grants: c.grants }),
	})
	const acted = sendAll(entered, beforeChecks(c))
	return settled(sendAll(acted, checksAnswer(acted, c)), c)
}

describe("Prometheus card baselines", () => {
	it.each(PROMETHEUS_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml<Message>((h) =>
			h.div(
				[h.Class("contents")],
				cardView(
					h,
					prometheusFoldkitModelOf(c),
					c.integration ?? "prometheus",
					"UTC",
					c.focusId ?? null,
				),
			),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/prometheus-${name}.html`)
	})
})

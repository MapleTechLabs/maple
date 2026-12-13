// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Prometheus and WarpStream's Go live step and the flow's step switch (Effect UI). */
import type { Html } from "effect/ui/html"
import type { V2ScrapeTarget, V2ScrapeTargetCheck } from "@maple/domain/http/v2"
import { formatDuration, formatNumber } from "@maple/ui/lib/format"
import { Number as Num, Array as Arr } from "effect"
import { FlowColumns } from "../../../kit/ConnectFlow"
import { type CheckRow, LiveChecklist } from "../../../kit/LiveChecklist"
import { RelativeTime } from "../../../kit/RelativeTime"
import type { FlowStage } from "../../sources/connect/flow"
import { flowTargetOf, probeStateOf, type ScrapeIntegration, scrapeLiveHealth } from "./prometheus-flow"
import { ChooseStep, ConnectStep, ShowsUpRail } from "./prometheus-flow-steps"
import { hostnameOf, type PrometheusCardMessage as Msg, type PrometheusCardModel } from "./prometheus-model"

type H = Html.H<Msg>

type Clock = Readonly<{ nowMs: number; timeZone: string }>

const liveRows = (
	h: H,
	model: PrometheusCardModel,
	target: V2ScrapeTarget,
	latest: V2ScrapeTargetCheck | null,
	clock: Clock,
): ReadonlyArray<CheckRow<Msg>> => {
	const probe = probeStateOf(model, target)
	const host = hostnameOf(target.url)
	const at = (value: string) => RelativeTime(h, { value, nowMs: clock.nowMs, timeZone: clock.timeZone })
	return [
		probe._tag === "Failed"
			? { state: "failed", title: "Access failed", detail: probe.error }
			: probe._tag === "Ok"
				? {
						state: "done",
						title: "Access works",
						detail:
							target.auth_type === "none"
								? `${host} answered`
								: `${host} answered with your credentials`,
					}
				: { state: "working", title: "Checking access", detail: host },
		target.enabled
			? {
					state: "done",
					title: "Scrape scheduled",
					detail: `Every ${target.scrape_interval_seconds} s, as service ${target.service_name ?? target.name}`,
				}
			: {
					state: "failed",
					title: "Scraping is off",
					detail: "This target is disabled. Turn it on from the source page.",
				},
		latest === null
			? {
					state: "waiting",
					title: "First data: metrics",
					detail: `The first scheduled scrape runs within ${target.scrape_interval_seconds} s`,
				}
			: latest.success
				? {
						state: "done",
						title: "First data: metrics",
						detail: Arr.join(
							[
								latest.samples_scraped === null
									? "Last scrape stored"
									: `Last scrape read ${formatNumber(latest.samples_scraped)} samples`,
								latest.duration_seconds === null
									? ""
									: ` in ${formatDuration(Num.multiply(latest.duration_seconds, 1000))}`,
							],
							"",
						),
						meta: at(latest.timestamp),
					}
				: {
						state: "failed",
						title: "Last scrape failed",
						detail: latest.message ?? "The scheduled scrape failed.",
						meta: at(latest.timestamp),
					},
	]
}

const LiveStep = (
	h: H,
	integration: ScrapeIntegration,
	model: PrometheusCardModel,
	targets: ReadonlyArray<V2ScrapeTarget>,
	latest: V2ScrapeTargetCheck | null,
	clock: Clock,
) => {
	const target = flowTargetOf(model, targets)
	return FlowColumns(
		h,
		[
			LiveChecklist(h, {
				saved: "Saved as a source. Safe to leave; scrapes keep running.",
				title:
					target === null
						? "Going live"
						: scrapeLiveHealth(target, latest) === "healthy"
							? `${target.name} is live`
							: `${target.name} is going live`,
				rows:
					target === null
						? [{ state: "waiting", title: "Waiting for the saved target" }]
						: liveRows(h, model, target, latest, clock),
			}),
		],
		ShowsUpRail(h, integration),
	)
}

export const PrometheusFlowView = (
	h: H,
	inputs: Readonly<{
		integration: ScrapeIntegration
		stage: FlowStage
		model: PrometheusCardModel
		targets: ReadonlyArray<V2ScrapeTarget>
		latest: V2ScrapeTargetCheck | null
		nowMs: number
		timeZone: string
	}>,
) =>
	inputs.stage === "live"
		? LiveStep(h, inputs.integration, inputs.model, inputs.targets, inputs.latest, {
				nowMs: inputs.nowMs,
				timeZone: inputs.timeZone,
			})
		: inputs.stage === "choose"
			? ChooseStep(h, inputs.integration, inputs.model, inputs.targets)
			: ConnectStep(h, inputs.integration, inputs.model, inputs.targets)

// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The lens's rail (Effect UI), as `page/infra/kubernetes/lens/rail-view`: the linked services, worst first. */
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE, formatPercent } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { LaneLink } from "@maple/views/kit/LaneLink"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { severityLevel } from "../kit/format"
import { BAR_VALUE_TONE } from "../../../kit/severity-tokens"
import type { TimeSearch } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import type { ServiceWorkload } from "../../../queries/kubernetes"
import { valueOf } from "../kit/results"
import { type RailService, railServices } from "./derive"

type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>

/** Nothing to show yet: still loading, or never asked. */
export const isInitial = <A>(result: Read<A>) => AsyncResult.isInitial(result)
/** Showing an answer while the next one loads. */
export const isRefreshing = <A>(result: Read<A>) => AsyncResult.isSuccess(result) && result.waiting

export type RailState = Readonly<{
	services: ReadonlyArray<RailService>
	unlinkedCount: number
	isLoading: boolean
	isWaiting: boolean
}>

/** The rail's rows and its loading flags from the names and workloads reads. */
export const railState = (
	names: Read<ReadonlyArray<string>>,
	workloads: Read<ReadonlyArray<ServiceWorkload>>,
) => {
	const services = railServices(valueOf(workloads) ?? [])
	return {
		services,
		unlinkedCount: AsyncResult.isSuccess(workloads)
			? Num.ReducerMax.combine(Num.subtract((valueOf(names) ?? []).length, services.length), 0)
			: 0,
		isLoading: isInitial(names) || isInitial(workloads),
		isWaiting: isRefreshing(names) || isRefreshing(workloads),
	} satisfies RailState
}

const RailRow = <M>(h: Html.H<M>, service: RailService, isActive: boolean, timeSearch: TimeSearch) => {
	const utilization = service.avgCpuLimitUtilization
	return LaneLink(h, {
		href: hrefOf(
			AppRoute.InfraKubernetesService({ serviceName: service.serviceName, search: timeSearch }),
		),
		isSelected: isActive,
		className: cn(
			"flex h-8 items-center gap-2.5 rounded-lg px-2",
			isActive ? "rounded-l-none" : "hover:bg-surface-sunken active:bg-surface-sunken",
		),
	})
		.key(service.serviceName)
		.children(
			ServiceLabel(h, {
				serviceName: service.serviceName,
				dot: "sm",
				size: "xs",
				tone: isActive ? "foreground" : "muted",
				className: "flex-1",
			}),
			h.span
				.class(
					cn(
						"w-[38px] shrink-0 text-right text-2xs tabular-nums",
						utilization === null ? undefined : BAR_VALUE_TONE[severityLevel(utilization)],
					),
				)
				.children(utilization === null ? EMPTY_VALUE : formatPercent(utilization)),
			h.span
				.class("w-[22px] shrink-0 text-right text-2xs tabular-nums text-muted-foreground")
				.children(String(service.podCount)),
		)
}

/** Why some services are missing from the rail, and the way around it. */
const Unlinked = <M>(h: Html.H<M>, count: number, timeSearch: TimeSearch) =>
	h.div.class("-mx-4 mt-auto space-y-1.5 border-t px-6 pb-1 pt-3.5").children(
		Typography(h, { size: "2xs", tone: "foreground", as: "div" }).children(
			String(count),
			" ",
			count === 1 ? "service" : "services",
			" not linked",
		),
		Typography(h, { size: "2xs", tone: "muted", as: "p", className: "leading-relaxed" }).children(
			"Their spans carry no workload identity, so the lens can't reach their pods.",
			" ",
			h.a
				.attrs({
					href: hrefOf(AppRoute.InfraKubernetesPods({ search: timeSearch })),
					class: typographyClass({
						tone: "primary",
						className: "hover:underline active:underline",
					}),
				})
				.children("Browse pods directly"),
			".",
		),
	)

/** The services with a Kubernetes workload, the picked one marked. */
export const LensRail = <M>(
	h: Html.H<M>,
	state: RailState,
	activeService: string | undefined,
	timeSearch: TimeSearch,
) =>
	h.div
		.attrs({
			class: cn("flex h-full flex-col gap-0.5", refreshingClass(state.isWaiting)),
			"aria-busy": state.isWaiting ? "true" : undefined,
		})
		.children(
			Eyebrow(h, { as: "div", className: "flex h-8 items-center px-2" }, ["Services on this cluster"]),
			...(state.isLoading
				? [SkeletonList(h, { rows: 6, rowClassName: "h-[22px]", className: "gap-1.5 px-2 pt-1" })]
				: state.services.length === 0
					? [
							h.p
								.class("px-2 text-2xs leading-relaxed text-muted-foreground")
								.children("No service resolves to a Kubernetes workload in this window"),
						]
					: Arr.map(state.services, (service) =>
							RailRow(h, service, service.serviceName === activeService, timeSearch),
						)),
			state.unlinkedCount > 0 ? Unlinked(h, state.unlinkedCount, timeSearch) : null,
		)

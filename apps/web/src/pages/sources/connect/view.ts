/** `/sources/new`'s view (Effect UI), as `page/sources/new/view` and `view-integration`. */
import type { Html } from "effect/ui/html"
import * as Policy from "@maple/domain/policy"
import type { V2Source } from "@maple/domain/http/v2"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { PageTitle } from "@maple/views/kit/PageLayout"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Array as Arr } from "effect"
import { denialReason } from "../../../kit/session-grants"
import { platformMeta } from "../model/kit/platforms"
import { sourceHref } from "../model/kit/shared"
import type { DataIntegration } from "../../../route/data-integrations"
import { AppRoute, hrefOf } from "../../../route"
import { DashboardPage } from "../../../kit/DashboardPage"
import { failureOf } from "../../../queries/result"
import { statusesOf } from "../../integrations/statuses"
import { ConnectFlowHost, ConnectFlowHostEvents } from "./ConnectFlowHost"
import {
	type ConnectProps,
	type ConnectQueries,
	grantsOrNull,
	integrationOf,
	isReceiving,
	platformOf,
	sourcesOf,
} from "./def"
import { canContinue } from "./flow"
import { FlowFooter } from "./FlowFooter"
import { type ConnectModel, ConnectMessage as Msg } from "./messages"
import { integrationMeta, PlatformPicker } from "./PickerView"
import { type FlowHost, PushStep } from "./PushStep"
import { Trail } from "./trail"
import { AsyncResult } from "effect/reactivity"

type H = Html.H<Msg>
const SOURCES_HREF = hrefOf(AppRoute.Sources({ search: {} }))

const titleOf = (props: ConnectProps): string => {
	const platform = platformOf(props)
	const integration = integrationOf(props)
	return platform !== null
		? `Connect ${platformMeta(platform).label}`
		: integration !== null
			? `Connect ${integrationMeta(integration).label}`
			: "Connect a source"
}

const metaOf = (props: ConnectProps) => {
	const platform = platformOf(props)
	const integration = integrationOf(props)
	return platform !== null
		? platformMeta(platform)
		: integration !== null
			? integrationMeta(integration)
			: null
}

/** The source's mark, its title and the trail under it; `titleId` names the drawer's dialog by it. */
export const TitleContent = (
	h: H,
	props: ConnectProps,
	model: ConnectModel,
	queries: ConnectQueries,
	titleId?: string,
) => {
	const meta = metaOf(props)
	return HStack(h, { gap: "4" }).children(
		meta === null
			? null
			: h.span
					.attrs({
						"aria-hidden": "true",
						class: "hidden size-12 shrink-0 items-center justify-center rounded-lg border bg-card sm:inline-flex",
					})
					.children(Icon(h, meta.icon, { size: 22 })),
		h.div.class("min-w-0 space-y-2").children(
			// In the drawer the title is the dialog's name, under the onboarding page's own h1.
			titleId === undefined
				? PageTitle(h, { title: titleOf(props) }).children(titleOf(props))
				: PageTitle(h, { level: 2 }).attrs({ id: titleId }).children(titleOf(props)),
			Trail(h, {
				platform: platformOf(props),
				integration: integrationOf(props),
				created: model.created,
				receiving: isReceiving(model, queries),
				spec: model.spec,
				stage: model.stage,
			}),
		),
	)
}

/** The sources an integration feeds. */
const sourcesOfIntegration = (
	queries: ConnectQueries,
	integration: DataIntegration,
): ReadonlyArray<V2Source> =>
	integration === "warpstream"
		? []
		: Arr.filter(sourcesOf(queries), (source) => source.platform === integration)

/** Go live's way out: one source opens directly; several (accounts, targets) open the list. */
const OpenSource = (h: H, queries: ConnectQueries, integration: DataIntegration) => {
	const sources = sourcesOfIntegration(queries, integration)
	const only = sources.length === 1 ? sources[0] : undefined
	return only === undefined
		? LinkButton(h, { variant: "outline", href: SOURCES_HREF }, ["View sources"])
		: LinkButton(h, { variant: "outline", href: sourceHref(only, "connection") }, ["Open source"])
}

const IntegrationStep = (
	h: H,
	props: ConnectProps,
	model: ConnectModel,
	queries: ConnectQueries,
	integration: DataIntegration,
	host: FlowHost,
) => {
	const spec = model.spec
	return VStack(h, { gap: "4", grow: true }).children(
		ConnectFlowHost(h, {
			key: `connect-flow-${integration}`,
			props: {
				integration,
				orgId: props.context.orgId,
				timeZone: props.context.timeZone,
				nowMs: 0,
				grants: grantsOrNull(props, queries) ?? Policy.allPermissions,
				stage: model.stage,
				hasAddedTarget: model.hasAddedTarget,
			},
			onEmit: (event) =>
				ConnectFlowHostEvents.match(event, {
					Reported: ({ spec: next }) => Msg.ReportedFlow({ spec: next }),
					Wrote: ({ added }) => Msg.WroteSource({ added }),
				}),
		}),
		spec === null
			? null
			: FlowFooter(h, {
					back: Msg.ClickedStepBack(),
					hint: spec.hint[model.stage],
					actions: [
						model.stage === "live"
							? host === "drawer"
								? Button(h, {}, ["Done"]).on("click", Msg.ClickedDone())
								: OpenSource(h, queries, integration)
							: Button(h, { isDisabled: !canContinue(spec, model.stage) }, [
									"Continue",
									Icon(h, "ArrowRightIcon", { size: 14 }),
								]).on("click", Msg.ClickedContinue()),
					],
				}),
	)
}

/** The current step: a push source's page (the created one wins), an integration's step, or the picker. */
export const StepBody = (h: H, props: ConnectProps, model: ConnectModel, queries: ConnectQueries) => {
	const host = props.host ?? "page"
	const platform = platformOf(props)
	const integration = integrationOf(props)
	const receiving = isReceiving(model, queries)
	if (model.created !== null)
		return PushStep(h, {
			model,
			platform: model.created.source.platform,
			created: model.created,
			receiving,
			host,
		})
	if (platform !== null) return PushStep(h, { model, platform, created: null, receiving, host })
	if (integration !== null) return IntegrationStep(h, props, model, queries, integration, host)
	return PlatformPicker(h, {
		search: model.search,
		statuses: statusesOf(queries),
		nowMs: AsyncResult.isSuccess(queries.clock) ? queries.clock.value : 0,
	})
}

/** A member without `sources:manage` reaching the page by URL: what they can do instead. */
const NotPermitted = (h: H) =>
	Empty(h, "py-8").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "ConnectionIcon", { size: 16 })),
			EmptyTitle(h).children("Your role can't connect sources"),
			EmptyDescription(h).children(
				denialReason("sources:manage"),
				" You can still browse the sources already sending data.",
			),
		),
		LinkButton(h, { href: SOURCES_HREF, size: "sm", variant: "outline" }, ["View sources"]),
	)

const Cancel = (h: H) => LinkButton(h, { href: SOURCES_HREF, size: "sm", variant: "ghost" }, ["Cancel"])

export const ConnectView = (h: H, props: ConnectProps, model: ConnectModel, queries: ConnectQueries) => {
	const grants = grantsOrNull(props, queries)
	const grantsFailure =
		props.context.requiresSession && props.host !== "drawer" ? failureOf(queries.grants) : null
	const isRefused = grants !== null && !Policy.can(grants, "sources:manage")
	const body =
		grants === null
			? grantsFailure !== null
				? ErrorState(h, {
						failure: grantsFailure,
						title: "Couldn't check your permissions",
						onRetry: Msg.ClickedRetryGrants(),
					})
				: Skeleton(h, { className: "h-48 w-full" })
			: isRefused
				? NotPermitted(h)
				: StepBody(h, props, model, queries)
	return DashboardPage(
		h,
		// A member has no steps to take, so no trail either.
		isRefused
			? { title: titleOf(props), actions: Cancel(h) }
			: {
					titleContent: TitleContent(h, props, model, queries),
					// On Go live the source exists already, so there is nothing left to cancel.
					actions: integrationOf(props) !== null && model.stage === "live" ? undefined : Cancel(h),
				},
		[body],
	)
}

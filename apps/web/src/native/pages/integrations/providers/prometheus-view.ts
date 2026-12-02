// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The scrape-target card's list, as `page/integrations/view-prometheus`: intro, rows, empty state. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { V2ScrapeTarget } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { cn } from "@maple/ui/lib/utils"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { SwitchControl } from "@maple/views/kit/Switch"
import { TextLink } from "@maple/views/kit/TextLink"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Option } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { AppRoute, hrefOf } from "../../../../route"
import { docsUrl } from "../../../../page/kit/docs"
import { providerBrand } from "../../../../page/kit/providers"
import { GatedControl, GatedMenuEntries, GatedSwitch } from "../../../kit/GatedControl"
import {
	IntegrationEmpty,
	IntegrationEmptyCard,
	IntegrationEmptyFeatures,
	IntegrationEmptyFooter,
	IntegrationEmptyHint,
	IntegrationEmptyMedia,
} from "../../../kit/IntegrationEmpty"
import { RelativeTime } from "../../../kit/RelativeTime"
import { PageDocsLink } from "../../../kit/SignalEmptyState"
import { keyedOf } from "../statuses"
import type { PrometheusCardProps, PrometheusQueries } from "./prometheus"
import { targetDetails } from "./prometheus-details"
import { targetDialogs } from "./prometheus-dialogs"
import { AUTH_TYPE_LABELS, statusFromRollup, toneBadge } from "./prometheus-status"
import { hostnameOf, PrometheusCardMessage as Msg, type PrometheusCardModel } from "./prometheus-model"

type H = Html.H<Msg>
type Props = PrometheusCardProps
type ScrapeIntegration = "prometheus" | "warpstream"

const pageOf = (props: Props): ScrapeIntegration =>
	props.integration === "warpstream" ? "warpstream" : "prometheus"

const COPY = {
	description: "Scrape Prometheus exporters and inspect scheduled scrape health.",
	emptyHint: "Targets you add will appear here with per-run scrape health.",
	emptyFooter: "Any Prometheus-compatible endpoint · scraped on your schedule",
	features: [
		{
			label: "Metrics explorer",
			title: "Scraped metrics, ready to chart",
			description: "Scraped metrics land alongside your OTel metrics in the explorer.",
		},
		{
			label: "Dashboards & alerts",
			title: "Widgets and thresholds",
			description: "Build dashboard widgets and threshold alerts on any scraped metric.",
		},
		{
			label: "Scrape health",
			title: "Every run checked",
			description: "Scheduled probes with per-target history and error diagnosis.",
		},
	],
} as const

const setupGuide = (h: H, page: ScrapeIntegration) =>
	TextLink(h, {
		href: docsUrl(page),
		tone: "foreground",
		className: "inline underline hover:no-underline active:no-underline",
	})
		.attrs({ target: "_blank", rel: "noreferrer" })
		.children("Setup guide")

/** The Prometheus or WarpStream intro alert above the section. */
const scrapeIntro = (h: H, page: ScrapeIntegration) =>
	Alert(h, { variant: "info" }).children(
		Icon(h, "CircleInfoIcon"),
		AlertDescription(h).children(
			page === "prometheus"
				? [
						"Maple scrapes any public Prometheus ",
						InlineCode(h).children("/metrics"),
						" endpoint you add as a target below and stores the samples as OpenTelemetry metrics.",
						" ",
						setupGuide(h, "prometheus"),
					]
				: [
						"WarpStream clusters are scraped as Prometheus targets. Point a target at an agent's ",
						InlineCode(h).children(":8080/metrics"),
						" endpoint or the hosted Prometheus endpoint with Basic auth.",
						" ",
						setupGuide(h, "warpstream"),
					],
		),
	)

/** New targets are added in `/sources/new`'s connect flow, not a dialog. */
const addButton = (h: H, page: ScrapeIntegration, className?: string) =>
	LinkButton(
		h,
		{
			size: className === undefined ? undefined : "sm",
			className,
			href: hrefOf(AppRoute.SourcesNew({ search: { integration: page } })),
		},
		[Icon(h, "PlusIcon").attr("data-icon", "inline-start"), "Add another target"],
	)

const rowDetail = (h: H, props: Props, target: V2ScrapeTarget) => {
	const status = statusFromRollup(target)
	const time = (value: string, prefix: string) =>
		RelativeTime(h, { value, nowMs: props.nowMs, timeZone: props.timeZone, prefix })
	return HStack(h, {
		align: "center",
		wrap: true,
		as: "span",
		className: "text-muted-foreground mt-1 gap-x-3 gap-y-1 text-xs",
	}).children(
		h.span
			.class("max-w-[280px] truncate font-mono")
			.attr("title", target.url)
			.children(hostnameOf(target.url)),
		h.span.children(String(target.scrape_interval_seconds), "s interval"),
		status.detailAt === undefined ? h.span.children(status.detail) : time(status.detailAt, status.detail),
		target.last_scrape_at !== null && time(target.last_scrape_at, "Last scrape"),
	)
}

/** The name, badges and last scrape: the part of a row that selects it (phrasing content only). */
const rowSummary = (h: H, props: Props, target: V2ScrapeTarget) => {
	const status = statusFromRollup(target)
	return h.span.class("block min-w-0 flex-1").children(
		HStack(h, { gap: "2", shrink: true, as: "span" }).children(
			h.span
				.class("min-w-16 truncate text-sm font-medium")
				.attr("title", target.name)
				.children(target.name),
			Badge(h, { variant: toneBadge(status.tone), className: "shrink-0" }).children(status.label),
			target.service_name !== null &&
				target.service_name !== "" &&
				Badge(h, { variant: "outline", className: "min-w-0 max-w-40" })
					.attr("title", target.service_name)
					.children(ServiceLabel(h, { serviceName: target.service_name, dot: "sm" })),
			target.auth_type !== "none" &&
				Badge(h, { variant: "outline", className: "shrink-0" }).children(
					AUTH_TYPE_LABELS[target.auth_type],
				),
		),
		rowDetail(h, props, target),
		target.last_scrape_error !== null &&
			target.last_scrape_error !== "" &&
			HStack(h, {
				gap: "1.5",
				align: "center",
				as: "span",
				className: "mt-1.5 text-xs text-muted-foreground",
			})
				.attrs({
					"data-base-ui-tooltip-trigger": "",
					"data-slot": "tooltip-trigger",
					...tooltipTrigger(target.last_scrape_error),
				})
				.children(
					Icon(h, "CircleInfoIcon", { size: 12, className: "shrink-0" }),
					Typography(h, { truncate: true }).children("Last scrape: ", target.last_scrape_error),
				),
	)
}

const targetRow = (h: H, props: Props, model: PrometheusCardModel, target: V2ScrapeTarget) => {
	const isSelected = target.id === model.selectedId
	const menuId = `scrape-target-menu-${target.id}`
	const isManaged = target.managed_by !== null
	return h.div
		.key(target.id)
		.class(
			cn(
				"flex items-center gap-3 pr-3 hover:bg-surface-sunken active:bg-surface-sunken",
				isSelected && "bg-surface-strong",
			),
		)
		.children(
			// The target's name and status select it; the controls beside it stay their own buttons.
			Pressable(h, {
				isSelected,
				className: "flex min-w-0 flex-1 items-center gap-3 py-3 pl-3 text-left",
			})
				.on("click", Msg.ClickedTarget({ id: target.id }))
				.children(
					StatusDot(h, { tone: statusFromRollup(target).tone, size: "lg" }),
					rowSummary(h, props, target),
				),
			h.div.children(
				GatedSwitch(
					h,
					props,
					"scrape_targets:manage",
					SwitchControl(h, {
						id: `scrape-target-switch-${target.id}`,
						inputId: `scrape-target-switch-input-${target.id}`,
						isChecked: target.enabled,
						isDisabled: model.toggling.includes(target.id) || !canManageTargets(props),
						onToggle: Msg.ClickedToggleTarget({ id: target.id }),
					}),
				),
			),
			GatedControl(h, props, "scrape_targets:manage", (isLocked) => {
				const button = Button(
					h,
					{
						variant: "outline",
						size: "sm",
						isDisabled: isLocked,
						isLoading: model.probing.includes(target.id),
					},
					[Icon(h, "ArrowRotateClockwiseIcon"), "Sync now"],
				)
				return isLocked ? button : button.on("click", Msg.ClickedProbe({ id: target.id }))
			}),
			h.div.children(
				RowActionsMenu(h, {
					key: menuId,
					id: menuId,
					label: `Actions for ${target.name}`,
					className: typographyClass({
						tone: "muted",
						hoverTone: "foreground",
						className: "shrink-0",
					}),
					entries: GatedMenuEntries(props, "scrape_targets:manage", [
						{
							_tag: "Item",
							value: "edit",
							label: "Edit data",
							icon: "PencilIcon",
							isDisabled: isManaged,
						},
						{ _tag: "Separator" },
						{
							_tag: "Item",
							value: "delete",
							label: "Delete scrape target",
							icon: "TrashIcon",
							variant: "destructive",
							isDisabled: isManaged,
						},
					]),
					onEmit: (event) =>
						event._tag === "SelectedItem"
							? Msg.PickedTargetAction({ id: target.id, value: event.value })
							: undefined,
				}),
			),
		)
}

export const canManageTargets = (props: Props) => Policy.can(props.grants, "scrape_targets:manage")

const emptyState = (h: H, page: ScrapeIntegration) =>
	IntegrationEmpty(h).children(
		IntegrationEmptyFeatures(h, COPY.features),
		IntegrationEmptyCard(h).children(
			IntegrationEmptyMedia(h, providerBrand("prometheus")),
			IntegrationEmptyHint(h, [COPY.emptyHint]),
			addButton(h, page),
			PageDocsLink(h, "prometheus"),
			IntegrationEmptyFooter(h, [COPY.emptyFooter]),
		),
	)

const placeholder = (h: H) =>
	Panel(h, { padded: true, className: "hidden lg:flex" }).children(
		VStack(h, {
			gap: "2",
			align: "center",
			justify: "center",
			className: "text-muted-foreground h-full min-h-[260px] text-center text-xs",
		}).children(
			Icon(h, "CircleInfoIcon", { size: 18 }),
			h.span.children("Click a target to inspect scheduled checks."),
		),
	)

const skeleton = (h: H) => SkeletonList(h, { rows: 3, rowClassName: "h-[60px]", gap: "2" })

/** The section and its dialogs, as siblings. */
export const prometheusCardView = (
	h: H,
	props: Props,
	model: PrometheusCardModel,
	queries: PrometheusQueries,
): View.Content<Msg> => {
	const page = pageOf(props)
	const data = keyedOf(queries.targets).data
	const all = Arr.filter(
		AsyncData.isSuccess(data) || AsyncData.isRefreshing(data) ? data.data : [],
		(target) => target.target_type === "prometheus",
	)
	const targets = props.focusId === null ? all : Arr.filter(all, (target) => target.id === props.focusId)
	const isLoaded = AsyncData.isSuccess(data) || AsyncData.isRefreshing(data)
	const isEmpty = isLoaded && targets.length === 0
	const selected = Arr.findFirst(targets, (target) => target.id === model.selectedId)
	const failure = AsyncData.isFailure(data) ? data.error : AsyncData.isStale(data) ? data.error : null
	const list = () =>
		targets.length === 0
			? props.focusId === null
				? emptyState(h, page)
				: Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
						"This scrape target no longer exists.",
					)
			: h.div.class("grid gap-4 lg:grid-cols-[minmax(0,1fr)_380px]").children(
					Panel(h, { className: "divide-y" }).children(
						Arr.map(targets, (target) => targetRow(h, props, model, target)),
					),
					Option.match(selected, {
						onNone: () => placeholder(h),
						onSome: (target) => targetDetails(h, props, model, target, queries),
					}),
				)
	const body =
		failure !== null
			? ErrorState(h, { failure, title: "Couldn't load scrape targets", onRetry: Msg.ClickedRetry() })
			: isLoaded
				? list()
				: skeleton(h)
	return h.div
		.class("contents")
		.children(
			props.focusId === null && scrapeIntro(h, page),
			h.div
				.class("space-y-4")
				.children(
					!isEmpty &&
						HStack(h, { gap: "3", justify: "between" }).children(
							Typography(h, { size: "sm", tone: "muted", as: "p" }).children(COPY.description),
							addButton(h, page, "shrink-0"),
						),
					body,
				),
			targetDialogs(h, props, model, all),
		)
}

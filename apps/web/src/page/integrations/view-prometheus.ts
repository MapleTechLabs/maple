import type { ScrapeAuthType } from "@maple/domain/http"
import type { V2ScrapeTarget } from "@maple/domain/http/v2"
import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { docsUrl } from "../kit/docs"
import { Option, Array as Arr } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import type { Html, HtmlBuilder } from "foldkit/html"
import { alert, alertDescription } from "@maple/views/ui/alert"
import { AppRoute, hrefOf } from "../../route"
import { button, linkButton } from "@maple/views/ui/button"
import { badge } from "@maple/views/ui/display"
import { errorState } from "@maple/views/ui/error-state"
import { icon } from "@maple/views/ui/icon"
import { inlineCode } from "@maple/views/ui/inline-code"
import * as Menu from "@maple/views/ui/menu"
import { panel } from "@maple/views/ui/panel"
import { rowActionsMenu } from "@maple/views/ui/row-actions-menu"
import { serviceLabel } from "@maple/views/ui/service-label"
import { skeletonList } from "@maple/views/ui/skeleton"
import { statusDot } from "@maple/views/ui/status-dot"
import { switchControl } from "@maple/views/ui/switch"
import { docsLink } from "../kit/signal-empty-state"
import {
	integrationEmpty,
	integrationEmptyCard,
	integrationEmptyFeatures,
	integrationEmptyFooter,
	integrationEmptyHint,
	integrationEmptyMedia,
} from "../kit/integration-empty"
import { relativeTime } from "../kit/relative-time"
import { Message } from "./message"
import type { Model } from "./model"
import type { ScrapeIntegration } from "./flow-prometheus"
import { hostnameOf, PrometheusMessage } from "./prometheus"
import { prometheusTargets } from "./update-prometheus"
import { targetDetails } from "./view-prometheus-details"
import { targetDialogs, toHub } from "./view-prometheus-form"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { hstack, vstack } from "@maple/views/ui/stack"
import { tooltipTrigger } from "@maple/views/ui/tooltip-host"
import { textLink } from "@maple/views/ui/text-link"
import { pressable } from "@maple/views/ui/pressable"
import { providerBrand } from "../kit/providers"
import * as Policy from "@maple/domain/policy"
import { gatedEntries, gatedSwitch } from "../kit/gated-controls"
import { gatedControl } from "../kit/session-grants"

type H = HtmlBuilder<Message>

export const AUTH_TYPE_LABELS = {
	none: "None",
	bearer: "Bearer token",
	basic: "Basic auth",
	token: "Service Token",
	planetscale_oauth: "PlanetScale OAuth",
	supabase_oauth: "Supabase OAuth",
} satisfies { readonly [K in ScrapeAuthType]: string }

export interface ScheduledStatus {
	readonly label: string
	readonly detail: string
	/** The instant `detail` leads into: `Scheduled 3m ago`. */
	readonly detailAt?: string
	readonly tone: Tone
}

export const statusFromRollup = (target: V2ScrapeTarget): ScheduledStatus => {
	if (!target.enabled) return { label: "Disabled", detail: "Collector skips this target", tone: "neutral" }
	if (target.last_scrape_error !== null)
		return {
			label: "Down",
			...(target.last_scrape_at === null
				? { detail: "No successful scheduled scrape" }
				: { detail: "Last success", detailAt: target.last_scrape_at }),
			tone: "crit",
		}
	if (target.last_scrape_at === null)
		return { label: "No checks", detail: "No scheduled scrape observed", tone: "warn" }
	return {
		label: "Up",
		detail: "Scheduled",
		detailAt: target.last_scrape_at,
		tone: "ok",
	}
}

export const toneBadge = (tone: Tone) => (tone === "neutral" ? "outline" : tone)

/** The Prometheus or WarpStream intro alert above the section. */
export const scrapeIntro = (h: H, integration: ScrapeIntegration): Html =>
	alert(h, { variant: "info" }, [
		icon(h, "CircleInfoIcon"),
		alertDescription(
			h,
			integration === "prometheus"
				? [
						"Maple scrapes any public Prometheus ",
						inlineCode(h, {}, ["/metrics"]),
						" endpoint you add as a target below and stores the samples as OpenTelemetry metrics.",
						" ",
						setupGuide(h, "prometheus"),
					]
				: [
						"WarpStream clusters are scraped as Prometheus targets. Point a target at an agent's ",
						inlineCode(h, {}, [":8080/metrics"]),
						" endpoint or the hosted Prometheus endpoint with Basic auth.",
						" ",
						setupGuide(h, "warpstream"),
					],
		),
	])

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

/** New targets are added in `/sources/new`'s connect flow, not a dialog. */
const addButton = (h: H, integration: ScrapeIntegration, className?: string): Html =>
	linkButton(
		h,
		{
			size: className === undefined ? undefined : "sm",
			className,
			href: hrefOf(AppRoute.SourcesNew({ search: { integration } })),
		},
		[
			icon(h, "PlusIcon", { attributes: [h.DataAttribute("icon", "inline-start")] }),
			"Add another target",
		],
	)

const targetRow = (h: H, model: Model, target: V2ScrapeTarget, timeZone: string): Html => {
	const card = model.prometheusCard
	const status = statusFromRollup(target)
	const isSelected = target.id === card.selectedId
	const menuId = `scrape-target-menu-${target.id}`
	const isManaged = target.managed_by !== null
	// Every write here, a probe included, needs `scrape_targets:manage`.
	const canManageTargets = Policy.can(model.grants, "scrape_targets:manage")
	return h.div(
		[
			h.Class(
				cn(
					"flex items-center gap-3 pr-3 hover:bg-surface-sunken active:bg-surface-sunken",
					isSelected && "bg-surface-strong",
				),
			),
		],
		[
			// The target's name and status select it; the controls beside it stay their own buttons.
			pressable(
				h,
				{
					onClick: toHub(PrometheusMessage.ClickedTarget({ id: target.id })),
					isSelected,
					className: "flex min-w-0 flex-1 items-center gap-3 py-3 pl-3 text-left",
				},
				[
					statusDot(h, { tone: status.tone, size: "lg" }),
					// Phrasing content only: this sits inside a button.
					h.span(
						[h.Class("block min-w-0 flex-1")],
						[
							hstack(h, { gap: "2", shrink: true, as: "span" }, [
								h.span(
									[h.Class("min-w-16 truncate text-sm font-medium"), h.Title(target.name)],
									[target.name],
								),
								badge(h, { variant: toneBadge(status.tone), className: "shrink-0" }, [
									status.label,
								]),
								...(target.service_name !== null && target.service_name !== ""
									? [
											badge(
												h,
												{
													variant: "outline",
													className: "min-w-0 max-w-40",
													attributes: [h.Title(target.service_name)],
												},
												[
													serviceLabel(h, {
														serviceName: target.service_name,
														dot: "sm",
													}),
												],
											),
										]
									: []),
								...(target.auth_type !== "none"
									? [
											badge(h, { variant: "outline", className: "shrink-0" }, [
												AUTH_TYPE_LABELS[target.auth_type],
											]),
										]
									: []),
							]),
							hstack(
								h,
								{
									align: "center",
									wrap: true,
									as: "span",
									className: "text-muted-foreground mt-1 gap-x-3 gap-y-1 text-xs",
								},
								[
									h.span(
										[h.Class("max-w-[280px] truncate font-mono"), h.Title(target.url)],
										[hostnameOf(target.url)],
									),
									h.span([], [String(target.scrape_interval_seconds), "s interval"]),
									status.detailAt === undefined
										? h.span([], [status.detail])
										: relativeTime(h, {
												value: status.detailAt,
												nowMs: model.nowMs,
												timeZone,
												prefix: status.detail,
											}),
									...(target.last_scrape_at !== null
										? [
												relativeTime(h, {
													value: target.last_scrape_at,
													nowMs: model.nowMs,
													timeZone,
													prefix: "Last scrape",
												}),
											]
										: []),
								],
							),
							...(target.last_scrape_error !== null && target.last_scrape_error !== ""
								? [
										hstack(
											h,
											{
												gap: "1.5",
												align: "center",
												as: "span",
												className: "mt-1.5 text-xs text-muted-foreground",
												attributes: [
													h.DataAttribute("base-ui-tooltip-trigger", ""),
													h.DataAttribute("slot", "tooltip-trigger"),
													...tooltipTrigger(h, target.last_scrape_error),
												],
											},
											[
												icon(h, "CircleInfoIcon", {
													size: 12,
													className: "shrink-0",
												}),
												typography(h, { truncate: true }, [
													"Last scrape: ",
													target.last_scrape_error,
												]),
											],
										),
									]
								: []),
						],
					),
				],
			),
			h.div(
				[],
				gatedSwitch(
					h,
					model,
					"scrape_targets:manage",
					switchControl(h, {
						id: `scrape-target-switch-${target.id}`,
						inputId: `scrape-target-switch-input-${target.id}`,
						isChecked: target.enabled,
						isDisabled: card.toggling.includes(target.id) || !canManageTargets,
						onToggle: toHub(PrometheusMessage.ClickedToggleTarget({ id: target.id })),
					}),
				),
			),
			gatedControl(h, model, "scrape_targets:manage", (isLocked) =>
				button(
					h,
					{
						variant: "outline",
						size: "sm",
						isDisabled: isLocked,
						isLoading: card.probing.includes(target.id),
						attributes: [
							h.OnClick(toHub(PrometheusMessage.ClickedProbe({ id: target.id })), {
								propagation: "Stop",
							}),
						],
					},
					[icon(h, "ArrowRotateClockwiseIcon"), "Sync now"],
				),
			),
			h.div(
				[],
				[
					rowActionsMenu(h, {
						slotId: menuId,
						model: card.menus[menuId] ?? Menu.init(menuId),
						label: `Actions for ${target.name}`,
						className: typographyClass({
							tone: "muted",
							hoverTone: "foreground",
							className: "shrink-0",
						}),
						entries: gatedEntries(model, "scrape_targets:manage", [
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
						toParentMessage: (message) =>
							toHub(PrometheusMessage.GotTargetMenuMessage({ id: target.id, message })),
					}),
				],
			),
		],
	)
}

const emptyState = (h: H, integration: ScrapeIntegration): Html =>
	integrationEmpty(h, [
		integrationEmptyFeatures(h, COPY.features),
		integrationEmptyCard(h, [
			integrationEmptyMedia(h, providerBrand("prometheus")),
			integrationEmptyHint(h, [COPY.emptyHint]),
			addButton(h, integration),
			docsLink(h, "prometheus"),
			integrationEmptyFooter(h, [COPY.emptyFooter]),
		]),
	])

const placeholder = (h: H): Html =>
	panel(h, { padded: true, className: "hidden lg:flex" }, [
		vstack(
			h,
			{
				gap: "2",
				align: "center",
				justify: "center",
				className: "text-muted-foreground h-full min-h-[260px] text-center text-xs",
			},
			[
				icon(h, "CircleInfoIcon", { size: 18 }),
				h.span([], ["Click a target to inspect scheduled checks."]),
			],
		),
	])

/** `focusId`: a source's own target (`/sources/$id`), shown alone instead of the whole list. */
export const scrapeTargetsSection = (
	h: H,
	model: Model,
	timeZone: string,
	focusId: string | null = null,
	integration: ScrapeIntegration = "prometheus",
): ReadonlyArray<Html> => {
	const data = model.statuses.scrapeTargets.data
	const all = prometheusTargets(model)
	const targets = focusId === null ? all : Arr.filter(all, (target) => target.id === focusId)
	const isLoaded = AsyncData.isSuccess(data) || AsyncData.isRefreshing(data)
	const isEmpty = isLoaded && targets.length === 0
	const selected = Arr.findFirst(targets, (target) => target.id === model.prometheusCard.selectedId)
	const body = AsyncData.match(data, {
		onIdle: () => skeletonList(h, { rows: 3, rowClassName: "h-[60px]", gap: "2" }),
		onLoading: () => skeletonList(h, { rows: 3, rowClassName: "h-[60px]", gap: "2" }),
		onFailure: (failure) =>
			errorState(h, {
				failure,
				title: "Couldn't load scrape targets",
				onRetry: Message.ClickedRetryStatus({ name: "scrapeTargets" }),
			}),
		onStale: ({ error }) =>
			errorState(h, {
				failure: error,
				title: "Couldn't load scrape targets",
				onRetry: Message.ClickedRetryStatus({ name: "scrapeTargets" }),
			}),
		onRefreshing: () => list(),
		onSuccess: () => list(),
	})
	function list(): Html {
		return targets.length === 0
			? focusId === null
				? emptyState(h, integration)
				: typography(h, { size: "sm", tone: "muted", as: "p" }, [
						"This scrape target no longer exists.",
					])
			: h.div(
					[h.Class("grid gap-4 lg:grid-cols-[minmax(0,1fr)_380px]")],
					[
						panel(
							h,
							{ className: "divide-y" },
							Arr.map(targets, (target) => targetRow(h, model, target, timeZone)),
						),
						Option.match(selected, {
							onNone: () => placeholder(h),
							onSome: (target) => targetDetails(h, model, target, timeZone),
						}),
					],
				)
	}
	return [
		h.div(
			[h.Class("space-y-4")],
			[
				...(isEmpty
					? []
					: [
							hstack(h, { gap: "3", justify: "between" }, [
								typography(h, { size: "sm", tone: "muted", as: "p" }, [COPY.description]),
								addButton(h, integration, "shrink-0"),
							]),
						]),
				body,
			],
		),
		...targetDialogs(h, model),
	]
}

const setupGuide = (h: H, page: "prometheus" | "warpstream"): Html =>
	textLink(
		h,
		{
			href: docsUrl(page),
			tone: "foreground",
			className: "inline underline hover:no-underline active:no-underline",
			attributes: [h.Target("_blank"), h.Rel("noreferrer")],
		},
		["Setup guide"],
	)

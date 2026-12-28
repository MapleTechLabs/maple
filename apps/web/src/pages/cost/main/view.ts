/** The Cost page's frame: the on-ramp, the first-sync wait or the window's cost, and its dialogs. */
import type { View } from "effect/ui"
import { CostProvider } from "@maple/domain/cost"
import type { CostSourceSummary } from "@maple/domain/http"
import { failureKey, type LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { DocsLink } from "@maple/views/kit/DocsLink"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { RefreshButton } from "@maple/views/kit/RefreshButton"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { HStack } from "@maple/views/kit/Stack"
import { emptyFrameClass } from "@maple/views/kit/empty.helpers"
import { Number as Num, Array as Arr } from "effect"
import { docsUrl } from "../../../kit/docs"
import { denialReason } from "../../../kit/session-grants"
import { DAY_RANGE_PRESET_VALUES } from "../../../kit/time-controls"
import { LONG_RANGE_MAX_SECONDS } from "../../../route/session-time-range"
import { DashboardPage, type RailSheets } from "../../../kit/DashboardPage"
import { GatedControl, GatedLinkButton } from "../../../kit/GatedControl"
import { TimeControls } from "../../../kit/TimeControls"
import { TimeRangePicker, TimeRangePickerEvents } from "../../../kit/TimeRangePicker"
import { BetaNotice } from "../BetaNotice"
import { CREDENTIAL_COPY } from "../shared/credential-copy"
import { budgetFormHref } from "../shared/budget-format"
import { activeFilters, hasSynced, perDimension, shownDays } from "../shared/derive"
import { canManageSources, cannotManageSources, DEFAULT_PRESET, failureOf, valueOf } from "./def"
import { type CostMessage, CostMessage as Msg } from "./messages"
import { DailyChart, FiguresRow } from "./view-summary"
import { BreakdownTable, LinksPanel } from "./view-table"
import { FiltersRail, Toolbar } from "./view-filters"
import { SourcesSection } from "./view-sources"
import type { CostView, H, Read } from "./view-state"

const DAY_SECONDS = Num.multiply(Num.multiply(24, 60), 60)

export const DESCRIPTION = "Spend from the cloud and AI accounts you connected, by provider and service."

/** The on-ramp's Add a cost source: locked with who can when the viewer may not add one. */
const AddSourceButton = (h: H, canManage: boolean, isBusy: boolean) => {
	const control = Button(h, { variant: "default", size: "sm", isDisabled: !canManage || isBusy }, [
		"Add a cost source",
	]).on("click", Msg.ClickedAddSource())
	return canManage ? control : LockedControl(h, denialReason("integrations:manage"), control)
}

/** No cost source: how to get one. Never a sample of what the page would show. */
const OnRamp = (h: H, canManage: boolean, cannotManage: boolean, isBusy: boolean) =>
	Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h, "max-w-md").children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "CircleDollarIcon")),
			EmptyTitle(h).children("No cost source yet"),
			EmptyDescription(h).children(
				"Connect a cloud or AI provider and see what it bills each day, next to your telemetry.",
			),
			// A save would be refused: say which permission it needs, and offer no form.
			cannotManage && EmptyDescription(h, "mt-3").children(denialReason("integrations:manage")),
		),
		EmptyContent(h, "max-w-md").children(
			EmptyActions(h).children(
				// Shown once the grants are read: enabled for who may add one, else locked with who can.
				(canManage || cannotManage) && AddSourceButton(h, canManage, isBusy),
				DocsLink(h, docsUrl("cost")),
			),
		),
	)

/** What a provider's first sync brings in: said on its own, and named beside other providers. */
const FIRST_SYNC = {
	aws: {
		alone: "It brings in this month and the last, and older months fill in after that.",
		named: "AWS brings in this month and the last, and older months fill in after that.",
	},
	openrouter: {
		alone: "It brings in the last four weeks, which is all OpenRouter keeps.",
		named: "OpenRouter brings in its last four weeks.",
	},
	github: {
		alone: "It brings in this month and the last, then the two months before.",
		named: "GitHub brings in this month and the last, then the two months before.",
	},
	vercel: {
		alone: "It brings in this month and the last, and older months fill in after that.",
		named: "Vercel brings in this month and the last, and older months fill in after that.",
	},
	cloudflare: {
		alone: "It brings in this month and the last, and older months fill in after that.",
		named: "Cloudflare brings in this month and the last, and older months fill in after that.",
	},
	planetscale: {
		alone: "It brings in this month's invoice and the last, and the year before fills in after that.",
		named: "PlanetScale brings in this month's invoice and the last, and the year before fills in after that.",
	},
	anthropic: {
		alone: "It brings in this month and the last, then the two months before.",
		named: "Anthropic brings in this month and the last, then the two months before.",
	},
	openai: {
		alone: "It brings in this month and the last, then the two months before.",
		named: "OpenAI brings in this month and the last, then the two months before.",
	},
	morph: {
		alone: "It brings in this month and the last, then the two months before.",
		named: "Morph brings in this month and the last, then the two months before.",
	},
	gcp: {
		alone: "It brings in this month and the last, and older months the export holds fill in after that.",
		named: "Google Cloud brings in this month and the last, and older months the export holds fill in after that.",
	},
} as const satisfies Record<CostProvider, Readonly<{ alone: string; named: string }>>

/** What the first syncs bring in, by the providers that have no cost yet (waiting or failing alike). */
const firstSyncScope = (sources: ReadonlyArray<CostSourceSummary>): string => {
	const unsynced = Arr.filter(sources, (source) => source.watermarkDate === null)
	const providers = Arr.filter(CostProvider.literals, (provider) =>
		Arr.some(unsynced, (source) => source.provider === provider),
	)
	const [only, ...others] = providers
	if (only === undefined) return FIRST_SYNC.aws.alone
	return others.length === 0
		? FIRST_SYNC[only].alone
		: Arr.join(
				Arr.map(providers, (provider) => FIRST_SYNC[provider].named),
				" ",
			)
}

/** Sources exist and none has cost yet: what the reader is waiting for. */
const FirstSync = (h: H, sources: ReadonlyArray<CostSourceSummary>) => {
	const isWaiting = Arr.some(sources, (source) => source.status === "pending")
	const isFailing = Arr.some(sources, (source) => source.status === "error")
	// Held before its first pull: nothing failed and nothing is paused, the row says why it waits.
	const isHeld = Arr.some(sources, (source) => source.status === "held")
	return Empty(h, emptyFrameClass("dashed", "md:py-12")).children(
		EmptyHeader(h, "max-w-md").children(
			EmptyMedia(h, { variant: "icon" }).children(
				Icon(h, isWaiting ? "ClockIcon" : "CircleDollarIcon"),
			),
			EmptyTitle(h).children(
				isWaiting
					? "Waiting for the first sync"
					: isFailing
						? "The first sync failed"
						: isHeld
							? "No cost read yet"
							: "No source supplies cost",
			),
			EmptyDescription(h).children(
				isWaiting
					? `The first sync runs within a few minutes. ${firstSyncScope(sources)}`
					: isFailing
						? "Maple tries again within the hour. The source below shows what went wrong."
						: isHeld
							? "The sync is on hold. The source below says why."
							: "Each source below is paused. Turn the Cost module back on for its connection to read its cost.",
			),
		),
		EmptyContent(h, "max-w-md").children(
			DocsLink(h, docsUrl("cost", "how-fresh-the-numbers-are"), "How syncing works"),
		),
	)
}

const missingOf = <A>(read: Read<A>): LoadFailure | null => failureOf(read)

/** Every read failed the same way (an outage): one block says so, not three. */
const sharedFailure = (v: CostView): LoadFailure | null => {
	const failures = [missingOf(v.totals), missingOf(v.timeseries), missingOf(v.breakdown)]
	const first = failures[0] ?? null
	return first !== null &&
		Arr.every(failures, (failure) => failure !== null && failureKey(failure) === failureKey(first))
		? first
		: null
}

const Content = (h: H, v: CostView) => {
	const failure = sharedFailure(v)
	return failure === null
		? [FiguresRow(h, v), Toolbar(h, v), DailyChart(h, v), BreakdownTable(h, v), LinksPanel(h, v)]
		: [
				Toolbar(h, v),
				ErrorState(h, { failure, title: "Couldn't load cost", onRetry: Msg.ClickedRetry() }),
			]
}

/** The page's body by what the sources say: their read, the on-ramp, the first-sync wait, or the cost. */
const Body = (h: H, v: CostView, sources: Read<unknown>) => {
	const failure = failureOf(sources)
	// The page's own frame while sources load: each section draws its loading state in place.
	if (valueOf(sources) === null)
		return failure === null
			? Content(h, v)
			: [ErrorState(h, { failure, title: "Couldn't load cost", onRetry: Msg.ClickedRetry() })]
	const isBusy = v.model.sourceWrite !== "Idle"
	const canManage = canManageSources(v.grants)
	const cannotManage = cannotManageSources(v.grants)
	if (v.sources.length === 0) return [OnRamp(h, canManage, cannotManage, isBusy)]
	const section = SourcesSection(h, v.sources, {
		nowMs: v.nowMs,
		timeZone: v.timeZone,
		isBusy,
		showsActions: canManage || cannotManage,
		lockReason: cannotManage ? denialReason("integrations:manage") : null,
	})
	return hasSynced(v.sources) ? [...Content(h, v), section] : [FirstSync(h, v.sources), section]
}

/** Whether the window's reads are on the page: only then does the header offer a day range. */
export const showsData = (v: CostView, sources: Read<unknown>): boolean =>
	valueOf(sources) !== null && hasSynced(v.sources)

/** Sources are connected and none has cost yet. */
const isAwaitingCost = (v: CostView, sources: Read<unknown>): boolean =>
	valueOf(sources) !== null && v.sources.length > 0 && !hasSynced(v.sources)

/** The window's time controls, or Reload while the first sync is awaited; none before a source exists. */
const TimeActions = (h: H, v: CostView, sources: Read<unknown>) => {
	if (showsData(v, sources)) {
		const search = v.search
		return TimeControls(h, {
			search,
			defaultPreset: DEFAULT_PRESET,
			window: v.window,
			// The bounds are billing's UTC days, whatever zone they are read in.
			timeZone: "UTC",
			onReset: Msg.ClickedResetTimeRange(),
			onReload: Msg.ClickedReload(),
			isReloading: v.model.isReloading,
			trigger: (label) =>
				TimeRangePicker(h, {
					props: {
						id: "cost-time-range",
						label,
						selectedPreset:
							search.timePreset ??
							(search.startTime === undefined ? DEFAULT_PRESET : undefined),
						presets: DAY_RANGE_PRESET_VALUES,
						...shownDays(search, v.timeZone),
						// Cost is per whole day, and the page reads a year at most.
						maxRangeSeconds: LONG_RANGE_MAX_SECONDS,
						minRangeSeconds: DAY_SECONDS,
					},
					onEmit: (event) =>
						TimeRangePickerEvents.match(event, {
							PickedRange: ({ patch }) => Msg.PickedTimeRange({ patch }),
							RejectedRange: ({ maxRangeSeconds }) =>
								Msg.RejectedTimeRange({ maxRangeSeconds }),
						}),
				}),
		})
	}
	// The first sync lands while the page is open: Reload reads the sources again.
	return isAwaitingCost(v, sources)
		? RefreshButton(h, {
				onRefresh: Msg.ClickedReload(),
				isPending: v.model.isReloading,
				label: "Reload",
			})
		: undefined
}

/**
 * The header's right side. Once a source exists, Add source sits here too: the Sources panel is
 * below the chart and table, out of sight. With none, the on-ramp in the body offers it. Set budget
 * is for who manages budgets, once there is cost to budget.
 */
export const HeaderActions = (h: H, v: CostView, sources: Read<unknown>) => {
	const time = TimeActions(h, v, sources)
	const grants = v.grants
	const hasFilters = activeFilters(v.search).length > 0
	const buttons =
		grants === null
			? []
			: [
					showsData(v, sources) &&
						GatedLinkButton(
							h,
							{ grants },
							"slos:manage",
							{
								variant: "outline",
								size: "sm",
								// The page's filters and currency as a budget's slice: the editor opens on what is on screen.
								href: budgetFormHref({
									...perDimension((dimension) => v.search[dimension]),
									currency: v.search.currency,
								}),
							},
							[
								Icon(h, "GaugeIcon").attr("data-icon", "inline-start"),
								hasFilters ? "Set budget for this view" : "Set budget",
							],
						),
					v.sources.length > 0 &&
						GatedControl(h, { grants }, "integrations:manage", (isLocked) =>
							Button(
								h,
								{
									variant: "outline",
									size: "sm",
									isDisabled: isLocked || v.model.sourceWrite !== "Idle",
								},
								[Icon(h, "PlusIcon").attr("data-icon", "inline-start"), "Add source"],
							).on("click", Msg.ClickedAddSource()),
						),
				]
	const shown = Arr.filter(buttons, (button) => button !== false)
	if (shown.length === 0) return time
	return HStack(h, { gap: "2", wrap: true }).children(shown, time)
}

/** What removing a source says: what leaves the page, and what adding it again brings back. */
const removeCopy = (target: CostSourceSummary | null): Readonly<{ title: string; description: string }> => {
	switch (target?.provider) {
		case "github":
			return {
				title: "Remove the GitHub source?",
				description: `Maple stops reading the billed usage of ${target.accountId}, and its cost leaves this page. The GitHub connection stays and no key is deleted. Adding it again brings back this month and the three before it.`,
			}
		case "vercel":
			return {
				title: "Remove the Vercel source?",
				description:
					"Maple stops reading the team's charges, and its cost leaves this page. The Vercel connection stays as it is. Adding Vercel again reads the last eleven months again.",
			}
		case "planetscale":
			return {
				title: "Remove the PlanetScale source?",
				description:
					"Maple stops reading the organization's invoices, and its cost leaves this page. The PlanetScale connection stays. Adding the source again reads the last year again.",
			}
		case "gcp":
			return {
				title: "Remove the Google Cloud source?",
				description:
					"Maple stops reading this billing export, and its cost leaves this page. The export, its BigQuery grants and the Google Cloud connection stay as they are. Adding it again reads the last thirteen months the export holds.",
			}
		case "openrouter":
		case "cloudflare":
		case "anthropic":
		case "openai":
		case "morph":
			return CREDENTIAL_COPY[target.provider].remove
		// An AWS source has no Remove: it leaves with its connection's Cost module.
		default:
			return { title: "Remove the source?", description: "Its cost leaves this page." }
	}
}

/** The confirm before a source is removed. */
export const RemoveSourceDialog = (h: H, v: CostView) =>
	ConfirmDialog(h, {
		id: "cost-remove-source",
		open: v.model.removeTarget !== null && v.model.removeOpen,
		onClose: Msg.ClosedRemoveDialog(),
		...removeCopy(v.model.removeTarget),
		confirmLabel: "Remove source",
		isPending: v.model.sourceWrite === "Removing",
		onConfirm: Msg.ClickedConfirmRemove(),
	})

/** The page around its body, with the rail once there is cost to filter. */
export const CostFrame = <const C extends View.Children<CostMessage>>(
	h: H,
	v: CostView,
	sources: Read<unknown>,
	rails: RailSheets<CostMessage>,
	dialogs: C,
) =>
	h.div.class("contents").children(
		DashboardPage(
			h,
			{
				title: "Cloud cost",
				description: DESCRIPTION,
				// The rail filters the window's reads: it shows once there is cost to read.
				filters: showsData(v, sources) ? FiltersRail(h, v) : undefined,
				actions: HeaderActions(h, v, sources),
				rails,
			},
			[
				// A grid, not the scroll column's own flex: there a panel (it clips) is squeezed by a
				// growing sibling such as the error state.
				Grid(h, { cols: 1, gap: "6", className: "shrink-0" }).children(
					BetaNotice(h),
					Body(h, v, sources),
				),
				...dialogs,
			],
		),
	)

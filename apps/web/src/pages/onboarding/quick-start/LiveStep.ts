/**
 * The last screen before team, "You're live": what arrived, where to look first in the org's own data,
 * and what is still being waited on. As `page/onboarding/quick-start-view`'s `liveStep`.
 */
import type { Html } from "effect/ui/html"
import { TRIAL_SIGNAL_GB } from "@maple/domain/billing"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { getBrowserTimeZone } from "@maple/ui/lib/timezone"
import { cn } from "@maple/ui/lib/utils"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Crossfade } from "@maple/views/kit/Crossfade"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { DividedList } from "@maple/views/kit/Rule"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { presenceOf } from "@maple/views/data/signal-presence"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { STACK_PLATFORMS, type StackPlatform } from "../model/onboarding-stack"
import type { LiveData, LiveFindings } from "../model/quick-start-live"
import type { QuickStartState } from "../model/quick-start-state"
import { AppRoute } from "../../../route/app-route"
import { hrefOf } from "../../../route/routers"
import { PixelGlyph, type PixelGlyphName } from "../../../kit/OptionCard"
import { SIGNALS } from "./ConnectStep"
import { QuickStartMessage } from "./messages"
import type { ConnectData } from "./model"
import { BackButton } from "./Shell"
import { GOOD_TEXT_CLASS, StartCardTitle } from "../../../kit/OnboardingParts"

type H = Html.H<QuickStartMessage>

type StartCard = Readonly<{
	glyph: PixelGlyphName
	title: string
	finding: string
	action: string
	href: string
}>

const percent = (rate: number): string => `${Num.multiply(rate, 100).toFixed(rate < 0.01 ? 2 : 1)}%`

/** Where to look first, each card worded from the org's own last 24 hours when there is something to say. */
const startCards = (findings: LiveFindings | null): ReadonlyArray<StartCard> => [
	{
		glyph: "nodes-3",
		title: "Service map",
		finding:
			findings === null || findings.ownServiceCount === 0
				? "Draws itself from your first traces: which services call which."
				: `${findings.ownServiceCount} ${findings.ownServiceCount === 1 ? "service" : "services"} reporting so far.`,
		action: "Open the map",
		href: hrefOf(AppRoute.ServiceMap({ search: {} })),
	},
	{
		glyph: "square-activity-chart",
		title: "Slowest service",
		finding:
			findings?.slowest == null
				? "Once requests arrive, the slowest one is a click away."
				: `${findings.slowest.serviceName} at ${Num.round(findings.slowest.p95LatencyMs, 0)} ms p95.`,
		action: "See its traces",
		href: hrefOf(
			AppRoute.Traces({
				search:
					findings?.slowest == null
						? {}
						: {
								services: [findings.slowest.serviceName],
								rootOnly: false,
								timePreset: "24h",
							},
			}),
		),
	},
	{
		glyph: "triangle-warning",
		title: "Errors",
		finding:
			findings?.mostErrors == null
				? "Exceptions are grouped into issues as soon as one is thrown."
				: `${findings.mostErrors.serviceName} fails ${percent(findings.mostErrors.errorRate)} of requests.`,
		action: "Triage issues",
		href: hrefOf(
			AppRoute.Errors({
				search: findings?.mostErrors == null ? {} : { service: findings.mostErrors.serviceName },
			}),
		),
	},
]

// The step's one celebration. When the first data lands the headline cross-fades, the chip row folds
// open while its chips rise in, and "Still waiting on" folds shut: nothing on the page jumps.
/** A block whose height folds open and shut; its one child clips while it moves. */
const FOLD =
	"grid transition-[grid-template-rows,opacity] duration-300 ease-out motion-reduce:transition-opacity"
const FOLD_OPEN = "grid-rows-[1fr]"
const FOLD_SHUT = "grid-rows-[0fr] opacity-0"
// A keyframe: it plays whenever a chip is inserted. Keyed, so a chip already on screen never replays it.
const CHIP_IN = "[animation:live-chip-in_300ms_var(--ease-out)_both] motion-reduce:[animation:none]"

const Chip = (h: H, key: string, index: number) =>
	HStack(h, {
		gap: "1.5",
		align: "center",
		as: "li",
		className: cn("rounded-md border border-border bg-card px-2.5 py-1 text-xs", CHIP_IN),
	})
		.key(key)
		.attr("style", `animation-delay: ${Num.sum(60, Num.multiply(index, 50))}ms`)

/** The two headlines share one cell and cross-fade: the waiting one leaves upward, the live one rises in. */
const Headline = (h: H, isLive: boolean, orgName: string) =>
	Crossfade(h, { variant: "text", as: "div" }, [
		{
			isShown: !isLive,
			hiddenClassName: "-translate-y-1.5",
			className: "flex flex-col items-center gap-3",
			children: [
				Typography(h, { size: "sm", tone: "muted", as: "p" }).children("Listening"),
				Heading(h, { level: 1, variant: "display" }).children(
					`Waiting for first data from ${orgName}`,
				),
			],
		},
		{
			isShown: isLive,
			hiddenClassName: "translate-y-1.5",
			className: "flex flex-col items-center gap-3",
			children: [
				h.p.class(GOOD_TEXT_CLASS).children("Data is flowing"),
				Heading(h, { level: 1, variant: "display" }).children(`${orgName} is live`),
			],
		},
	])

/** A section that folds away when it has nothing left to say, leaving the tree and the tab order. */
const FoldSection = (h: H, isOpen: boolean) =>
	h.div.attrs({
		class: cn(FOLD, "-mt-10", isOpen ? FOLD_OPEN : FOLD_SHUT),
		"aria-hidden": isOpen ? "false" : "true",
		inert: isOpen ? undefined : "",
	})

const StartCardLink = (h: H, card: StartCard) =>
	HStack(h, { align: "stretch", as: "li", className: "bg-background" }).children(
		// The whole card is the link; its glyph and arrow answer the hover.
		SelectableRow(h, {
			href: card.href,
			isSelected: false,
			className:
				"group flex flex-1 flex-col gap-3.5 p-5 outline-none hover:bg-surface-faint focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:bg-surface-faint",
		}).children(
			PixelGlyph(h, card.glyph, false),
			VStack(h, { gap: "1", as: "span" }).children(
				StartCardTitle(h).children(card.title),
				h.span.class("text-ui leading-relaxed text-muted-foreground").children(card.finding),
			),
			HStack(h, {
				gap: "1.5",
				align: "center",
				as: "span",
				className: "mt-auto text-ui text-muted-foreground group-hover:text-foreground",
			}).children(
				card.action,
				Icon(h, "ArrowRightIcon", {
					size: 12,
					className:
						"transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transition-none",
				}),
			),
		),
	)

const MapleAiLiveBanner = (h: H, findings: LiveFindings | null, isLive: boolean) => {
	const serviceCount = findings?.ownServiceCount ?? 0
	const description =
		serviceCount > 0
			? `Watches your ${serviceCount} ${serviceCount === 1 ? "service" : "services"} and alerts you when something breaks. No rules to configure.`
			: "Watches every service and alerts you when something breaks. No rules to configure."
	return h.div
		.class("relative overflow-hidden rounded-lg border border-primary-a4 bg-card p-4 sm:p-5")
		.children(
			h.div
				.attrs({ "aria-hidden": "true" })
				.class(
					"pointer-events-none absolute inset-x-0 top-0 h-px bg-linear-to-r from-transparent via-primary to-transparent",
				),
			h.div
				.attrs({ "aria-hidden": "true" })
				.class(
					"pointer-events-none absolute inset-0 bg-linear-to-r from-primary-a1 via-transparent to-transparent",
				),
			HStack(h, {
				gap: "4",
				align: "center",
				justify: "between",
				wrap: true,
				className: "relative z-10",
			}).children(
				HStack(h, { gap: "3", align: "start", className: "min-w-48 flex-1" }).children(
					HStack(h, {
						align: "center",
						justify: "center",
						as: "span",
						className:
							"mt-0.5 size-10 shrink-0 rounded-lg border border-primary-a4 bg-primary-a2 text-primary",
					}).children(Icon(h, "MagicShieldIcon", { size: 20 })),
					VStack(h, { gap: "1", className: "min-w-0 flex-1" }).children(
						HStack(h, { gap: "2", align: "center", wrap: true }).children(
							StartCardTitle(h).children("Maple AI Alerts"),
							Badge(h, { variant: "outline", size: "sm" }).children("Built-in · Always on"),
							isLive && Badge(h, { variant: "info", size: "sm" }).children("Calibrating"),
						),
						Typography(h, {
							size: "xs",
							tone: "muted",
							as: "p",
							className: "leading-relaxed",
						}).children(description),
					),
				),
				LinkButton(
					h,
					{ size: "sm", variant: "default", href: hrefOf(AppRoute.SmartAlerts({ search: {} })) },
					["Enable alerting", Icon(h, "ArrowRightIcon", { size: 13 })],
				),
			),
		)
}

/** The card, asked for once there is something to keep: nothing is due until the trial ends. */
const CardOffer = (h: H, orgName: string, trialEndsAt: number, isAddingCard: boolean) => {
	const endsOn = formatDateInTimezone(trialEndsAt, { timeZone: getBrowserTimeZone(), withYear: false })
	return HStack(h, {
		gap: "4",
		align: "center",
		justify: "between",
		wrap: true,
		className: "rounded-md border border-border bg-card p-5",
	}).children(
		VStack(h, { gap: "1", className: "min-w-48 flex-1" }).children(
			StartCardTitle(h).children(`Keep ${orgName} running after ${endsOn}`),
			Typography(h, { size: "xs", tone: "muted", as: "p", className: "leading-relaxed" }).children(
				`$0 today, and nothing is charged before ${endsOn}. A card lifts the trial's ${TRIAL_SIGNAL_GB} GB caps and turns on Maple AI.`,
			),
		),
		Button(h, { variant: "outline", isLoading: isAddingCard }, ["Add a card"]).on(
			"click",
			QuickStartMessage.ClickedAddCard(),
		),
	)
}

const WaitingRow = (h: H, platform: StackPlatform) =>
	HStack(h, { gap: "3", as: "li", className: "px-4 py-3" }).children(
		HStack(h, { align: "stretch", as: "span" })
			.attr("aria-hidden", "true")
			.children(Icon(h, STACK_PLATFORMS[platform].icon, { size: 14 })),
		h.span.class("flex-1 text-sm").children(`Connect ${STACK_PLATFORMS[platform].label}`),
		Button(h, { variant: "outline", size: "xs" }, ["Set up"])
			.attr("aria-label", `Set up ${STACK_PLATFORMS[platform].label}`)
			.on("click", QuickStartMessage.ClickedSetUp({ platform })),
	)

const FirstDataRow = (h: H) =>
	HStack(h, { gap: "3", as: "li", className: "px-4 py-3" }).children(
		Icon(h, "ClockIcon", { size: 14, className: "text-muted-foreground" }),
		h.span.class("flex-1 text-sm").children("Your first request, log or metric"),
		HStack(h, {
			gap: "1.5",
			as: "span",
			className: typographyClass({ size: "xs", tone: "muted" }),
		}).children(StatusDot(h, { tone: "ok" }), "Listening"),
	)

export type LiveInputs = Readonly<{
	state: QuickStartState
	connect: ConnectData
	live: LiveData
	orgName: string
	/** Invitations sent from the team step (or pending from before). */
	invited: number
	/** The viewer can read Maple AI Alerts (`telemetry:read`, or self-hosted). */
	hasSmartAlerts: boolean
	trialEndsAt: number | null
	isAddingCard: boolean
}>

export const isLiveOnlyTestTrace = (connect: ConnectData, live: LiveData): boolean => {
	const findings = AsyncData.getOrElse(live, (): LiveFindings | null => null)
	const arriving = Arr.filter(
		SIGNALS,
		(entry) => presenceOf(connect.presence, entry.signal).status === "present",
	)
	const onlyTracesArrived = arriving.length === 1 && arriving[0]?.signal === "traces"
	return (
		onlyTracesArrived &&
		(connect.testTrace._tag === "Sent"
			? findings === null || findings.ownServiceCount === 0
			: findings !== null && findings.serviceCount > 0 && findings.ownServiceCount === 0)
	)
}

export const LiveStep = (h: H, inputs: LiveInputs) => {
	const { connect, orgName, invited, hasSmartAlerts } = inputs
	const findings = AsyncData.getOrElse(inputs.live, (): LiveFindings | null => null)
	const signals = Arr.map(SIGNALS, (entry) => ({
		...entry,
		presence: presenceOf(connect.presence, entry.signal),
	}))
	const arriving = Arr.filter(signals, (row) => row.presence.status === "present")
	const providers = inputs.state.stack.platforms
	const connected = Arr.filter(providers, (platform) => connect.connected[platform] === true)
	// A connected provider is not data yet; what is not connected yet waits here.
	const notConnected = Arr.filter(providers, (platform) => !connected.includes(platform))
	const isOnlyTestTrace = isLiveOnlyTestTrace(connect, inputs.live)
	const isLive = arriving.length > 0 && !isOnlyTestTrace
	const chipCount = Num.sum(Num.sum(arriving.length, connected.length), invited === 0 ? 0 : 1)
	// The first-data row stays while the section folds away, so it shuts around what it showed.
	const isWaiting = notConnected.length > 0 || !isLive
	return VStack(h, {
		align: "center",
		grow: true,
		className: "relative px-6 pb-12 pt-10 sm:px-12",
	}).children(
		VStack(h, { className: "w-full max-w-4xl gap-10" }).children(
			VStack(h, { gap: "3", align: "center", className: "text-center" }).children(
				Headline(h, isLive, orgName),
				h.div.class(cn(FOLD, chipCount === 0 ? FOLD_SHUT : FOLD_OPEN)).children(
					HStack(h, {
						gap: "2",
						align: "stretch",
						justify: "center",
						wrap: true,
						as: "ul",
						className: "min-h-0 overflow-hidden py-1",
					})
						.attr("aria-label", "Connected so far")
						.children(
							...Arr.map(arriving, (row, index) =>
								Chip(h, `signal-${row.signal}`, index).children(
									Icon(h, "CircleCheckIcon", { size: 12, className: "text-severity-info" }),
									row.label,
								),
							),
							...Arr.map(connected, (platform, index) =>
								Chip(h, `platform-${platform}`, Num.sum(arriving.length, index)).children(
									Icon(h, STACK_PLATFORMS[platform].icon, { size: 12 }),
									STACK_PLATFORMS[platform].label,
								),
							),
							...(invited === 0
								? []
								: [
										Chip(
											h,
											"invites",
											Num.sum(arriving.length, connected.length),
										).children(`${invited} ${invited === 1 ? "invite" : "invites"} sent`),
									]),
							...(isLive && hasSmartAlerts
								? [
										Chip(
											h,
											"maple-ai",
											Num.sum(
												Num.sum(arriving.length, connected.length),
												invited === 0 ? 0 : 1,
											),
										).children(
											Icon(h, "MagicShieldIcon", {
												size: 12,
												className: "text-primary",
											}),
											"Maple AI Alerts · calibrating",
										),
									]
								: []),
						),
				),
			),
			VStack(h, { gap: "3", as: "section" }).children(
				Eyebrow(h, { variant: "label", as: "h2" }, ["Start with your own data"]),
				hasSmartAlerts && MapleAiLiveBanner(h, findings, isLive),
				h.ul
					.class(
						"grid gap-px overflow-hidden rounded-md border border-border bg-border sm:grid-cols-3",
					)
					.children(...Arr.map(startCards(findings), (card) => StartCardLink(h, card))),
			),
			isLive &&
				inputs.trialEndsAt !== null &&
				CardOffer(h, orgName, inputs.trialEndsAt, inputs.isAddingCard),
			// Its rows: providers not connected yet, and the first data while none has arrived.
			FoldSection(h, isWaiting).children(
				h.div
					.class("min-h-0 overflow-hidden pt-10")
					.children(
						VStack(h, { gap: "3", as: "section" }).children(
							Eyebrow(h, { variant: "label", as: "h2" }, ["Still waiting on"]),
							DividedList(h, { as: "ul", className: "overflow-hidden" }).children(
								...Arr.map(notConnected, (platform) => WaitingRow(h, platform)),
								...(isLive && isWaiting ? [] : [FirstDataRow(h)]),
							),
						),
					),
			),
			VStack(h, { gap: "4", align: "center" }).children(
				HStack(h, {
					gap: "2",
					align: "center",
					justify: "center",
					wrap: true,
					className: "max-w-full",
				}).children(
					BackButton(h, "connect"),
					Button(h, { size: "lg" }, ["Continue", Icon(h, "ArrowRightIcon", { size: 16 })]).on(
						"click",
						QuickStartMessage.ClickedContinue({ step: "live" }),
					),
				),
				TextLink(h, {
					size: "xs",
					tone: "muted",
					href: hrefOf(
						hasSmartAlerts
							? AppRoute.SmartAlerts({ search: {} })
							: AppRoute.Alerts({ search: {} }),
					),
				}).children(hasSmartAlerts ? "Or configure Maple AI Alerts" : "Or set up an alert first"),
			),
		),
	)
}

import type { Html } from "effect/ui/html"
import type { V2OnboardingChecklist, V2OnboardingChecklistStep } from "@maple/domain/http/v2"
import { formatCountdown } from "@maple/ui/lib/time-format"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Meter } from "@maple/views/kit/Meter"
import { PopupSurface } from "@maple/views/kit/PopupSurface"
import { Pressable } from "@maple/views/kit/Pressable"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, DateTime, Option } from "effect"

// The reward pill's pieces (Effect UI), as `shell/onboarding-checklist-view`: the pill's label, its one-time
// pointer and the checklist panel. The component (`OnboardingChecklist`) owns the state they draw.

/** What the panel draws from, beside the checklist. */
export type ChecklistInputs = Readonly<{
	checklist: V2OnboardingChecklist
	canClaim: boolean
	hasSmartAlerts?: boolean | undefined
	isJustClaimed: boolean
	isClaimPending: boolean
	claimError: string | null
	nowMs: number
}>

export type ChecklistMessages<M> = Readonly<{
	pointer: M
	gotIt: M
	step: M
	claim: M
	done: M
}>

const DAY_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)
const HOUR_MS = Num.multiply(Num.multiply(60, 60), 1000)

/** Day-precision label while more than 24h remain (`13d 17h`), ticking hh:mm:ss in the final day. */
const formatRemaining = (remainingMs: number): string => {
	if (Number.isFinite(remainingMs) && remainingMs >= DAY_MS) {
		const days = Math.floor(Num.divideUnsafe(remainingMs, DAY_MS))
		const hours = Math.floor(Num.divideUnsafe(Num.remainder(remainingMs, DAY_MS), HOUR_MS))
		return hours > 0 ? `${days}d ${hours}h` : `${days}d`
	}
	return formatCountdown(remainingMs, { fixedHours: true })
}

export const credits = (checklist: V2OnboardingChecklist): string => `$${checklist.reward_amount_usd}`

export const deadlineOf = (checklist: V2OnboardingChecklist): number | null =>
	checklist.deadline_at === null
		? null
		: Option.match(DateTime.make(checklist.deadline_at), {
				onNone: () => null,
				onSome: DateTime.toEpochMillis,
			})

/** `2/5`, written out. */
export const ProgressChip = <M>(h: Html.H<M>, completed: number, total: number) =>
	Badge(h, {
		pill: true,
		size: "dense",
		variant: completed === total ? "default" : "live",
		weight: "semibold",
		className: "tabular-nums",
	}).children(String(completed), "/", String(total))

/** The one-time pointer under the pill. */
export const RewardCallout = <M>(
	h: Html.H<M>,
	checklist: V2OnboardingChecklist,
	messages: ChecklistMessages<M>,
) =>
	PopupSurface(h, {
		className:
			"absolute top-full right-0 z-40 mt-3 w-max max-w-[calc(100vw-1rem)] animate-in fade-in-0 slide-in-from-top-1 motion-reduce:animate-none",
	})
		.attrs({ role: "status" })
		.children(
			h.span.attrs({
				"aria-hidden": "true",
				class: "absolute -top-1.5 right-6 size-3 rotate-45 border-t border-l border-popup-edge bg-popover",
			}),
			HStack(h, { gap: "2", align: "start", className: "p-3 pr-2" }).children(
				Pressable(h, {
					className:
						"min-w-0 flex-1 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
				})
					.on("click", messages.pointer)
					.children(
						Typography(h, {
							size: "sm",
							weight: "medium",
							className: "block whitespace-nowrap",
						}).children("Finish setting up"),
						h.span
							.class("mt-0.5 block text-xs text-muted-foreground")
							.children("Then claim ", credits(checklist), " in credits."),
					),
				IconButton(h, { label: "Got it", variant: "ghost-muted", className: "-mt-1 shrink-0" }, [
					Icon(h, "XmarkIcon"),
				]).on("click", messages.gotIt),
			),
		)

const OptionalTag = <M>(h: Html.H<M>) =>
	Badge(h, { variant: "meta", size: "xs", pill: true }).children("Optional")

const resolveStep = (step: V2OnboardingChecklistStep, hasSmartAlerts: boolean): V2OnboardingChecklistStep =>
	step.id === "create_alert_rule" && !step.completed && hasSmartAlerts
		? { ...step, title: "Turn on Maple AI Alerts", href: "/alerts/smart" }
		: step

const isMapleAiStep = (step: V2OnboardingChecklistStep): boolean =>
	step.id === "create_alert_rule" && step.href === "/alerts/smart"

/** `StepRow`: a done step struck through, an open one linking to where it is done. */
const StepRow = <M>(h: Html.H<M>, step: V2OnboardingChecklistStep, onStep: M) => {
	const isAi = isMapleAiStep(step)
	return step.completed
		? HStack(h, {
				gap: "3",
				align: "center",
				as: "li",
				className: "rounded-md px-2 py-2 text-sm text-muted-foreground",
			}).children(
				Icon(h, "CircleCheckIcon", { size: 16, className: "shrink-0 text-severity-info" }),
				h.span
					.class("min-w-0 flex-1 leading-snug line-through decoration-muted-foreground/40")
					.children(step.title),
				step.optional && OptionalTag(h),
			)
		: h.li.children(
				SelectableRow(h, {
					isSelected: false,
					href: step.href,
					className: isAi
						? "group flex items-center gap-3 rounded-md border border-primary-a4 bg-primary-a1/50 px-2 py-2 text-sm font-medium text-foreground outline-none hover:bg-primary-a2/60 active:bg-primary-a2/60 focus-visible:ring-2 focus-visible:ring-ring"
						: "group flex items-center gap-3 rounded-md px-2 py-2 text-sm text-foreground outline-none hover:bg-surface-sunken active:bg-surface-sunken focus-visible:ring-2 focus-visible:ring-ring",
				})
					.on("click", onStep)
					.children(
						isAi
							? Icon(h, "MagicShieldIcon", { size: 16, className: "shrink-0 text-primary" })
							: h.span.attrs({
									"aria-hidden": "true",
									class: "size-4 shrink-0 rounded-full border border-dashed border-foreground-faint group-hover:border-solid group-hover:border-border-strong",
								}),
						h.span.class("min-w-0 flex-1 leading-snug").children(step.title),
						isAi && Badge(h, { variant: "outline", size: "xs", pill: true }).children("AI"),
						step.optional && OptionalTag(h),
						Icon(h, "ArrowRightIcon", {
							size: 14,
							className: isAi
								? "shrink-0 text-primary"
								: "shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground",
						}),
					),
			)
}

const PanelFooter = <M>(
	h: Html.H<M>,
	inputs: ChecklistInputs,
	messages: ChecklistMessages<M>,
	isClaimed: boolean,
	timeLeft: string | null,
) => {
	const { checklist } = inputs
	if (isClaimed)
		return [
			Typography(h, { tone: "muted" }).children("You're all set."),
			Button(h, { size: "sm" }, ["Done"]).on("click", messages.done),
		]
	if (checklist.status === "claimable")
		return inputs.canClaim
			? [
					Typography(h, { tone: inputs.claimError !== null ? "error" : "muted" }).children(
						inputs.claimError ?? "Every step is done.",
					),
					Button(h, { size: "sm", isLoading: inputs.isClaimPending }, [
						"Claim ",
						credits(checklist),
						" credits",
					]).on("click", messages.claim),
				]
			: [
					Typography(h, { tone: "muted" }).children(
						"All done. Ask an organization admin to claim the credits.",
					),
				]
	return [
		Typography(h, { tone: "muted", numeric: true }).children(
			String(checklist.completed_count),
			" of ",
			String(checklist.total_count),
			" done",
		),
		timeLeft !== null &&
			HStack(h, {
				gap: "1",
				align: "center",
				inline: true,
				as: "span",
				className: "tabular-nums text-muted-foreground",
			}).children(Icon(h, "ClockIcon", { size: 12 }), timeLeft),
	]
}

/** The reward, the progress meter, the steps and the footer. */
export const ChecklistPanel = <M>(h: Html.H<M>, inputs: ChecklistInputs, messages: ChecklistMessages<M>) => {
	const { checklist } = inputs
	const isClaimed = inputs.isJustClaimed || checklist.status === "claimed"
	const deadlineMs = deadlineOf(checklist)
	const timeLeft = deadlineMs === null ? null : formatRemaining(Num.subtract(deadlineMs, inputs.nowMs))
	const progress =
		checklist.total_count === 0 ? 0 : Num.divideUnsafe(checklist.completed_count, checklist.total_count)
	const amount = credits(checklist)
	return h.div.children(
		h.div.class("relative space-y-3 border-b px-4 pt-4 pb-3").children(
			HStack(h, { gap: "3", align: "start" }).children(
				HStack(h, {
					align: "center",
					justify: "center",
					as: "span",
					className:
						"size-9 shrink-0 rounded-lg border border-border bg-surface-strong text-foreground",
				}).children(Icon(h, isClaimed ? "CircleCheckIcon" : "StarIcon", { size: 18 })),
				h.div.class("min-w-0 space-y-1").children(
					Heading(h, { level: 3, variant: "section" }).children(
						isClaimed ? `${amount} in credits added` : `Get ${amount} in credits`,
					),
					Typography(h, {
						size: "xs",
						tone: "muted",
						as: "p",
						className: "leading-relaxed",
					}).children(
						isClaimed
							? `${amount} in credits applied. It comes off your next invoice.`
							: "Finish these within 14 days of creating your organization, then claim the credits.",
					),
				),
			),
			Meter(h, { value: progress, minVisible: 0, tone: "live", track: "tone" }),
		),
		h.ol
			.class("space-y-0.5 p-2")
			.children(
				...Arr.map(checklist.steps, (step) =>
					StepRow(h, resolveStep(step, inputs.hasSmartAlerts === true), messages.step),
				),
			),
		HStack(h, {
			gap: "3",
			align: "center",
			justify: "between",
			className: "border-t px-4 py-3 text-xs",
		}).children(...PanelFooter(h, inputs, messages, isClaimed, timeLeft)),
	)
}

/** The pill's label: the claim, or the countdown to the deadline. */
export const PillLabel = <M>(h: Html.H<M>, checklist: V2OnboardingChecklist, nowMs: number) => {
	const deadlineMs = deadlineOf(checklist)
	return checklist.status === "claimable" || deadlineMs === null
		? h.span.children("Claim ", credits(checklist), " credits")
		: Typography(h, { numeric: true }).children(formatRemaining(Num.subtract(deadlineMs, nowMs)))
}

/** The pill shows while the window is open, or on the beat after a claim in this popover. */
export const isPillShown = (
	checklist: V2OnboardingChecklist,
	nowMs: number,
	isJustClaimed: boolean,
): boolean => {
	const isActive = checklist.status === "in_progress" || checklist.status === "claimable"
	const deadlineMs = deadlineOf(checklist)
	const isWindowOpen = checklist.status === "claimable" || (deadlineMs !== null && deadlineMs >= nowMs)
	return isJustClaimed || (isActive && isWindowOpen)
}

// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/quick-start`'s frame: the header (brand, progress trail, the account cluster), the scrolling step
 * column with its pinned footer, and the preview card over the dithered backdrop. As
 * `page/onboarding/quick-start-view`'s `shell`.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { ActionBar } from "@maple/views/kit/ActionBar"
import { AnswerTrail } from "@maple/views/kit/AnswerTrail"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Layer } from "@maple/views/kit/Layer"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Array as Arr } from "effect"
import { BUILD_STEPS, type QuickStartState, type StepId } from "../../../model/onboarding/quick-start-state"
import {
	DitherBackdrop,
	HEADER_BAND_CLASS,
	OnboardingBrand,
	STEP_FOOTER_LAYOUT,
} from "../../../kit/OnboardingParts"
import { QuickStartMessage } from "./messages"

type H = Html.H<QuickStartMessage>

/** A step's column: side padding on everything but its footer, which pads itself. */
export const STEP_BODY_CLASS =
	"flex flex-1 flex-col gap-7 pt-4 [&>:not(:last-child)]:px-6 sm:[&>:not(:last-child)]:px-12 lg:[&>:not(:last-child)]:px-16"

/** A fade out of blur as each step mounts (`theme.css`); keyed, so a new step plays it again. */
const ENTER_CLASS = "onboarding-enter"

export type ScreenStep = StepId | "region"

/** How far the backdrop has spread by each step (`/org-required` starts it at 0.55). */
const REACH = {
	region: "0.6",
	plan: "0.7",
	stack: "0.85",
	connect: "1.0",
	live: "1.15",
	team: "1.35",
	sources: "1.15",
} as const satisfies Record<ScreenStep, string>

export const MotionStep = <M, R = never>(h: Html.H<M>, step: string, child: View.Input<M, R>) =>
	h.div.key(step).class(cn("flex flex-1 flex-col", ENTER_CLASS)).children(child)

type TrailItem = Readonly<{
	label: string
	answer: string | null
	isCurrent: boolean
	/** A done step that can be reopened: its answer goes back to that step. */
	to: StepId | null
}>

/** The quiet progress line: done steps show their answer and reopen it, the current one is underlined. */
const Trail = (h: H, items: ReadonlyArray<TrailItem>) =>
	h.nav.attrs({ "aria-label": "Onboarding progress", class: "hidden md:flex" }).children(
		AnswerTrail(h, {
			label: "Onboarding steps",
			steps: Arr.map(items, (item) => ({
				label: item.label,
				state: item.isCurrent ? "current" : item.answer === null ? "next" : "done",
				answer: item.answer,
				onClick: item.to === null ? null : QuickStartMessage.ClickedBack({ to: item.to }),
			})),
		}),
	)

export type TrailInputs = Readonly<{ orgName: string; hasPlan: boolean }>

const trailOf = (state: QuickStartState, inputs: TrailInputs, step: ScreenStep): ReadonlyArray<TrailItem> => {
	// Safesight: its name, its plan, then the sources step.
	if (BUILD_STEPS.includes("sources"))
		return [
			{ label: "Name", answer: inputs.orgName, isCurrent: false, to: null },
			{ label: "Plan", answer: inputs.hasPlan ? "Plan" : null, isCurrent: step === "plan", to: null },
			{ label: "Sources", answer: null, isCurrent: step === "sources", to: null },
		]
	const picks = state.stack.languages.length + state.stack.platforms.length
	// A done step other than the one on screen shows its answer and can be reopened.
	// The region step holds the others back, so nothing reopens from it.
	const done = (id: StepId, answer: string): Pick<TrailItem, "answer" | "to"> =>
		state.completedSteps[id] === true && step !== id
			? { answer, to: step === "region" ? null : id }
			: { answer: null, to: null }
	return [
		{ label: "Name", answer: inputs.orgName, isCurrent: false, to: null },
		// A held plan skips its step, so there is nothing to reopen.
		{ label: "Plan", answer: inputs.hasPlan ? "Plan" : null, isCurrent: step === "plan", to: null },
		{
			label: "Stack",
			...done("stack", picks === 0 ? "Skipped" : `${picks} picked`),
			isCurrent: step === "stack",
		},
		{ label: "Connect", ...done("connect", "Connect"), isCurrent: step === "connect" },
		{ label: "Live", ...done("live", "Live"), isCurrent: step === "live" },
		{ label: "Team", ...done("team", "Team"), isCurrent: step === "team" },
	]
}

export type ShellOptions = Readonly<{
	state: QuickStartState
	trail: TrailInputs
	step: ScreenStep
	/** What the root puts beside the trail: the org switcher and the user menu. */
	account: View.Input<QuickStartMessage>
	/** The step's preview; without one the step takes the whole width. */
	aside: View.Input<QuickStartMessage> | null
}>

const Backdrop = (h: H, reach: string, hasAside: boolean) =>
	Layer(h, { clip: true })
		.attr("aria-hidden", "true")
		.children(
			DitherBackdrop(
				h,
				reach,
				!hasAside && "opacity-60 [mask-image:linear-gradient(to_right,black,transparent_14%)]",
			).attr("aria-hidden", "true"),
		)

const Header = (h: H, options: ShellOptions) =>
	HStack(h, {
		gap: "4",
		align: "center",
		justify: "between",
		as: "header",
		className: HEADER_BAND_CLASS,
	}).children(
		OnboardingBrand(h, false),
		HStack(h, { gap: "3" }).children(
			Trail(h, trailOf(options.state, options.trail, options.step)),
			options.account,
		),
	)

const Aside = (h: H, options: ShellOptions, aside: View.Input<QuickStartMessage>) =>
	h.div
		.class("relative hidden h-dvh flex-1 border-l border-border bg-sidebar lg:block")
		.children(
			Backdrop(h, REACH[options.step], true),
			VStack(h, { className: "absolute inset-0 overflow-y-auto overscroll-contain p-14" }).children(
				h.div
					.key(options.step)
					.class(
						cn(
							"relative m-auto w-full max-w-[540px] rounded-md border border-border bg-sidebar p-5",
							"onboarding-enter-preview",
						),
					)
					.children(aside),
			),
		)

/**
 * One screen high: the header stays, only the step scrolls (its footer pinned to the bottom), and the
 * preview with its backdrop stays put, scrolling on its own when it is taller than the window.
 */
export const Shell = <R = never>(
	h: H,
	options: ShellOptions,
	...children: ReadonlyArray<View.Input<QuickStartMessage, R>>
) => {
	const hasAside = options.aside !== null
	return HStack(h, {
		align: "stretch",
		className: "relative h-dvh overflow-hidden bg-background text-foreground",
	}).children(
		!hasAside && Backdrop(h, REACH[options.step], false),
		h.div
			.class(
				cn(
					"relative z-10 flex h-dvh min-w-0 flex-col",
					hasAside ? "w-full lg:w-[760px] lg:shrink-0" : "flex-1",
				),
			)
			.children(
				Header(h, options),
				h.main
					.class("flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain")
					.children(...children),
			),
		options.aside !== null && Aside(h, options, options.aside),
	)
}

const BackButton = (h: H, to: StepId) =>
	Button(h, { variant: "ghost" }, [Icon(h, "ArrowLeftIcon"), "Back"]).on(
		"click",
		QuickStartMessage.ClickedBack({ to }),
	)

/** The step's actions on the right, with a Back button on the left when there is a step before it. */
export const StepFooter = (
	h: H,
	actions: ReadonlyArray<View.Content<QuickStartMessage>>,
	back: StepId | null = null,
) =>
	ActionBar(h, {
		label: "Step actions",
		as: "footer",
		className: STEP_FOOTER_LAYOUT,
		leading: back === null ? [] : [BackButton(h, back)],
		actions,
	})

export { BackButton }

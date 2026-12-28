/**
 * The connect step (the coding-agent prompt, providers, the by-hand guide, the test trace) and its
 * preview of what has reached Maple so far. The two ways that work best come first.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { CollapsibleView } from "@maple/views/kit/Collapsible"
import { DisclosureChevron } from "@maple/views/kit/DisclosureChevron"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TabsView } from "@maple/views/kit/Tabs"
import { Typography } from "@maple/views/kit/Typography"
import { presenceOf, type TelemetrySignalKind } from "@maple/views/data/signal-presence"
import { Array as Arr, Option } from "effect"
import * as GuidedSetup from "../../../kit/guided-setup"
import { TEST_TRACE_SERVICE } from "../../../kit/own-services"
import {
	frameworkForLanguage,
	languageDocsOf,
	STACK_LANGUAGES,
	STACK_PLATFORMS,
	type StackPlatform,
} from "../model/onboarding-stack"
import type { QuickStartState } from "../model/quick-start-state"
import { AGENT_COPY, ConnectInstructions, FrameworkPicker } from "../../../kit/GuidedSetup"
import { SwitchRow } from "../../../kit/SwitchRow"
import { ToolMark } from "../../migration/ToolMark"
import { QuickStartMessage } from "./messages"
import type { ConnectData, ConnectKeys as ConnectKeysSchema, SetupEmail } from "./model"
import { NoteRow, SetupEmailButton, SetupEmailText, SetupLinkButton } from "./SetupEmail"
import { STEP_BODY_CLASS, StepFooter } from "./Shell"
import {
	GOOD_TEXT_CLASS,
	PreviewHeadline,
	StepFooterHint,
	StepLede,
	statusTextClass,
} from "../../../kit/OnboardingParts"

type H = Html.H<QuickStartMessage>

export type ConnectKeys = typeof ConnectKeysSchema.Type

export const keysOf = (keys: ConnectKeys): GuidedSetup.SetupKeys =>
	keys._tag === "Ready" ? keys : GuidedSetup.NO_KEYS

/** The move from other tools: whether it is asked for, and whether a copied prompt started it. */
export type Migrating = Readonly<{ isOn: boolean; isStarted: boolean }>

export type ConnectInputs<R> = Readonly<{
	state: QuickStartState
	connect: ConnectData
	/** `null` where it cannot be sent: the link alone is offered. */
	setupEmail: SetupEmail | null
	keys: ConnectKeys
	/** The coding-agent prompt and its run (its own component). */
	agentPrompt: View.Content<QuickStartMessage, R>
	/** `null` outside the `migrations` rollout: then nothing here mentions it. */
	migrating: Migrating | null
	/** Push sources made after their sheet was dismissed: their one-time token is still there. */
	resumable: ReadonlyArray<StackPlatform>
	/** This page's address, for the phone note's Copy link. */
	setupLink: string
	/** A signal is arriving or a provider is connected (`hasConnectArrived`): Continue opens. */
	hasArrived: boolean
	/** The org's own telemetry is arriving (`hasOwnData`), not only a provider connected. */
	hasData: boolean
	/** The first presence read is still out (`isConnectPending`): "later" waits for it. */
	isPending: boolean
}>

const ProviderRow = <R>(h: H, inputs: ConnectInputs<R>, platform: StackPlatform) => {
	const item = STACK_PLATFORMS[platform]
	const isConnected = inputs.connect.connected[platform] === true
	return HStack(h, { align: "center", as: "li", className: "gap-3.5 px-4 py-3.5" }).children(
		HStack(h, {
			align: "center",
			justify: "center",
			as: "span",
			className: "size-9 shrink-0 rounded-md border border-border",
		})
			.attr("aria-hidden", "true")
			.children(Icon(h, item.icon, { size: 18 })),
		VStack(h, { gap: "0.5", shrink: true, grow: true }).children(
			Typography(h, { size: "sm", weight: "medium" }).children(item.label),
			Typography(h, { size: "xs", tone: "muted" }).children(item.description),
		),
		isConnected
			? HStack(h, { gap: "3" }).children(
					HStack(h, {
						gap: "1.5",
						align: "center",
						as: "span",
						className: GOOD_TEXT_CLASS,
					}).children(Icon(h, "CircleCheckIcon", { size: 14 }), "Connected"),
					inputs.resumable.includes(platform) &&
						Button(h, { variant: "ghost", size: "sm" }, ["Show token"])
							.attr("aria-label", `Show the ${item.label} token`)
							.on("click", QuickStartMessage.ClickedSetUp({ platform })),
				)
			: Button(h, { variant: "outline", size: "sm" }, ["Set up"])
					.attr("aria-label", `Set up ${item.label}`)
					.on("click", QuickStartMessage.ClickedSetUp({ platform })),
	)
}

/** The footer's waiting hint, which the closed Continue is described by. */
const LISTENING_HINT_ID = "quick-start-listening"

const TEST_TRACE_NOTE = {
	Idle: "Not ready to touch your app? Send one request from this page and watch it arrive.",
	Sending: "Sending…",
	// It proves the key and endpoint, not the app: say so, since Continue stays closed after it.
	Sent: `Sent as ${TEST_TRACE_SERVICE}. It takes a few minutes to show in Traces. Continue opens once your own app sends data.`,
} as const

/** Below `sm` only: wiring an app up takes the machine its code is on, so the setup goes there. */
const ComputerNote = (h: H, setupLink: string, setupEmail: SetupEmail | null) =>
	// Wrapped, so the column's side padding lands outside the row's border, not inside it.
	h.div
		.class("sm:hidden")
		.children(
			NoteRow(h).children(
				SetupEmailText(
					h,
					setupEmail ?? { _tag: "Idle" },
					setupEmail === null
						? "Adding Maple to your app takes the computer your code is on. Open this link there."
						: "Adding Maple to your app takes the computer your code is on. Send the setup there.",
				),
				setupEmail !== null && SetupEmailButton(h, setupEmail, "connect_step"),
				SetupLinkButton(h, setupLink),
			),
		)

/** "Send test trace": proves the key and endpoint before any app is wired up. */
const TestTraceRow = (h: H, connect: ConnectData, keys: ConnectKeys) => {
	const apiKey = GuidedSetup.serverKey(keysOf(keys))
	const { testTrace } = connect
	const send = Button(
		h,
		{
			variant: "outline",
			size: "sm",
			isLoading: testTrace._tag === "Sending",
			isDisabled: apiKey === null,
		},
		[testTrace._tag === "Sent" ? "Send another" : "Send test trace"],
	)
	return NoteRow(h).children(
		testTrace._tag === "Failed"
			? Typography(h, { size: "xs", tone: "error", as: "p", className: "min-w-48 flex-1" })
					.attr("role", "alert")
					.children(testTrace.message)
			: Typography(h, { size: "xs", tone: "muted", as: "p", className: "min-w-48 flex-1" })
					.attr("aria-live", "polite")
					.children(TEST_TRACE_NOTE[testTrace._tag]),
		apiKey === null ? send : send.on("click", QuickStartMessage.ClickedSendTestTrace({ apiKey })),
	)
}

/** Deduplicated languages by resolved SDK framework, preserving the user's pick order. */
const uniqueStackLanguages = (state: QuickStartState) => {
	const seenFrameworks = new Set<string>()
	return Arr.filter(state.stack.languages, (language) => {
		const fw = frameworkForLanguage(language)
		if (seenFrameworks.has(fw)) return false
		seenFrameworks.add(fw)
		return true
	})
}

/** The packages and code for the picked languages, for whoever would rather not use an agent. */
const ByHandGuide = <R>(h: H, inputs: ConnectInputs<R>, docs: ReturnType<typeof languageDocsOf>) => {
	const { state, connect } = inputs
	const uniqueLanguages = uniqueStackLanguages(state)
	const frameworks = Arr.map(uniqueLanguages, frameworkForLanguage)
	const preferredFramework = state.selectedFramework ?? "nodejs"
	const activeFramework =
		frameworks.length > 0 && !Arr.contains(frameworks, preferredFramework)
			? (frameworks[0] ?? "nodejs")
			: preferredFramework
	const instructions = ConnectInstructions(h, {
		framework: activeFramework,
		keys: keysOf(inputs.keys),
		setupTab: connect.setupTab,
		packageTab: connect.packageTab,
		onSetupTab: (value) => QuickStartMessage.PickedSetupTab({ value }),
		onPackageTab: (value) => QuickStartMessage.PickedPackageTab({ value }),
		onSnippetCopy: (snippet) => QuickStartMessage.CopiedSnippet({ snippet }),
		variant: "boxed",
		idBases: { setup: 60, packages: 70 },
		isManualOnly: true,
		...(docs !== undefined && frameworks.length === 1 && { docs }),
	})

	if (uniqueLanguages.length > 1) {
		return TabsView(h, {
			key: "language-tabs",
			idBase: 100,
			values: frameworks,
			selected: activeFramework,
			onSelect: (framework) => QuickStartMessage.PickedFramework({ framework }),
			ariaLabel: "Selected languages",
			variant: "default",
			labels: Arr.map(uniqueLanguages, (language) => STACK_LANGUAGES[language].label),
			tabContent: (value, label) => {
				const found = Arr.findFirst(
					uniqueLanguages,
					(language) => frameworkForLanguage(language) === value,
				)
				return Option.isSome(found)
					? [Icon(h, STACK_LANGUAGES[found.value].icon, { size: 13 }), label]
					: [label]
			},
			className: "flex flex-col gap-3",
			tabClassName: "gap-1.5",
			panelClassName: "mt-0",
			panel: () => (instructions === null ? [] : [instructions]),
		})
	}

	return VStack(h, { gap: "3" }).children(
		uniqueLanguages.length === 0 &&
			FrameworkPicker(h, {
				selected: activeFramework,
				compact: true,
				onSelect: (framework) => QuickStartMessage.PickedFramework({ framework }),
			}),
		instructions,
	)
}

const ByHandSection = <R>(h: H, inputs: ConnectInputs<R>) => {
	const isOpen = inputs.connect.isByHandOpen
	return CollapsibleView(
		h,
		{
			isOpen,
			onToggle: QuickStartMessage.ToggledByHand(),
			panelId: "quick-start-by-hand",
			trigger: [
				DisclosureChevron(h, { isOpen, direction: "right", size: 14 }),
				"Add it by hand instead",
			],
			triggerClassName:
				"flex items-center gap-2 rounded-sm text-sm text-muted-foreground outline-none hover:text-foreground active:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
			panelClassName: "pt-3",
		},
		[ByHandGuide(h, inputs, languageDocsOf(inputs.state.stack))],
	)
}

/** Providers that send data within minutes of a sign-in, offered while few are picked. */
const SUGGESTED_PLATFORMS: ReadonlyArray<StackPlatform> = ["cloudflare", "planetscale", "railway"]

/** The picked providers, then suggestions while fewer than three are picked. */
const providersOf = (picked: ReadonlyArray<StackPlatform>): ReadonlyArray<StackPlatform> =>
	picked.length >= SUGGESTED_PLATFORMS.length
		? picked
		: Arr.take(Arr.union(picked, SUGGESTED_PLATFORMS), SUGGESTED_PLATFORMS.length)

const KeysNote = (h: H, keys: ConnectKeys) =>
	keys._tag === "Denied"
		? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				"Ask an engineer or admin to copy your ingest key from Settings, Ingestion.",
			)
		: keys._tag === "Failed"
			? ErrorState(h, {
					variant: "inline",
					failure: keys.failure,
					title: "Couldn't read your ingest key",
					onRetry: QuickStartMessage.ClickedRetryKeys(),
				})
			: keys._tag === "Ready" && keys.privateKey === null
				? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"This is your organization's public key. It works from servers too. For production servers, an engineer or admin can give you the private key from Settings, Ingestion.",
					)
				: null

const MIGRATE_TOOLS = [
	["sentry", "Sentry"],
	["datadog", "Datadog"],
	["posthog", "PostHog"],
	["signoz", "SigNoz"],
] as const

/** Moving over is part of the same prompt, so it is a switch on it and not a second way in. */
const MigrateSwitch = (h: H, isOn: boolean) =>
	SwitchRow(h, {
		id: "quick-start-migrate",
		label: "Move over from my current tools too",
		description:
			"Dashboards, alerts, issues and history, from any tool. You see the price before anything is imported.",
		isChecked: isOn,
		onToggle: QuickStartMessage.ToggledMigrating(),
		framed: true,
		className: isOn ? "bg-muted" : undefined,
	}).children(
		HStack(h, { gap: "4", wrap: true }).children(
			Arr.map(MIGRATE_TOOLS, ([tool, name]) =>
				HStack(h, { gap: "1.5", align: "center", as: "span", className: "text-xs" }).children(
					ToolMark(h, tool, name),
					name,
				),
			),
		),
	)

const continueActions = (h: H, hint: string, skipsLive: boolean) => [
	StepFooterHint(h).attr("role", "status").children(hint),
	Button(h, { size: "lg" }, ["Continue", Icon(h, "ArrowRightIcon", { size: 16 })]).on(
		"click",
		QuickStartMessage.ClickedContinue({ step: "connect", skipsLive }),
	),
]

export const ConnectStep = <R>(h: H, inputs: ConnectInputs<R>) => {
	const { state, connect, migrating } = inputs
	const isMigrating = migrating?.isOn === true
	const isUnderway = isMigrating && migrating.isStarted
	return VStack(h, { grow: true, className: STEP_BODY_CLASS }).children(
		VStack(h, { gap: "2.5" }).children(
			Heading(h, { level: 1, variant: "display" }).children("Connect your stack"),
			StepLede(h).children(
				isMigrating
					? "Hand one prompt to your coding agent. It sets up Maple and moves over what you have today."
					: "Hand one prompt to your coding agent, or connect a provider. Either way the first data lands here in minutes.",
			),
		),
		ComputerNote(h, inputs.setupLink, inputs.setupEmail),
		VStack(h, { gap: "3", as: "section" }).children(
			Eyebrow(h, { variant: "label", as: "h2" }, ["Your app"]),
			Panel(h, { className: "gap-3 p-4" }).children(
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					isMigrating
						? "Paste this into Claude Code, Codex or Cursor, in the repo you want to move. Your agent opens a pull request, you merge it."
						: AGENT_COPY,
				),
				migrating !== null && MigrateSwitch(h, migrating.isOn),
				inputs.agentPrompt,
			),
			!isMigrating && KeysNote(h, inputs.keys),
			!isMigrating && ByHandSection(h, inputs),
		),
		VStack(h, { gap: "3", as: "section" }).children(
			Eyebrow(h, { variant: "label", as: "h2" }, ["Providers"]),
			DividedList(h, { as: "ul", className: "overflow-hidden bg-card" }).children(
				...Arr.map(providersOf(state.stack.platforms), (platform) =>
					ProviderRow(h, inputs, platform),
				),
			),
		),
		!isMigrating && h.div.children(TestTraceRow(h, connect, inputs.keys)),
		StepFooter(
			h,
			// Continue opens once something arrives; until then the way on is an explicit "later".
			inputs.hasArrived
				? // A connected provider opens the step too, and it is not data yet.
					continueActions(
						h,
						inputs.hasData ? "Data is arriving." : "Your provider is connected.",
						isUnderway,
					)
				: isUnderway
					? continueActions(h, "Your migration is started.", true)
					: [
							StepFooterHint(h)
								.attrs({ role: "status", id: LISTENING_HINT_ID })
								.children(
									isMigrating
										? "Copy the prompt to start."
										: "Listening for your first data.",
								),
							...(inputs.isPending
								? []
								: [
										Button(h, { variant: "ghost", size: "lg" }, [
											"I'll do this later",
										]).on("click", QuickStartMessage.ClickedDeferConnect()),
									]),
							// A phone has no room for both, and the closed one is not a way on.
							Button(h, { size: "lg", isDisabled: true, className: "max-sm:hidden" }, [
								"Continue",
								Icon(h, "ArrowRightIcon", { size: 16 }),
							]).attr("aria-describedby", LISTENING_HINT_ID),
						],
			"stack",
		),
	)
}

export const SIGNALS: ReadonlyArray<
	Readonly<{ signal: TelemetrySignalKind; label: string; waiting: string }>
> = [
	{ signal: "traces", label: "Traces", waiting: "Waiting for the first request" },
	{ signal: "logs", label: "Logs", waiting: "Waiting for the first log line" },
	{ signal: "metrics", label: "Metrics", waiting: "Waiting for the first data point" },
	{ signal: "sessions", label: "Sessions", waiting: "Waiting for the first browser session" },
]

const StatusText = (h: H, isGood: boolean, text: string) =>
	h.span.class(statusTextClass(isGood)).children(text)

/** What has reached Maple so far, re-read every few seconds while the step shows. */
export const ConnectPreview = (
	h: H,
	orgName: string,
	connect: ConnectData,
	state: QuickStartState,
	isMigrating: boolean,
) => {
	const rows = Arr.map(SIGNALS, (entry) => ({
		...entry,
		presence: presenceOf(connect.presence, entry.signal),
	}))
	const arriving = Arr.filter(rows, (row) => row.presence.status === "present").length
	return VStack(h, { gap: "4" })
		.attr("aria-live", "polite")
		.children(
			HStack(h, { gap: "3", align: "end", justify: "between" }).children(
				VStack(h, { gap: "1" }).children(
					Eyebrow(h, { variant: "label" }, [`Arriving in ${orgName}`]),
					PreviewHeadline(h).children(
						arriving === 0
							? "Waiting for your first data"
							: `${arriving} of ${rows.length} signals arriving`,
					),
				),
				Badge(h, { variant: "meta", size: "dense", className: "gap-1.5 px-2" }).children(
					StatusDot(h, { tone: "ok" }),
					"Listening",
				),
			),
			DividedList(h, { as: "ul", className: "overflow-hidden bg-background" }).children(
				...Arr.map(rows, (row) =>
					HStack(h, { gap: "3", as: "li", className: "px-4 py-3" }).children(
						h.span.class("flex-1 text-sm").children(row.label),
						StatusText(
							h,
							row.presence.status === "present",
							row.presence.status === "present"
								? "Receiving"
								: row.presence.status === "loading"
									? "Checking"
									: row.waiting,
						),
					),
				),
				isMigrating &&
					HStack(h, { gap: "3", as: "li", className: "px-4 py-3" }).children(
						h.span.class("flex-1 text-sm").children("Your history"),
						StatusText(h, false, "After you merge the pull request"),
					),
				...Arr.map(state.stack.platforms, (platform) =>
					HStack(h, { gap: "3", as: "li", className: "px-4 py-3" }).children(
						HStack(h, { align: "stretch", as: "span" })
							.attr("aria-hidden", "true")
							.children(Icon(h, STACK_PLATFORMS[platform].icon, { size: 14 })),
						h.span.class("flex-1 text-sm").children(STACK_PLATFORMS[platform].label),
						StatusText(
							h,
							connect.connected[platform] === true,
							connect.connected[platform] === true ? "Connected" : "Not connected yet",
						),
					),
				),
			),
		)
}

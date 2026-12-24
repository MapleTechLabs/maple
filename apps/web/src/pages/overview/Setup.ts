/** The setup checklist: Clerk mode's "Connect your app" card, then the first-trace celebration. */
import type { Html } from "effect/ui/html"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { Card, CardPanel } from "@maple/views/kit/Card"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { DisclosureChevron } from "@maple/views/kit/DisclosureChevron"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { ListRow } from "@maple/views/kit/ListRow"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { styleText } from "@maple/views/kit/style-text"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import { TimeWindow } from "../../data/time-range"
import { NO_KEYS, serverKey } from "../../kit/guided-setup"
import { isOwnService, TEST_TRACE_SERVICE } from "../../kit/own-services"
import type { FrameworkId } from "../../kit/sdk-snippets"
import { getOnboardingSetupHint } from "../onboarding/model/onboarding-intent"
import type { OnboardingRole } from "../onboarding/model/onboarding-role"
import { QuickStartState } from "../onboarding/model/quick-start-state"
import { AgentHandoff } from "../onboarding/quick-start/AgentHandoff"
import { TestTrace } from "../onboarding/quick-start/model"
import { ingestUrl } from "../../platform/ingest-url"
import { AppRoute, hrefOf } from "../../route"
import { ConnectInstructions, FrameworkPicker } from "../../kit/GuidedSetup"
import type { SetupKeys } from "../../queries/overview"
import { SetupServiceRow } from "./data"
import { OverviewMessage } from "./messages"
import { KeysNote } from "../../kit/KeysNote"

export const SetupModel = Schema.Struct({
	/** `maple-onboarding-v6-<org>`, the quick-start state's storage key. */
	storageKey: Schema.String,
	/** The card's own edits to the stored state; `null` reads the stored one (`withStoredState`). */
	state: Schema.NullOr(QuickStartState),
	isPrivateKeyVisible: Schema.Boolean,
	setupTab: Schema.String,
	packageTab: Schema.String,
	testTrace: TestTrace,
	/** The last hour as the latest poll resolved it; `null` reads the page's entry or Reload window. */
	pollWindow: Schema.NullOr(TimeWindow),
	/** The last services a read found: a later failed poll keeps them, so the card does not un-detect them. */
	found: Schema.NullOr(Schema.Array(SetupServiceRow)),
})
export type SetupModel = typeof SetupModel.Type

export const initSetup = (storageKey: string): SetupModel => ({
	storageKey,
	state: null,
	isPrivateKeyVisible: false,
	setupTab: "install",
	packageTab: "npm",
	testTrace: { _tag: "Idle" },
	pollWindow: null,
	found: null,
})

/** The card with its quick-start state: its own edits, else the stored one once read; `null` before. */
export const withStoredState = (
	setup: SetupModel,
	stored: AsyncResult.AsyncResult<QuickStartState>,
): SetupModel =>
	setup.state !== null || !AsyncResult.isSuccess(stored) ? setup : { ...setup, state: stored.value }

/** What the card reads beside its Model: the keys, the last hour's services and trace presence. */
export type SetupData = Readonly<{
	keys: AsyncResult.AsyncResult<SetupKeys>
	services: AsyncData.AsyncData<ReadonlyArray<SetupServiceRow>, LoadFailure>
	/** Traces reached the org before; `null` until presence settles, so no card flashes first. */
	hasTraces: boolean | null
	/** Presence could not say, so `hasTraces` is a guess the services must confirm. */
	isPresenceUnknown: boolean
}>

const ROLE_DEFAULT_FRAMEWORK = {
	backend: "nodejs",
	frontend: "nextjs",
	devops_sre: "otel",
	eng_leader: "nodejs",
	founder: "nextjs",
	other: "nodejs",
} as const satisfies { readonly [Role in OnboardingRole]: FrameworkId }

/** The card renders (and polls) once the state is read and the checklist is not dismissed. */
export const isMounted = (model: SetupModel): boolean =>
	model.state !== null && !model.state.checklistDismissed

/** The picked framework, else the role's default. */
export const frameworkOf = (state: QuickStartState): string =>
	state.selectedFramework ??
	(state.qualifyAnswers.role === null ? "nodejs" : ROLE_DEFAULT_FRAMEWORK[state.qualifyAnswers.role])

const servicesOf = (data: SetupData): ReadonlyArray<SetupServiceRow> =>
	AsyncData.getOrElse(data.services, (): ReadonlyArray<SetupServiceRow> => [])

/** The org's own services; seeded `demo-` ones and onboarding's test trace do not count. */
export const realServices = (data: SetupData): ReadonlyArray<SetupServiceRow> =>
	Arr.filter(servicesOf(data), (row) => isOwnService(row.serviceName))

/** Traces arrived, but only onboarding's test trace: the app itself is still to connect. */
const hasOnlyTestTraces = (data: SetupData): boolean =>
	data.hasTraces === true &&
	realServices(data).length === 0 &&
	Arr.some(servicesOf(data), (row) => row.serviceName === TEST_TRACE_SERVICE)

/** The card polls only while it waits for the first real service: the celebration needs no reads. */
export const isPolling = (model: SetupModel, data: SetupData): boolean =>
	isMounted(model) &&
	realServices(data).length === 0 &&
	(data.hasTraces !== true || hasOnlyTestTraces(data))

/** What the card shows. `Undecided` could still go any way, so the page holds the cards below it. */
export type ChecklistState = "Hidden" | "Undecided" | "Connected" | "Waiting"

export const checklistStateOf = (model: SetupModel | null, data: SetupData): ChecklistState => {
	if (model === null) return "Hidden"
	if (model.state === null) return "Undecided"
	if (model.state.checklistDismissed) return "Hidden"
	if (realServices(data).length > 0) return "Connected"
	if (data.hasTraces === null) return "Undecided"
	if (hasOnlyTestTraces(data)) return "Waiting"
	if (data.hasTraces === false && !data.isPresenceUnknown) return "Waiting"
	// Traces arrived once, or nobody can say: only the last hour's services tell which card fits.
	if (AsyncData.hasData(data.services)) return data.isPresenceUnknown ? "Waiting" : "Hidden"
	return AsyncData.isFailure(data.services) ? "Hidden" : "Undecided"
}

/** The first read's failure while the card is mounted; the page's error strip shows it. */
export const setupFailure = (model: SetupModel, data: SetupData): LoadFailure | undefined =>
	isMounted(model) && AsyncData.isFailure(data.services) ? data.services.error : undefined

/** The celebration's explore: the traces of the first real service. */
export const exploreHref = (data: SetupData): string => {
	const first = Arr.head(realServices(data))
	return hrefOf(
		AppRoute.Traces({
			search: Option.match(first, {
				onNone: () => ({}),
				onSome: (row) => ({ services: [row.serviceName], rootOnly: false }),
			}),
		}),
	)
}

type H = Html.H<OverviewMessage>

/** Neither key could be read. */
const KeysUnavailable = (h: H) =>
	KeysNote(h).children(
		"Couldn't read your ingest keys. Try again in a minute, or ask an engineer or admin to copy one from ",
		TextLink(h, {
			href: hrefOf(AppRoute.Settings({ search: { tab: "ingestion" } })),
			tone: "foreground",
			weight: "medium",
			className: "underline hover:no-underline active:no-underline",
		}).children("Settings → Ingestion"),
		".",
	)

/** The endpoint and the private key beside the tabs. */
const Credentials = (h: H, model: SetupModel, keys: AsyncResult.AsyncResult<SetupKeys>) => {
	const ready = AsyncResult.isSuccess(keys) ? keys.value : null
	return h.div.class("space-y-3").children(
		Eyebrow(h, { variant: "label" }, ["Credentials"]),
		CopyableField(h, { id: "setup-ingest-endpoint", label: "Ingest endpoint", value: ingestUrl }),
		ready?._tag === "Denied"
			? KeysUnavailable(h)
			: ready?._tag === "Failed"
				? ErrorState(h, {
						variant: "inline",
						failure: ready.failure,
						title: "Couldn't load ingest keys",
					})
				: ready === null || ready.privateKey === ""
					? h.div
							.key("loading")
							.class("space-y-1")
							.children(
								Typography(h, { size: "xs", tone: "muted" }).children("Private ingest key"),
								// The field is taller on phones, as every input is.
								Skeleton(h, { className: "h-9 w-full sm:h-8" }),
							)
					: CopyableField(h, {
							id: "setup-private-key",
							label: ready.privateKey === null ? "Public ingest key" : "Private ingest key",
							value: ready.privateKey ?? ready.publicKey,
							masked: {
								isVisible: model.isPrivateKeyVisible,
								onToggle: OverviewMessage.ClickedRevealPrivateKey(),
							},
						}),
	)
}

/** The guided setup: the stack picker, then credentials beside the boxed tabs. */
const GuidedSetup = (h: H, model: SetupModel, data: SetupData, framework: string) => {
	const ready = AsyncResult.isSuccess(data.keys) ? data.keys.value : null
	return h.div.class("space-y-4").children(
		FrameworkPicker(h, {
			selected: framework,
			compact: false,
			onSelect: (selected) => OverviewMessage.ClickedFramework({ framework: selected }),
		}),
		h.div.class("grid grid-cols-1 lg:grid-cols-[280px_1fr] gap-5").children(
			Credentials(h, model, data.keys),
			ConnectInstructions(h, {
				framework,
				keys: ready?._tag === "Ready" ? ready : NO_KEYS,
				setupTab: model.setupTab,
				packageTab: model.packageTab,
				onSetupTab: (value) => OverviewMessage.PickedSetupTab({ value }),
				onPackageTab: (value) => OverviewMessage.PickedPackageTab({ value }),
				variant: "boxed",
				agentPrompt: AgentHandoff(h, {
					key: "overview-agent-handoff",
					props: {
						surface: "overview_setup",
						publicKey: ready?._tag === "Ready" ? ready.publicKey : "",
						showsProgress: true,
						isCompact: false,
					},
				}),
			}),
		),
	)
}

/** "Listening for your first trace" + "Send test trace" while the card waits for data. */
const WatchingStrip = (h: H, model: SetupModel, keys: AsyncResult.AsyncResult<SetupKeys>) => {
	const ready = AsyncResult.isSuccess(keys) ? keys.value : null
	const apiKey = ready?._tag === "Ready" ? serverKey(ready) : null
	const { testTrace } = model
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
	return HStack(h, {
		gap: "3",
		align: "center",
		justify: "between",
		wrap: true,
		className: "rounded-md border border-dashed border-border px-4 py-3",
	}).children(
		HStack(h, { gap: "2.5", align: "center", className: "min-w-48 flex-1" }).children(
			StatusDot(h, { tone: testTrace._tag === "Failed" ? "crit" : "ok" }),
			testTrace._tag === "Failed"
				? Typography(h, { size: "xs", tone: "error" })
						.attr("role", "alert")
						.children(testTrace.message)
				: Typography(h, { size: "xs", tone: "muted" }).children(
						testTrace._tag === "Sent"
							? `Test trace sent as ${TEST_TRACE_SERVICE}. Still listening for your app's first trace…`
							: "Listening for your first trace",
					),
		),
		apiKey === null ? send : send.on("click", OverviewMessage.ClickedSendTestTrace({ apiKey })),
	)
}

/** The celebration, shown once non-demo telemetry is observed. */
const Celebration = (h: H, serviceName: string) =>
	Card(h, "shrink-0 overflow-hidden").children(
		CardPanel(h, "flex flex-wrap items-center gap-4 p-5").children(
			HStack(h, {
				align: "center",
				justify: "center",
				className: "size-10 shrink-0 rounded-lg bg-severity-info-a2 text-severity-info",
			}).children(Icon(h, "CircleCheckIcon", { size: 20 })),
			h.div.class("min-w-0 flex-1 basis-40").children(
				Typography(h, {
					size: "sm",
					weight: "medium",
					as: "p",
					className: "tracking-tight",
				}).children("First trace received"),
				Typography(h, {
					size: "xs",
					tone: "muted",
					as: "p",
					truncate: true,
					className: "mt-0.5",
				}).children(`${serviceName} is sending telemetry.`),
			),
			Button(h, { size: "sm", className: "gap-2 shrink-0 max-sm:order-last max-sm:w-full" }, [
				"Explore your traces",
				Icon(h, "ArrowRightIcon", {}),
			]).on("click", OverviewMessage.ClickedExploreTraces()),
			Button(h, { variant: "ghost", size: "sm", className: "size-8 p-0 shrink-0" }, [
				Icon(h, "XmarkIcon", {}),
			])
				.attr("aria-label", "Dismiss")
				.on("click", OverviewMessage.ClickedDismissCelebration()),
		),
	)

/** While waiting: the collapsible "Connect your app" card. */
const WaitingCard = (h: H, model: SetupModel, data: SetupData, state: QuickStartState) => {
	const isExpanded = state.checklistExpanded
	return Card(h, "shrink-0 overflow-hidden").children(
		HStack(h, { gap: "4", align: "center", justify: "between", className: "pr-3" }).children(
			ListRow(h, {
				as: "button",
				className: "flex-1 px-5 py-4 hover:bg-surface-sunken active:bg-surface-sunken",
				leading: HStack(h, {
					align: "center",
					justify: "center",
					as: "span",
					className: "size-9 rounded-lg border border-border bg-surface-strong text-foreground",
				}).children(Icon(h, "CodeIcon", { size: 16 })),
				title: "Connect your app to see real data",
				meta: getOnboardingSetupHint(state.qualifyAnswers.intents),
			}).on("click", OverviewMessage.ClickedToggleSetup()),
			HStack(h, { gap: "1", className: "shrink-0" }).children(
				IconButton(h, { size: "icon", label: isExpanded ? "Collapse" : "Expand" }, [
					DisclosureChevron(h, { isOpen: isExpanded, direction: "down" }),
				]).on("click", OverviewMessage.ClickedToggleSetup()),
				IconButton(h, { size: "icon", label: "Dismiss setup checklist" }, [
					Icon(h, "XmarkIcon", {}),
				]).on("click", OverviewMessage.ClickedDismissSetup()),
			),
		),
		h.div
			.class("grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none")
			.attr("style", styleText({ "grid-template-rows": isExpanded ? "1fr" : "0fr" }))
			.children(
				h.div
					.class("overflow-hidden")
					.children(
						CardPanel(h, "border-t p-5 space-y-5").children(
							GuidedSetup(h, model, data, frameworkOf(state)),
							WatchingStrip(h, model, data.keys),
						),
					),
			),
	)
}

/** The checklist for its state; `null` when there is none to show or nothing is known yet. */
export const SetupChecklist = (h: H, model: SetupModel | null, data: SetupData) => {
	const state = model?.state ?? null
	if (model === null || state === null) return null
	switch (checklistStateOf(model, data)) {
		case "Hidden":
		case "Undecided":
			return null
		case "Connected":
			return Celebration(
				h,
				Arr.join(
					Arr.map(Arr.take(realServices(data), 1), (row) => row.serviceName),
					"",
				),
			)
		case "Waiting":
			return WaitingCard(h, model, data, state)
	}
}

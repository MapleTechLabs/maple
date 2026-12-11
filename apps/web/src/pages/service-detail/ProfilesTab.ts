// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { emptyFrameClass } from "@maple/views/kit/empty.helpers"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import * as AsyncData from "@maple/views/data/async-data"
import { CodeBlock } from "../../kit/CodeBlock"
import { docsUrl } from "../../kit/docs"
import { ServiceDetailMessage as Message } from "./messages"
import { type Detail, profileInput } from "./state"
import type { ServiceProfile } from "./data"
import type { Html } from "effect/ui/html"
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
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import {
	ProfileFlamegraph,
	profileSummary,
	TopFunctionsTable,
} from "@maple/views/kit/profiles/ProfileFlamegraph"
import { Skeleton, SkeletonBlock } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

// The Profiles tab: where the service spent CPU in the window, as a flame chart and the functions
// that used the most. A service that sent no profiles gets the setting that turns profiling on.

type H = Html.H<Message>
type Profile = NonNullable<ServiceProfile>

const TOP_FUNCTIONS = 15

/** Names a profile read: its window and environment. */
const profileKeyOf = (input: ReturnType<typeof profileInput>) =>
	`${input.serviceName}|${input.startTime}|${input.endTime}|${input.deploymentEnv ?? ""}`

/** Rows of stack the tab's flame chart shows before it scrolls. */
export const PROFILE_CHART_ROWS = 22

/** The setting that turns profiling on, as the empty state shows it. */
export const PROFILING_SNIPPET = `import { Maple } from "@maple-dev/effect-sdk/server"

Maple.layer({ serviceName: "my-service", profiling: true })`

const loadingState = (h: H) =>
	VStack(h, { gap: "3" })
		.attrs({ "aria-busy": "true", "aria-label": "Loading the profile" })
		.children(
			HStack(h, { align: "center", justify: "between", gap: "3" }).children(
				Skeleton(h, { className: "h-4 w-28" }),
				Skeleton(h, { className: "h-3 w-64" }),
			),
			SkeletonBlock(h, { height: "48" }),
			Skeleton(h, { className: "h-4 w-28" }),
			SkeletonBlock(h, { height: "48" }),
		)

/** No profiles in the window: what the tab will show, and the one setting that sends them. */
const emptyState = (h: H) =>
	Empty(h, emptyFrameClass("solid")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "FireIcon")),
			EmptyTitle(h).children("No profiles in this window"),
			EmptyDescription(h).children(
				"Continuous profiling samples the CPU while this service runs and shows the functions it spent the time in.",
			),
		),
		EmptyContent(h, "max-w-xl").children(
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
				"Turn it on where the service builds its telemetry layer, with ",
				InlineCode(h).children("profiling: true"),
				". It runs on Node and Bun.",
			),
			CodeBlock(h, {
				code: PROFILING_SNIPPET,
				fileName: "telemetry.ts",
				lang: "ts",
				className: "w-full text-left",
				copyKey: "profiling-snippet",
			}),
			DocsLink(h, docsUrl("profiles"), "Profiling setup guide"),
		),
	)

const loaded = (h: H, model: Detail, profile: Profile, isWaiting: boolean) => {
	const input = { stacks: profile.stacks, totalValue: profile.totalValue }
	// A read for another window or environment opens on the whole flame graph.
	const profileKey =
		model.window === null ? "" : profileKeyOf(profileInput(model.serviceName, model.search, model.window))
	return h.section
		.class(cn(vstackClass({ gap: "3" }), refreshingClass(isWaiting)))
		.attr("aria-busy", isWaiting ? "true" : undefined)
		.children(
			HStack(h, { align: "baseline", justify: "between", gap: "3", wrap: true }).children(
				Heading(h, { level: 2, variant: "subsection" }).children(`Profile: ${profile.sampleType}`),
				Typography(h, { size: "xs", tone: "muted", numeric: true }).children(profileSummary(profile)),
			),
			ProfileFlamegraph(h, {
				key: "service-profile",
				props: {
					id: "service-profile",
					input,
					unit: profile.sampleUnit,
					scope: model.profileScope,
					maxRows: PROFILE_CHART_ROWS,
					profileKey,
				},
				onEmit: { RequestedScope: ({ scope }) => Message.PickedProfileScope({ scope }) },
			}),
			Heading(h, { level: 2, variant: "subsection" }).children("Top functions"),
			TopFunctionsTable(h, input, {
				unit: profile.sampleUnit,
				limit: TOP_FUNCTIONS,
				scope: model.profileScope,
			}),
		)
}

const body = (h: H, model: Detail, profile: ServiceProfile, isWaiting: boolean) =>
	profile === null ? emptyState(h) : loaded(h, model, profile, isWaiting)

/** The Profiles tab: skeleton, error (first read only), the setup state, or the chart and table. */
export const profilesTab = (h: H, model: Detail) =>
	AsyncData.match(model.profile, {
		onIdle: () => loadingState(h),
		onLoading: () => loadingState(h),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load the profile",
				onRetry: Message.ClickedRetry({ target: "Profile" }),
			}),
		// A failed reload keeps the last profile on screen.
		onStale: ({ data }) => body(h, model, data, false),
		onRefreshing: (profile) => body(h, model, profile, true),
		onSuccess: (profile) => body(h, model, profile, false),
	})

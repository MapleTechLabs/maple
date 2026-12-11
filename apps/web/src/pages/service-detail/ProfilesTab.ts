// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { emptyFrameClass } from "@maple/views/kit/empty.helpers"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import * as AsyncData from "@maple/views/data/async-data"
import { BILLING_HREF } from "../../kit/billing/ai-card-gate"
import type { ProfilesAccess } from "../../kit/billing/plan-gating"
import { CodeBlock } from "../../kit/CodeBlock"
import { docsUrl } from "../../kit/docs"
import { ServiceDetailMessage as Message } from "./messages"
import { hasProfileFilters, type ProfileDimension } from "./profile-filters"
import { type Detail, profileInput } from "./state"
import type { ServiceProfile } from "./data"
import type { Html } from "effect/ui/html"
import { Array as Arr, Option, String as Str } from "effect"
import { DocsLink } from "@maple/views/kit/DocsLink"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { DebouncedSearchInput } from "@maple/views/kit/DebouncedSearchInput"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import {
	ProfileFlamegraph,
	profileSummary,
	TopFunctionsTable,
} from "@maple/views/kit/profiles/ProfileFlamegraph"
import { SelectControl, selectOption } from "@maple/views/kit/SelectControl"
import { Skeleton, SkeletonBlock } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

// The Profiles tab: one sample type of the service's profiles in the window (CPU first), as a
// flame chart and the functions that used the most, narrowed to a process, pod, thread or attribute.
// A service that sent no profiles is told why: the plan refuses them, or profiling is not turned on.

type H = Html.H<Message>
type Profile = NonNullable<ServiceProfile>

const TOP_FUNCTIONS = 15

/** Names a profile read: its window, environment, sample type and filters. */
const profileKeyOf = (input: ReturnType<typeof profileInput>) =>
	Arr.join(
		[
			input.serviceName,
			input.startTime,
			input.endTime,
			input.deploymentEnv ?? "",
			input.sampleType ?? "",
			input.sampleUnit ?? "",
			input.serviceInstanceId ?? "",
			...Arr.map(input.attributes ?? [], (pair) => `${pair.key}=${pair.value}`),
		],
		"|",
	)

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

/**
 * Why the tab is empty, by what the ingest gateway does with this org's profiles: it refuses them
 * (HTTP 402) when the plan lacks profiling or a capped allowance is spent, so turning profiling on
 * in the service would change nothing.
 */
export const PROFILES_EMPTY_COPY = {
	unknown: {
		title: "No profiles in this window",
		body: "Continuous profiling samples the CPU while this service runs and shows the functions it spent the time in.",
	},
	allowed: {
		title: "No profiles in this window",
		body: "Your plan includes continuous profiling, and this service sent none in this window. Profiling samples the CPU while the service runs and shows the functions it spent the time in.",
	},
	not_on_plan: {
		title: "Continuous profiling is not on your plan",
		body: "Maple refuses profile uploads from this organization, so a service with profiling turned on still shows nothing here. Move to a plan that includes profiling, then turn it on in the service.",
		action: "View plans",
	},
	used_up: {
		// A trial's allowance is granted once and a plan's each month: the copy fits both.
		title: "The profile allowance is used up",
		body: "Maple refuses new profile uploads until the plan changes or a new allowance starts. Profiles received earlier are still here: pick a time range before the allowance ran out.",
		action: "Manage plan",
	},
} as const satisfies Record<ProfilesAccess, Readonly<{ title: string; body: string; action?: string }>>

/** The plan does not take profiles: say so, and where to change it. No setup snippet, it would not help. */
const refusedState = (h: H, access: "not_on_plan" | "used_up") =>
	Empty(h, emptyFrameClass("solid")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "FireIcon")),
			EmptyTitle(h).children(PROFILES_EMPTY_COPY[access].title),
			EmptyDescription(h).children(PROFILES_EMPTY_COPY[access].body),
		),
		EmptyContent(h).children(
			LinkButton(h, { size: "sm", href: BILLING_HREF }, [PROFILES_EMPTY_COPY[access].action]),
		),
	)

/** No profiles in the window and ingest takes them: the one setting that sends them. */
const setupState = (h: H, access: "unknown" | "allowed") =>
	Empty(h, emptyFrameClass("solid")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "FireIcon")),
			EmptyTitle(h).children(PROFILES_EMPTY_COPY[access].title),
			EmptyDescription(h).children(PROFILES_EMPTY_COPY[access].body),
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

/** A sample type as the picker names it: the type with its unit, since one type can come in two. */
export const sampleTypeLabel = (row: { readonly sampleType: string; readonly sampleUnit: string }) =>
	row.sampleUnit === "" ? row.sampleType : `${row.sampleType} (${row.sampleUnit})`

/** The sample types the service sent in the window; an option's value is its row's position. */
const typePicker = (h: H, profile: Profile) => {
	const picked = Arr.findFirstIndex(
		profile.sampleTypes,
		(row) => row.sampleType === profile.sampleType && row.sampleUnit === profile.sampleUnit,
	)
	return SelectControl(h, {
		id: "service-profile-type",
		value: Option.match(picked, { onNone: () => "", onSome: String }),
		entries: Arr.map(profile.sampleTypes, (row, index) =>
			selectOption(String(index), sampleTypeLabel(row)),
		),
		placeholder: sampleTypeLabel(profile),
		onChange: (value) =>
			Option.getOrUndefined(
				Option.map(Arr.get(profile.sampleTypes, Number(value)), (row) =>
					Message.PickedProfileType({ sampleType: row.sampleType, sampleUnit: row.sampleUnit }),
				),
			),
		size: "sm",
		ariaLabel: "Sample type",
	})
}

const DIMENSION_LABELS = {
	instance: { name: "Instance", every: "All instances" },
	pod: { name: "Pod", every: "All pods" },
	thread: { name: "Thread", every: "All threads" },
} as const satisfies Record<ProfileDimension, Readonly<{ name: string; every: string }>>

/** One filter select: the window's values, and the URL's own when the window no longer lists it. */
const dimensionPicker = (
	h: H,
	dimension: ProfileDimension,
	values: ReadonlyArray<string>,
	picked: string | undefined,
) => {
	const listed = Arr.sort(Arr.dedupe([...values, ...Arr.fromNullishOr(picked)]), Str.Order)
	return listed.length === 0
		? []
		: [
				SelectControl(h, {
					id: `service-profile-${dimension}`,
					value: picked ?? "",
					entries: [
						selectOption("", DIMENSION_LABELS[dimension].every),
						...Arr.map(listed, (value) => selectOption(value, value)),
					],
					onChange: (value) => Message.PickedProfileFilter({ dimension, value }),
					size: "sm",
					className: "max-w-56",
					ariaLabel: DIMENSION_LABELS[dimension].name,
				}),
			]
}

/** The filters: process, pod and thread where the window reported any, and one typed attribute. */
const filterBar = (h: H, model: Detail, profile: Profile) =>
	HStack(h, { align: "center", gap: "2", wrap: true })
		.attrs({ role: "group", "aria-label": "Profile filters" })
		.children(
			dimensionPicker(h, "instance", profile.dimensions.instances, model.search.profileInstance),
			dimensionPicker(h, "pod", profile.dimensions.pods, model.search.profilePod),
			dimensionPicker(h, "thread", profile.dimensions.threads, model.search.profileThread),
			DebouncedSearchInput(h, {
				key: `service-profile-attribute-${model.profileFilterResets}`,
				props: {
					id: "service-profile-attribute",
					value: model.search.profileAttr ?? "",
					size: "sm",
					className: "w-60",
					placeholder: "attribute=value",
					ariaLabel: "Filter by attribute, as key=value",
				},
				onEmit: { ChangedSearch: ({ value }) => Message.ChangedProfileAttribute({ value }) },
			}),
			hasProfileFilters(model.search)
				? [
						Button(h, { variant: "ghost", size: "sm" }, ["Clear filters"]).on(
							"click",
							Message.ClickedClearProfileFilters(),
						),
					]
				: [],
		)

/** The filters matched nothing: the controls stay, so one click undoes it. */
const noMatchState = (h: H, profile: Profile) =>
	Empty(h, emptyFrameClass("solid")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "FireIcon")),
			EmptyTitle(h).children("No samples match these filters"),
			EmptyDescription(h).children(
				`This service sent ${sampleTypeLabel(profile)} profiles in this window, but none from this combination of instance, pod, thread and attribute.`,
			),
		),
		EmptyContent(h).children(
			Button(h, { variant: "outline", size: "sm" }, ["Clear filters"]).on(
				"click",
				Message.ClickedClearProfileFilters(),
			),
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
			HStack(h, { align: "center", justify: "between", gap: "3", wrap: true }).children(
				HStack(h, { align: "center", gap: "2" }).children(
					Heading(h, { level: 2, variant: "subsection" }).children("Profile"),
					typePicker(h, profile),
				),
				// No samples means no totals worth a line: the state below says what happened.
				profile.stacks.length === 0
					? []
					: [
							Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
								profileSummary(profile),
							),
						],
			),
			filterBar(h, model, profile),
			// Only a filter empties a profile the window has: the controls above stay to undo it.
			profile.stacks.length === 0 && hasProfileFilters(model.search)
				? [noMatchState(h, profile)]
				: [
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
					],
		)
}

const emptyState = (h: H, access: ProfilesAccess) =>
	access === "not_on_plan" || access === "used_up" ? refusedState(h, access) : setupState(h, access)

const body = (h: H, model: Detail, profile: ServiceProfile, isWaiting: boolean) =>
	profile === null ? emptyState(h, model.context.profilesAccess) : loaded(h, model, profile, isWaiting)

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

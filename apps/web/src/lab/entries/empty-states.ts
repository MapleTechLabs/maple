// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { OrgId } from "@maple/domain"
import type { V2OnboardingAgentRun } from "@maple/domain/http/v2"
import { Schema } from "effect"
import { Component } from "effect/ui"
import { Html as EffectHtml } from "effect/ui/html"
import { setupPromptFixture } from "../../kit/setup-prompt-fixtures"
import { SetupPrompt } from "../../kit/SetupPrompt"
import { SignalEmptyState } from "../../kit/SignalEmptyState"
import { labAgentRun } from "../onboarding-agent-fixture"
import { LoadIndicator } from "../../pages/agent-sessions/session/Frames"
import { SessionMessage } from "../../pages/agent-sessions/session/messages"
import { DividerBlock } from "../../pages/agent-sessions/session/TranscriptLanes"
import { NotFound as NotFoundBody } from "../../root/view"
import type { PageContext } from "../../page-context"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { recommendationFixturePage } from "../../pages/recommendations/fixtures"
import { labMount, nativeLab } from "../native-lab"

// `/lab/empty-states?item=<item>`: one empty, load-more or inline-failure state per item, from
// static fixtures, so before and after can be captured from the same page.

export const ITEMS = [
	"session-rest-failed",
	"recommendations-loading",
	"not-found",
	"setup-prompt",
	"setup-prompt-progress",
] as const

const isItem = Schema.is(Schema.Literals(ITEMS))

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_lab_empty_states"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

const FAILED_PROGRESS = {
	phase: "failed",
	agentSpansComplete: false,
	loadedSpans: 1200,
	loadedAgentSpans: 340,
} as const

/** The session's load indicator and transcript divider once the rest of a large session failed. */
const SessionRestFailed = EffectHtml.component({
	name: "LabSessionRestFailed",
	model: Schema.Struct({}),
	message: SessionMessage,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		h.div.class("flex flex-col gap-10").children(
			h.div.class("flex justify-end border-b pb-4").children(
				LoadIndicator(h, {
					progress: FAILED_PROGRESS,
					totals: undefined,
					onRetry: SessionMessage.ClickedRetryLoad(),
				}),
			),
			DividerBlock(
				h,
				{ kind: "divider", key: "divider:more", depth: 0, dividerKind: "more", startMs: undefined },
				FAILED_PROGRESS,
				"UTC",
				0,
			),
		),
})

const NotFound = EffectHtml.component({
	name: "LabNotFound",
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => NotFoundBody(h),
})

/** A page's never-sent state with the setup prompt, as the traces list draws it. */
const NeverSent = EffectHtml.component({
	name: "LabNeverSent",
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		h.div.class("rounded-md border").children(
			SignalEmptyState(h, {
				signal: "traces",
				presence: { status: "absent", lastSeenMs: null },
				nowMs: 0,
				timeZone: "UTC",
				prompt: SetupPrompt(h, { key: "setup-prompt", props: { orgId: "org_lab" } }),
			}),
		),
})

const neverSent = (name: string, run: V2OnboardingAgentRun | null) =>
	labMount(name, NeverSent.pipe(Component.provide([setupPromptFixture(run)])), {})

const mountOf = (item: (typeof ITEMS)[number]) => {
	switch (item) {
		case "setup-prompt":
			return neverSent(item, null)
		case "setup-prompt-progress":
			return neverSent(item, labAgentRun("progress"))
		case "session-rest-failed":
			return labMount("session-rest-failed", SessionRestFailed, {})
		case "recommendations-loading":
			// The recommendation page with its list never answering.
			return labMount("recommendations-loading", recommendationFixturePage(null), {
				recommendationKey: "lab",
				context: fixtureNativeContext({ orgId: context.orgId, timeZone: context.timeZone }),
				media: DESKTOP_MEDIA,
			})
		case "not-found":
			return labMount("not-found", NotFound, {})
	}
}

export const lab = nativeLab(
	"Empty states",
	(search) => {
		const requested = search.get("item")
		return mountOf(isItem(requested) ? requested : "session-rest-failed")
	},
	[{ class: "mx-auto w-full max-w-5xl p-6" }, { id: "lab-item" }],
)

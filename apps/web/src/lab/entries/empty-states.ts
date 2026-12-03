// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { OrgId } from "@maple/domain"
import { Schema } from "effect"
import { Html as EffectHtml } from "@effect/ui/html"
import { LoadIndicator } from "../../native/pages/agent-sessions/session/Frames"
import { SessionMessage } from "../../native/pages/agent-sessions/session/messages"
import { DividerBlock } from "../../native/pages/agent-sessions/session/TranscriptLanes"
import { NotFound as NotFoundBody } from "../../native/root/view"
import type { PageContext } from "../../native/page-context"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../native/context"
import { recommendationFixturePage } from "../../native/pages/recommendations/fixtures"
import { labMount, nativeLab } from "../native-lab"

// `/lab/empty-states?item=<item>`: one empty, load-more or inline-failure state per item, from
// static fixtures, so before and after can be captured from the same page.

export const ITEMS = ["session-rest-failed", "recommendations-loading", "not-found"] as const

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

const mountOf = (item: (typeof ITEMS)[number]) => {
	switch (item) {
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

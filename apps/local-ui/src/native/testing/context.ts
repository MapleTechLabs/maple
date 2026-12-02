/**
 * Local's root facts for native page tests and parity: one `NativeContext` per test, and the
 * `PageViewInputs` a Foldkit page read from the same facts, so baselines and native renders agree.
 */
import type { PresenceState, TelemetrySignalKind } from "@maple/views/data/signal-presence"
import { foldkitHtml } from "@maple/views/parity/render"
import type { Submodel } from "foldkit"
import type { HtmlBuilder } from "foldkit/html"
import type { PageContext } from "../../page/contract"
import type { PageViewInputs } from "../../page/kit/inputs"
import {
	hasNewDataSince,
	type NativeContext,
	type NativePageProps,
	pageContextOf,
	presenceOf,
} from "../context"

/** The fixtures' clock: 2026-10-01 12:00:30 UTC. */
export const TEST_NOW_MS = 1790856030000

const PRESENT: PresenceState = { status: "present", lastSeenMs: TEST_NOW_MS - 3_600_000 }

/** Local at `path?search`, every signal present, last seen an hour before the clock. */
export const testContext = (
	path: string,
	search = "",
	overrides: Partial<NativeContext> = {},
): NativeContext => ({
	env: { apiBase: "", port: "4318", otlpEndpoint: "http://127.0.0.1:4318", isHosted: false },
	location: { path, search },
	rememberedRange: "1h",
	timeFormat: { locale: "en-US", timeZone: "UTC" },
	canGoBack: false,
	presence: { traces: PRESENT, logs: PRESENT, metrics: PRESENT, sessions: PRESENT },
	presenceNowMs: TEST_NOW_MS,
	clockMs: TEST_NOW_MS,
	lastIngestAtMs: null,
	...overrides,
})

export const testProps = (context: NativeContext): NativePageProps => ({ context })

/** What a Foldkit page read from the root for the same facts. */
export const inputsOf = (context: NativeContext): PageViewInputs => ({
	context: pageContextOf(context),
	presenceOf: (signal: TelemetrySignalKind) => presenceOf(context, signal),
	presenceNowMs: context.presenceNowMs,
	clockMs: context.clockMs,
	hasNewDataSince: (sinceMs) => hasNewDataSince(context, sinceMs),
	lastIngestAtMs: context.lastIngestAtMs,
})

export const pageContext = (context: NativeContext): PageContext => pageContextOf(context)

/** A Foldkit page's HTML at `model`, drawn as the root's page slot draws it. */
export const foldkitPageHtml = <Model, Message>(
	view: ReturnType<typeof Submodel.defineView<Model, Message, PageViewInputs>>,
	model: Model,
	context: NativeContext,
): Promise<string> =>
	foldkitHtml((h: HtmlBuilder<Message>) =>
		h.submodel({
			slotId: "page",
			model,
			view,
			viewInputs: inputsOf(context),
			toParentMessage: (message: Message) => message,
		}),
	)

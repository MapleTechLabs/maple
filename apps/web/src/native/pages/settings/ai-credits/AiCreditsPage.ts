// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/settings/billing/ai-credits`: this cycle's AI credits by surface, model and code review. */
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { VStack } from "@maple/views/kit/Stack"
import { Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { AiCreditUsageTag, ReadAiCreditUsage } from "../../../queries/ai-credits"
import { AiCreditsBreakdown, AiCreditsBreakdownLoading } from "./view"

export const AiCreditsProps = nativePageProps({})

export const AiCreditsMessage = UiSchema.TaggedEnum({ ClickedRetry: {} })

/** Try again: the usage reads again. */
export class RetryAiCreditUsage extends Command.Service<RetryAiCreditUsage>()("aiCredits/Retry", {
	invalidates: () => [AiCreditUsageTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const page = {
	title: "AI credits",
	description:
		"Where this cycle's AI credits went. Each model call is priced at what the model provider charged, plus 20%; one credit is one dollar.",
	width: "settings",
} as const

export const AiCreditsPageNoDeps = Html.component({
	name: "AiCreditsPage",
	props: AiCreditsProps,
	model: Schema.Struct({}),
	message: AiCreditsMessage,
	queries: {
		usage: { query: ReadAiCreditUsage, args: ({ props }) => ({ orgId: props.context.orgId }) },
	},
}).make({
	init: ($) => $.set({}),
	update: { ClickedRetry: ($) => $.run(RetryAiCreditUsage.make({})) },
	view: (h) =>
		DashboardPage(h, page, [
			VStack(h, { gap: "6" }).children(
				AsyncResult.matchWithError(h.queries.usage, {
					onInitial: () => [AiCreditsBreakdownLoading(h)],
					onError: (failure) => [
						ErrorState(h, {
							variant: "row",
							failure,
							title: "Couldn't load your AI credits",
							onRetry: AiCreditsMessage.ClickedRetry(),
						}),
					],
					onDefect: (defect) => [
						ErrorState(h, {
							variant: "row",
							failure: toLoadFailure(defect),
							title: "Couldn't load your AI credits",
							onRetry: AiCreditsMessage.ClickedRetry(),
						}),
					],
					onSuccess: ({ value }) => AiCreditsBreakdown(h, value, h.props.context.timeZone),
				}),
			),
		]),
})

export const AiCreditsPage = AiCreditsPageNoDeps.pipe(
	Component.provide([ReadAiCreditUsage.layer, RetryAiCreditUsage.layer]),
)

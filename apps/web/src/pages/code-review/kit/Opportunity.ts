// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The review opportunity (Effect UI): repositories that opened pull requests this week with review
 * off, one button that switches review on for all of them, and the product events around it.
 */
import type { AiCardGate } from "@maple/domain/billing"
import {
	type GithubIntegrationStatus,
	GithubSetPrReviewManyRequest,
	VcsRepositoryId,
} from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { Command } from "effect/ui"
import { countLabel } from "@maple/ui/lib/format"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Effect, Number as Num, Schema } from "effect"
import { trackProduct } from "../../../data/analytics"
import { AI_CARD_COPY, BILLING_HREF } from "../../../kit/billing/ai-card-gate"
import { denialReason } from "../../../kit/session-grants"
import type { MapleInternalApiClient } from "../../../platform/api-clients"

/** `saved`: the write landed and the card waits for the re-read to drop it. */
export const OpportunityPhase = Schema.Literals(["idle", "saving", "saved", "failed"])
export type OpportunityPhase = typeof OpportunityPhase.Type

/** The card's own state: the bulk save, its error, and whether this visit has reported it shown. */
export const OpportunityState = Schema.Struct({
	phase: OpportunityPhase,
	error: Schema.NullOr(Schema.String),
	isShown: Schema.Boolean,
})
export type OpportunityState = typeof OpportunityState.Type

export const initOpportunity = (): OpportunityState => ({ phase: "idle", error: null, isShown: false })

export type Opportunity = Readonly<{
	repositoryIds: Arr.NonEmptyReadonlyArray<VcsRepositoryId>
	pullRequests: number
}>

/** Active repositories with review off that opened pull requests in the last 7 days; null when none. */
export const opportunityOf = (status: GithubIntegrationStatus | null): Opportunity | null => {
	if (status === null || !status.connected) return null
	const unreviewed = Arr.filter(
		status.repositories,
		(repo) => repo.status === "active" && !repo.prReviewEnabled && repo.pullRequestsOpened7d > 0,
	)
	return Arr.isReadonlyArrayNonEmpty(unreviewed)
		? {
				repositoryIds: Arr.map(unreviewed, (repo) => repo.id),
				pullRequests: Num.sumAll(Arr.map(unreviewed, (repo) => repo.pullRequestsOpened7d)),
			}
		: null
}

export const opportunityTitle = (opportunity: Opportunity) =>
	`${countLabel(opportunity.repositoryIds.length, "repository", "repositories")} opened ${countLabel(
		opportunity.pullRequests,
		"pull request",
	)} this week without a review`

export type OpportunityCardOptions<M> = Readonly<{
	opportunity: Opportunity
	state: OpportunityState
	aiCardGate: AiCardGate | null
	canEdit: boolean
	onReview: M
	className?: string | undefined
}>

const GATE_LINE = {
	trial: "Reviews start once a card is on file.",
	no_plan: "Reviews start once the organization has an active plan.",
} as const satisfies Record<AiCardGate, string>

export const OpportunityCard = <M>(h: Html.H<M>, options: OpportunityCardOptions<M>) => {
	const { opportunity, state, aiCardGate } = options
	const isSaving = state.phase === "saving" || state.phase === "saved"
	const label = `Review ${countLabel(opportunity.repositoryIds.length, "repository", "repositories")}`
	const button = Button(h, { size: "sm", isLoading: isSaving, isDisabled: !options.canEdit }, [
		"Review them",
	])
		.attr("aria-label", label)
		.on("click", options.onReview)
	return Alert(h, { role: null, className: options.className })
		.attr("data-testid", "code-review-opportunity")
		.children(
			Icon(h, "GithubIcon"),
			AlertTitle(h, "text-foreground").children(opportunityTitle(opportunity)),
			AlertDescription(h).children(
				h.p.children(
					"Maple reviews each pull request for missing instrumentation and risky changes before it merges.",
				),
				aiCardGate !== null &&
					h.p.children(
						GATE_LINE[aiCardGate],
						" ",
						TextLink(h, { href: BILLING_HREF, tone: "foreground" }).children(
							AI_CARD_COPY[aiCardGate].action,
						),
					),
				state.phase === "failed" &&
					Typography(h, { size: "xs", tone: "error", as: "p" })
						.attr("role", "alert")
						.children(state.error ?? "Couldn't turn on reviews. Try again."),
			),
			AlertAction(h).children(
				options.canEdit ? button : LockedControl(h, denialReason("code_review:configure"), button),
			),
		)
}

export const CodeReviewEvent = Schema.Literals([
	"code_review_settings_viewed",
	"code_review_opportunity_shown",
	"code_review_repos_toggled",
])

/** A Code review product event, handed to the session SDK. */
export class TrackCodeReview extends Command.Service<TrackCodeReview>()("codeReview/Track", {
	args: {
		event: CodeReviewEvent,
		props: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
	},
}) {
	static readonly layer = this.toLayer(({ event, props }) => trackProduct(event, props))
}

export type ToggleSource = "settings" | "opportunity" | "connect_flow"

/** `code_review_repos_toggled` for a switch's or the bulk button's result. */
export const trackToggled = (
	source: ToggleSource,
	enabled: boolean,
	count: number,
	failure: LoadFailure | null,
) =>
	trackProduct("code_review_repos_toggled", {
		enabled,
		count,
		source,
		outcome: failure === null ? "saved" : "failed",
	})

/** `githubSetPrReviewMany` turning review on for `repositoryIds`: the failure, or null once saved. */
export const reviewRepositories = (
	api: MapleInternalApiClient["Service"],
	repositoryIds: Arr.NonEmptyReadonlyArray<VcsRepositoryId>,
) =>
	api.integrations
		.githubSetPrReviewMany({
			payload: new GithubSetPrReviewManyRequest({ repositoryIds: [...repositoryIds], enabled: true }),
		})
		.pipe(
			Effect.match({
				onSuccess: (): LoadFailure | null => null,
				onFailure: (error): LoadFailure | null => toLoadFailure(error),
			}),
			Effect.tap((failure) => trackToggled("opportunity", true, repositoryIds.length, failure)),
		)

export const ReviewRepositoryIds = Schema.NonEmptyArray(VcsRepositoryId)

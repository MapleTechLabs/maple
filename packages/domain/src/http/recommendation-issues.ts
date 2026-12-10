import { Schema } from "effect"
import { IsoDateTimeString, RecommendationIssueId } from "@maple/primitives"
import { HttpTaggedError } from "./error-policy"

import { RecommendationIssueStatus } from "../recommendation-issues"
export { RecommendationIssueStatus } from "../recommendation-issues"

export const RecommendationIssueKind = Schema.Literals(["rename", "double-emission", "naming"])
export type RecommendationIssueKind = typeof RecommendationIssueKind.Type

export class RecommendationIssue extends Schema.Class<RecommendationIssue>("RecommendationIssue")({
	id: RecommendationIssueId,
	/** Per-org monotonic display number (`#1`, `#2`, …). */
	number: Schema.Number,
	recommendationKey: Schema.String,
	kind: RecommendationIssueKind,
	sourceKey: Schema.String,
	canonicalKey: Schema.optionalKey(Schema.String),
	status: RecommendationIssueStatus,
	usageCount: Schema.Number,
	openedAt: IsoDateTimeString,
	updatedAt: IsoDateTimeString,
	resolvedAt: Schema.optionalKey(IsoDateTimeString),
}) {}

export class RecommendationIssuesListResponse extends Schema.Class<RecommendationIssuesListResponse>(
	"RecommendationIssuesListResponse",
)({
	issues: Schema.Array(RecommendationIssue),
}) {}

export class RecommendationIssuePersistenceError extends HttpTaggedError<RecommendationIssuePersistenceError>()(
	"@maple/http/errors/RecommendationIssuePersistenceError",
	{ message: Schema.String },
	{
		status: 503,
		code: "recommendations_unavailable",
		title: "Recommendations are temporarily unavailable",
		message: "Recommendations are temporarily unavailable. Retry in a few seconds.",
		retry: "backoff",
		recovery: "retry",
		exposure: "redacted",
	},
) {}

export class RecommendationIssueNotFoundError extends HttpTaggedError<RecommendationIssueNotFoundError>()(
	"@maple/http/errors/RecommendationIssueNotFoundError",
	{ id: RecommendationIssueId, message: Schema.String },
	{
		status: 404,
		code: "recommendation_not_found",
		title: "Recommendation not found",
		message: "No such recommendation.",
		param: "id",
		retry: "never",
		recovery: "none",
		exposure: "redacted",
	},
) {}

/** Dismiss applies to an open recommendation and reopen to a dismissed one; anything else is refused. */
export class RecommendationIssueTransitionError extends HttpTaggedError<RecommendationIssueTransitionError>()(
	"@maple/http/errors/RecommendationIssueTransitionError",
	{
		id: RecommendationIssueId,
		message: Schema.String,
		from: RecommendationIssueStatus,
		to: RecommendationIssueStatus,
	},
	{
		status: 409,
		code: "recommendation_transition_not_allowed",
		title: "Recommendation status change not allowed",
		param: "id",
		retry: "never",
		recovery: "refresh",
		exposure: "public_message",
		publicDetails: { from: "from", to: "to" },
	},
) {}

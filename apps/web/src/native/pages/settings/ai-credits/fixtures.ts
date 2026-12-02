// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AiCreditUsageResponse } from "@maple/domain/http"
import { Schema } from "effect"

const REPO = "00000000-0000-4000-8000-000000000001"
const OTHER_REPO = "00000000-0000-4000-8000-000000000002"

/** This cycle's AI credit usage with code review spend; `overrides` replace top-level fields. */
export const aiCreditUsageFixture = (overrides: Readonly<Record<string, unknown>> = {}) =>
	Schema.decodeSync(AiCreditUsageResponse)({
		cycleStartMs: Date.UTC(2026, 10, 8),
		cycleEndMs: Date.UTC(2026, 11, 8),
		bySource: [
			{ source: "review", credits: 14.08 },
			{ source: "chat", credits: 2.5 },
		],
		days: [],
		byModel: [{ model: "openrouter/deepseek/deepseek-v4.1-flash", credits: 13 }],
		codeReview: {
			reviews: 230,
			pullRequests: 160,
			credits: 14.08,
			unpricedReviews: 12,
			reReviews: 70,
			reReviewCredits: 5.2,
			repositories: [
				{ repositoryId: REPO, fullName: "acme/web", pullRequests: 160, reviews: 230, credits: 14.08 },
			],
			topPullRequests: [
				{
					repositoryId: REPO,
					fullName: "acme/web",
					number: 2210,
					title: "Faster sync",
					url: "https://github.com/acme/web/pull/2210",
					reviews: 7,
					credits: 0.78,
				},
				{
					repositoryId: REPO,
					fullName: "acme/web",
					number: 2211,
					title: null,
					url: "https://github.com/acme/web/pull/2211",
					reviews: 1,
					credits: 0.1,
				},
			],
		},
		...overrides,
	})

/** Two repositories, every review priced: the repository line shows under each pull request. */
export const twoRepositoriesFixture = () =>
	aiCreditUsageFixture({
		codeReview: {
			reviews: 3,
			pullRequests: 2,
			credits: 1,
			unpricedReviews: 0,
			reReviews: 1,
			reReviewCredits: 0.2,
			repositories: [
				{ repositoryId: REPO, fullName: "acme/web", pullRequests: 1, reviews: 2, credits: 0.6 },
				{ repositoryId: OTHER_REPO, fullName: "acme/api", pullRequests: 1, reviews: 1, credits: 0.4 },
			],
			topPullRequests: [
				{
					repositoryId: OTHER_REPO,
					fullName: "acme/api",
					number: 7,
					title: "Fix auth",
					url: "https://github.com/acme/api/pull/7",
					reviews: 1,
					credits: 0.4,
				},
			],
		},
	})

/** Chat only, no code review. */
export const noReviewFixture = () => aiCreditUsageFixture({ codeReview: null })

/** Nothing spent and no reviews. */
export const emptyFixture = () => aiCreditUsageFixture({ bySource: [], byModel: [], codeReview: null })

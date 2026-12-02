// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The review sheet on fixture data, for its tests, its hosts' tests and lab entries. */
import { Effect, Layer } from "effect"
import { Outbox } from "../../../outbox"
import {
	GetCodeReviewDetail,
	ListCodeReviewCiRuns,
	ReadCodeReviewSheetClock,
} from "../../../queries/code-review"
import type { Answer } from "../analytics/states"
import { NOW, ORG } from "../fixture-data"
import { RefreshReviewCiRuns, RefreshReviewDetail, type ReviewSheetProps } from "./def"
import { REVIEW } from "./fixture-data"
import type { SheetAnswers } from "./states"

export const SHEET_ID = "code-review-pull-requests-review"

const answer = <A>(given: Answer<A> | undefined) =>
	given === undefined ? Effect.never : "ok" in given ? Effect.succeed(given.ok) : Effect.fail(given.failed)

/** The sheet's reads, answered as `answers` says, at the fixture clock. */
export const sheetFixtureData = (answers: SheetAnswers) =>
	Layer.mergeAll(
		GetCodeReviewDetail.toLayer(() => answer(answers.detail)),
		ReadCodeReviewSheetClock.toLayer(() => Effect.succeed(NOW)),
		ListCodeReviewCiRuns.toLayer(() => answer(answers.runs)),
	)

/** Every service the sheet needs alone. */
export const sheetFixtureLayer = (answers: SheetAnswers) =>
	Layer.mergeAll(
		sheetFixtureData(answers),
		RefreshReviewDetail.toLayer(() => Effect.void),
		RefreshReviewCiRuns.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The sheet open on the fixture review in UTC. */
export const sheetFixtureProps = (answers: SheetAnswers): ReviewSheetProps => ({
	id: SHEET_ID,
	orgId: ORG,
	reviewId: REVIEW,
	timeZone: "UTC",
	window: answers.timePreset === undefined ? {} : { timePreset: answers.timePreset },
})

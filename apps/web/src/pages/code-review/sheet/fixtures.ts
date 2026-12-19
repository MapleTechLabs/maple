/** The review sheet on fixture data, for its tests, its hosts' tests and lab entries. */
import { Effect, Layer } from "effect"
import {
	GetCodeReviewDetail,
	ListCodeReviewCiRuns,
	ReadCodeReviewSheetClock,
} from "../../../queries/code-review"
import type { Answer } from "../analytics/states"
import { NOW } from "../fixture-data"

import type { SheetAnswers } from "./states"

const answer = <A>(given: Answer<A> | undefined) =>
	given === undefined ? Effect.never : "ok" in given ? Effect.succeed(given.ok) : Effect.fail(given.failed)

/** The sheet's reads, answered as `answers` says, at the fixture clock. */
export const sheetFixtureData = (answers: SheetAnswers) =>
	Layer.mergeAll(
		GetCodeReviewDetail.toLayer(() => answer(answers.detail)),
		ReadCodeReviewSheetClock.toLayer(() => Effect.succeed(NOW)),
		ListCodeReviewCiRuns.toLayer(() => answer(answers.runs)),
	)

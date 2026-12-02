// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** A rule preview query's result as the rule chart reads it, as `page/alerts/shared/preview`'s `previewStateOf`. */
import type { AlertRulePreviewResponse } from "@maple/domain/http"
import { Cause, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	type PreviewFailure,
	type PreviewState,
	seriesFailureMessage,
} from "../../../page/alerts/shared/preview"

/** The preview's state; `hasPayload` false means the rule is not previewable, `issue` says why. */
export const previewResultState = (
	result: AsyncResult.AsyncResult<AlertRulePreviewResponse, PreviewFailure>,
	hasPayload: boolean,
	issue: string | null,
): PreviewState => {
	if (!hasPayload) return { preview: null, isLoading: false, error: issue }
	if (AsyncResult.isSuccess(result))
		return { preview: result.value, isLoading: false, error: seriesFailureMessage(result.value) }
	if (AsyncResult.isFailure(result))
		return {
			preview: null,
			isLoading: false,
			error: Option.getOrNull(
				Option.flatMap(Cause.findErrorOption(result.cause), (failure) =>
					Option.fromNullishOr(failure.message),
				),
			),
		}
	return { preview: null, isLoading: true, error: null }
}

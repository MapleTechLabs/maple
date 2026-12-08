// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One connection's ingest out of the card's one ingest query, as the Foldkit card kept it per connection. */
import type { V2AwsConnection, V2AwsIngest } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import * as AsyncData from "@maple/views/data/async-data"
import type { AsyncResult } from "effect/reactivity"
import { keyedOf } from "../statuses"
import type { AwsIngestAnswer } from "./aws-model"

type Answers = Readonly<Record<string, AwsIngestAnswer>>
type Slot = AsyncData.AsyncData<V2AwsIngest, LoadFailure>

const answerSlot = (answers: Answers, id: string, isRefreshing: boolean): Slot => {
	const answer = answers[id]
	if (answer === undefined) return AsyncData.Loading()
	if (answer._tag === "Failed") return AsyncData.Failure({ error: answer.failure })
	return isRefreshing
		? AsyncData.Refreshing({ data: answer.ingest })
		: AsyncData.Success({ data: answer.ingest })
}

/** The connection's last hour: loading until the read answers, its own failure, or its data. */
export const ingestSlotOf = (
	result: AsyncResult.AsyncResult<Answers, LoadFailure>,
	connection: V2AwsConnection,
): Slot | null => {
	if (connection.verified_at === null || connection.metric_stream === null) return null
	return AsyncData.match(keyedOf(result).data, {
		onIdle: (): Slot => AsyncData.Loading(),
		onLoading: (): Slot => AsyncData.Loading(),
		onFailure: (error): Slot => AsyncData.Failure({ error }),
		onStale: ({ data }) => answerSlot(data, connection.id, false),
		onRefreshing: (data) => answerSlot(data, connection.id, true),
		onSuccess: (data) => answerSlot(data, connection.id, false),
	})
}

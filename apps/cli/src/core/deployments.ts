import { Effect, Option, Result, Schema, String as Str } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import {
	type DeploymentOutcome,
	type DeploymentRecordBody,
	deploymentRecordBody,
} from "@maple/domain/deployments"
import { sendTraced } from "../commands/api"
import { CliUsageError } from "../lib/errors"
import { errorMessageOf, parseJson } from "./api-request"

export interface BuildRecordInput {
	readonly stack: string
	readonly stage: string
	readonly services: ReadonlyArray<string>
	readonly release: Option.Option<string>
	readonly environment: Option.Option<string>
	readonly outcome: DeploymentOutcome
	readonly idempotencyKey: Option.Option<string>
	readonly env: Readonly<Record<string, string | undefined>>
}

/**
 * The release marker to send: what shipped, by service, with CI's commit, actor and run. An
 * Alchemy stack's resource graph is recorded by `recordDeploys` from `@maple/alchemy`, which reads
 * the state while the deploy still holds it; the CLI never reads state.
 */
export const buildRecord = (input: BuildRecordInput): Result.Result<DeploymentRecordBody, CliUsageError> => {
	const body = deploymentRecordBody({
		stack: input.stack,
		stage: input.stage,
		outcome: input.outcome,
		snapshot: Option.none(),
		services: input.services,
		release: input.release,
		environment: input.environment,
		idempotencyKey: input.idempotencyKey,
		env: input.env,
	})
	if ((body.services ?? []).length === 0)
		return Result.fail(
			new CliUsageError({
				message: "nothing to record: name what shipped with --service",
				hint: "for an Alchemy stack's resource graph, wrap its state store with recordDeploys from @maple/alchemy",
			}),
		)
	return Result.succeed(body)
}

/** A request the workspace refused, or that never reached it (no `status`). */
export class DeploymentRequestError extends Schema.TaggedError<DeploymentRequestError>()(
	"@maple/cli/DeploymentRequestError",
	{
		message: Schema.String,
		status: Schema.optionalKey(Schema.Number),
		cause: Schema.optionalKey(Schema.Defect()),
	},
) {}

/** One JSON call to `/v2/deployments…` on the workspace. */
export const deploymentsRequest = (input: {
	readonly apiUrl: string
	readonly token: string
	readonly method: "GET" | "POST"
	readonly path: string
	readonly body?: unknown
}) =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient
		const url = new URL(`${Str.replace(/\/+$/, "")(input.apiUrl)}/v2/deployments${input.path}`)
		const base = (input.method === "GET" ? HttpClientRequest.get : HttpClientRequest.post)(
			url.toString(),
		).pipe(
			HttpClientRequest.setHeader("accept", "application/json"),
			HttpClientRequest.bearerToken(input.token),
		)
		const request =
			input.body === undefined
				? base
				: yield* HttpClientRequest.bodyJson(base, input.body).pipe(
						Effect.mapError(
							(cause) =>
								new DeploymentRequestError({ message: "could not encode the record", cause }),
						),
					)
		const response = yield* sendTraced(client, request, url).pipe(
			Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
			Effect.mapError(
				(cause) => new DeploymentRequestError({ message: `could not reach ${url.origin}`, cause }),
			),
		)
		const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""))
		const json = text === "" ? Option.none() : Result.getSuccess(parseJson(text, "the response"))
		if (response.status >= 200 && response.status < 300) return Option.getOrNull(json)
		const detail = Option.getOrElse(Option.flatMap(json, errorMessageOf), () =>
			Str.trim(text) === "" ? "no message" : Str.slice(0, 300)(Str.trim(text)),
		)
		return yield* new DeploymentRequestError({
			message: `HTTP ${response.status}: ${detail}`,
			status: response.status,
		})
	})

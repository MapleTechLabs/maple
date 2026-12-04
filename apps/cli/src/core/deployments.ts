import { Array as Arr, Effect, Option, Result, Schema, String as Str } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import {
	type DeploymentOutcome,
	type DeploymentRecordBody,
	deploymentRecordBody,
	snapshotFromAlchemyState,
} from "@maple/domain/deployments"
import { sendTraced } from "../commands/api"
import { CliUsageError } from "../lib/errors"
import { errorMessageOf, parseJson } from "./api-request"

/**
 * Parses `alchemy state read --recursive` output. Alchemy may print a warning line (an update
 * notice) before the JSON, so everything before the first line opening an object is dropped. The
 * input holds every secret in the stack, so a parse failure never echoes any of it.
 */
export const parseAlchemyState = (text: string): Result.Result<unknown, CliUsageError> => {
	const lines = Str.split(text, "\n")
	const start = Arr.findFirstIndex(lines, (line) => Str.startsWith("{")(Str.trimStart(line)))
	const notState = new CliUsageError({
		message: "the Alchemy state is not valid JSON (its content is not shown: it holds secrets)",
		hint: "pass the output of `alchemy state read <stack>/<stage> --recursive`",
	})
	if (Option.isNone(start)) return Result.fail(notState)
	const body = Arr.join(Arr.drop(lines, start.value), "\n")
	return Result.mapError(parseJson(body, "the Alchemy state"), () => notState)
}

/** `fqn=service` from `--map`, for resources whose declared service name is missing or wrong. */
export const parseServiceMap = (
	raw: ReadonlyArray<string>,
): Result.Result<ReadonlyMap<string, string>, CliUsageError> =>
	Result.map(
		Result.all(
			Arr.map(raw, (entry) => {
				const eq = Option.getOrElse(Str.indexOf("=")(entry), () => -1)
				return eq <= 0 || eq === entry.length - 1
					? Result.fail(new CliUsageError({ message: `--map ${entry}: expected fqn=service` }))
					: Result.succeed([Str.slice(0, eq)(entry), Str.slice(eq + 1)(entry)] as const)
			}),
		),
		(pairs) => new Map(pairs),
	)

export interface BuildRecordInput {
	readonly stack: string
	readonly stage: string
	readonly state: Option.Option<unknown>
	readonly services: ReadonlyArray<string>
	readonly serviceMap: ReadonlyMap<string, string>
	readonly release: Option.Option<string>
	readonly environment: Option.Option<string>
	readonly outcome: DeploymentOutcome
	readonly idempotencyKey: Option.Option<string>
	readonly env: Readonly<Record<string, string | undefined>>
}

export interface BuiltRecord {
	readonly body: DeploymentRecordBody
	readonly warnings: ReadonlyArray<string>
}

/**
 * The record to send. A state that yields no resources (a shape this CLI does not know) falls back
 * to recording the release alone, which needs `--service`, rather than an empty graph.
 */
export const buildRecord = (input: BuildRecordInput): Result.Result<BuiltRecord, CliUsageError> => {
	const built = Option.map(input.state, (state) => snapshotFromAlchemyState(state, input.serviceMap))
	const snapshot = Option.filter(
		Option.map(built, (b) => b.snapshot),
		(s) => s.resources.length > 0,
	)
	const warnings =
		Option.isSome(built) && Option.isNone(snapshot)
			? ["the Alchemy state held no resources this CLI can read; recording the release only"]
			: []
	const body = deploymentRecordBody({
		stack: input.stack,
		stage: input.stage,
		outcome: input.outcome,
		snapshot,
		services: input.services,
		release: input.release,
		environment: input.environment,
		idempotencyKey: input.idempotencyKey,
		env: input.env,
	})
	if (Option.isNone(snapshot) && (body.services ?? []).length === 0)
		return Result.fail(
			new CliUsageError({
				message: "nothing to record: no readable Alchemy state and no --service",
				hint: "pass --from alchemy --file <state.json>, or name what shipped with --service",
			}),
		)
	return Result.succeed({ warnings, body })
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

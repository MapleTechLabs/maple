/**
 * Tinybird warehouse deployment and scoped token resolution as an Alchemy resource.
 *
 * Replaces manual out-of-band `tb` ordering and ad-hoc plan-time token lookups:
 * - Content-hashes the generated Tinybird project (`buildTinybirdProjectManifest`), so unchanged
 *   schemas are a clean no-op.
 * - When `deploySchema` is enabled, writes datafiles into `<projectDir>/tinybird` and runs
 *   `tb --cloud deploy --check` then `tb --cloud deploy` (non-destructive unless `allowDestructive`).
 * - Resolves the scoped append token (`maple_ingest_append`) AFTER any schema deploy and exposes
 *   it as `Output<Redacted>`, ordering `ingest` automatically behind the warehouse.
 */
import { spawn } from "node:child_process"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { withIngestAppendToken } from "@maple/domain/tinybird/ingest-token"
import { buildTinybirdProjectManifest } from "@maple/domain/tinybird/project-manifest"
import { isResolved } from "alchemy/Diff"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import { Array as Arr, Context, Effect, Layer, Option, Redacted, Schema, String as Str } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { resolveAs } from "../secret-guard.ts"
import { TinybirdToken } from "../secrets.ts"
import { warehouseTokenByName } from "../secret-slot-keys.ts"

/** A Tinybird schema deploy or scoped-token resolution failure. Carries no token material. */
export class TinybirdDeployError extends Schema.TaggedError<TinybirdDeployError>()(
	"@maple/infra/TinybirdDeployError",
	{
		message: Schema.String,
		host: Schema.String,
		cause: Schema.optionalKey(Schema.Defect()),
	},
) {}

export interface TinybirdCliContract {
	readonly deploy: (options: {
		readonly host: string
		readonly adminToken: Redacted.Redacted
		readonly projectDir: string
		readonly allowDestructive: boolean
	}) => Effect.Effect<void, TinybirdDeployError>
}

export class TinybirdCli extends Context.Service<TinybirdCli, TinybirdCliContract>()(
	"@maple/infra/TinybirdCli",
) {}

export class TinybirdAdminToken extends Context.Service<
	TinybirdAdminToken,
	Effect.Effect<Option.Option<Redacted.Redacted>>
>()("@maple/infra/TinybirdAdminToken") {}

/** Generates `datasources/*.datasource` and `pipes/*.pipe` under `<projectDir>/tinybird`. */
export const writeTinybirdProjectDatafiles = (projectDir: string) =>
	Effect.gen(function* () {
		const manifest = yield* buildTinybirdProjectManifest.pipe(
			Effect.mapError(
				(cause) =>
					new TinybirdDeployError({
						host: "",
						message: `could not build Tinybird project manifest: ${cause.message}`,
						cause,
					}),
			),
		)
		const outDir = join(projectDir, "tinybird")
		yield* Effect.try({
			try: () => {
				rmSync(outDir, { recursive: true, force: true })
				for (const [folder, suffix, resources] of [
					["datasources", ".datasource", manifest.datasources],
					["pipes", ".pipe", manifest.pipes],
				] as const) {
					mkdirSync(join(outDir, folder), { recursive: true })
					for (const resource of resources) {
						const content =
							folder === "datasources"
								? withIngestAppendToken(resource.name, resource.content)
								: resource.content
						writeFileSync(join(outDir, folder, `${resource.name}${suffix}`), content)
					}
				}
			},
			catch: (cause) =>
				new TinybirdDeployError({
					host: "",
					message: `could not write Tinybird datafiles to ${outDir}`,
					cause,
				}),
		})
		return manifest.projectRevision
	})

const runTb = (
	host: string,
	adminToken: Redacted.Redacted,
	projectDir: string,
	args: ReadonlyArray<string>,
): Effect.Effect<void, TinybirdDeployError> =>
	Effect.callback<void, TinybirdDeployError>((resume) => {
		const child = spawn("tb", ["--cloud", "--host", host, ...args], {
			cwd: projectDir,
			stdio: ["ignore", "pipe", "pipe"],
			// Pass TB_TOKEN only in the child environment, never argv (visible in `ps`).
			env: { ...process.env, TB_TOKEN: Redacted.value(adminToken), TB_VERSION_WARNING: "0" },
		})
		let stdout = ""
		let stderr = ""
		// Always drain stdout so verbose `tb deploy` output cannot fill the OS pipe buffer and deadlock.
		child.stdout.on("data", (chunk: Buffer) => {
			if (stdout.length < 4096) stdout = `${stdout}${chunk.toString("utf8")}`
		})
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < 4096) stderr = `${stderr}${chunk.toString("utf8")}`
		})
		child.on("error", (cause) =>
			resume(
				Effect.fail(
					new TinybirdDeployError({
						host,
						message: `failed to invoke \`tb\` CLI (${cause.message})`,
						cause,
					}),
				),
			),
		)
		child.on("close", (code) => {
			if (code === 0) {
				resume(Effect.void)
			} else {
				const detail = Str.trim(stderr) || Str.trim(stdout)
				resume(
					Effect.fail(
						new TinybirdDeployError({
							host,
							message: `tb ${Arr.join(args, " ")} exited with code ${code ?? "signal"}${detail ? `: ${detail}` : ""}`,
						}),
					),
				)
			}
		})
		return Effect.sync(() => {
			child.kill("SIGTERM")
		})
	})

export const TinybirdCliLive = Layer.succeed(TinybirdCli, {
	deploy: ({ host, adminToken, projectDir, allowDestructive }) =>
		Effect.gen(function* () {
			yield* writeTinybirdProjectDatafiles(projectDir).pipe(
				Effect.mapError((error) => new TinybirdDeployError({ ...error, host })),
			)
			const extra = allowDestructive ? ["--allow-destructive-operations"] : []
			yield* runTb(host, adminToken, projectDir, ["deploy", "--check", ...extra])
			yield* runTb(host, adminToken, projectDir, ["deploy", ...extra])
		}),
})

/** Deterministic SHA-256 revision of the current generated Tinybird project. */
export const currentTinybirdRevision = buildTinybirdProjectManifest.pipe(
	Effect.mapBoth({
		onSuccess: (manifest) => manifest.projectRevision,
		onFailure: (cause) =>
			new TinybirdDeployError({
				host: "",
				message: `could not compute Tinybird project revision: ${cause.message}`,
				cause,
			}),
	}),
)

export interface TinybirdDeploymentProps {
	/** Workspace API host (e.g. `https://api.us-east.aws.tinybird.co`). */
	host: string
	/** Absolute path to the repo root containing `tinybird.json`. */
	projectDir: string
	/** Content hash of the Tinybird schema (`currentTinybirdRevision`). */
	revision: string
	/**
	 * Whether this resource should push schema changes via `tb --cloud deploy`.
	 * When false, the resource still tracks revision and resolves the scoped append token
	 * at apply time (requiring the warehouse to already be deployed).
	 */
	deploySchema: boolean
	/** Allow dropping removed datasources/views (true on ephemeral PR branches, false on prd). */
	allowDestructive?: boolean
	/** Scoped append-only token name to resolve for the ingest gateway. */
	appendTokenName: string
}

export interface TinybirdDeploymentAttributes {
	host: string
	revision: string
	appendTokenName: string
	appendToken: Redacted.Redacted
}

export type TinybirdDeployment = Resource<
	"Maple.Tinybird.Deployment",
	TinybirdDeploymentProps,
	TinybirdDeploymentAttributes,
	never,
	TinybirdProviders
>

export const TinybirdDeployment = Resource<TinybirdDeployment>("Maple.Tinybird.Deployment")

const lookupAppendToken = (host: string, adminToken: Redacted.Redacted, tokenName: string) =>
	warehouseTokenByName(host, adminToken, tokenName).pipe(
		Effect.mapBoth({
			onSuccess: (derived) => derived.value,
			onFailure: (error) =>
				new TinybirdDeployError({
					host,
					message: `${error.tokenName}: ${error.message}. Deploy the warehouse project before ingest.`,
				}),
		}),
	)

export const TinybirdDeploymentProvider = Provider.effect(
	TinybirdDeployment,
	Effect.gen(function* () {
		const cli = yield* TinybirdCli
		const loadAdminToken = yield* TinybirdAdminToken
		const httpClient = yield* HttpClient.HttpClient
		const getAdminToken = (host: string) =>
			Effect.gen(function* () {
				const token = yield* loadAdminToken
				if (Option.isNone(token)) {
					return yield* new TinybirdDeployError({
						host,
						message: "TINYBIRD_TOKEN is not set; cannot reconcile TinybirdDeployment",
					})
				}
				return token.value
			})
		const getAppendToken = (host: string, adminToken: Redacted.Redacted, tokenName: string) =>
			lookupAppendToken(host, adminToken, tokenName).pipe(
				Effect.provideService(HttpClient.HttpClient, httpClient),
			)
		return {
			// Never destroy the warehouse workspace on teardown or nuke.
			nuke: { skip: true },
			delete: () => Effect.void,
			diff: Effect.fn(function* ({ olds, news, output }) {
				if (!isResolved(news)) return undefined
				const unchanged =
					olds.host === news.host &&
					olds.revision === news.revision &&
					olds.deploySchema === news.deploySchema &&
					(olds.allowDestructive ?? false) === (news.allowDestructive ?? false) &&
					olds.appendTokenName === news.appendTokenName
				if (!unchanged) return { action: "update" } as const
				if (output === undefined) return undefined
				// Alchemy does not call `read` on a converged resource during normal deploys, so
				// verify the live scoped append token here so rotations propagate to ingest even
				// when schema props are unchanged.
				const adminToken = yield* getAdminToken(news.host)
				const liveToken = yield* getAppendToken(news.host, adminToken, news.appendTokenName)
				return Redacted.value(liveToken) === Redacted.value(output.appendToken)
					? undefined
					: ({ action: "update" } as const)
			}),
			read: Effect.fn(function* ({ output }) {
				if (output === undefined) return undefined
				const adminToken = yield* getAdminToken(output.host)
				return yield* getAppendToken(output.host, adminToken, output.appendTokenName).pipe(
					Effect.map((appendToken) => ({ ...output, appendToken })),
				)
			}),
			reconcile: Effect.fn(function* ({ olds, news, output }) {
				const adminToken = yield* getAdminToken(news.host)
				const schemaChanged =
					output === undefined ||
					olds?.deploySchema !== true ||
					olds.revision !== news.revision ||
					olds.host !== news.host
				if (news.deploySchema && schemaChanged) {
					yield* cli.deploy({
						host: news.host,
						adminToken,
						projectDir: news.projectDir,
						allowDestructive: news.allowDestructive ?? false,
					})
				}
				const appendToken = yield* getAppendToken(news.host, adminToken, news.appendTokenName)
				return {
					host: news.host,
					revision: news.revision,
					appendTokenName: news.appendTokenName,
					appendToken,
				} satisfies TinybirdDeploymentAttributes
			}),
		}
	}),
)

export class TinybirdProviders extends Provider.ProviderCollection<TinybirdProviders>()("MapleTinybird") {}

/** Provider collection wired with custom CLI/HTTP/token layers (used directly by tests). */
export const tinybirdProvidersWith = (
	deps: Layer.Layer<TinybirdCli | TinybirdAdminToken | HttpClient.HttpClient>,
) =>
	Layer.effect(TinybirdProviders, Provider.collection([TinybirdDeployment])).pipe(
		Layer.provide(TinybirdDeploymentProvider),
		Layer.provide(deps),
	)

/** The deploy's read of `TINYBIRD_TOKEN` for warehouse schema deploys & scoped token lookups. */
export const tinybirdDeployAdminToken = TinybirdToken.optionalValue

/** Live Tinybird provider collection for `alchemy.run.ts`. Inert until `TinybirdDeployment` is yielded. */
export const tinybirdProviders = tinybirdProvidersWith(
	Layer.mergeAll(
		TinybirdCliLive,
		FetchHttpClient.layer,
		Layer.succeed(
			TinybirdAdminToken,
			resolveAs("deploy", tinybirdDeployAdminToken).pipe(
				Effect.orElseSucceed(() => Option.none<Redacted.Redacted>()),
			),
		),
	),
)

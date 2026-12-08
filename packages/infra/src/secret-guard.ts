// Holds every deploy to the catalog. A secret resolves only for a deployable the catalog grants it
// to, enforced where the value is read (the `ConfigProvider`), so it covers Workers and ECS alike.
import { Stage } from "alchemy/Stage"
import {
	Array as Arr,
	Config,
	ConfigProvider,
	Context,
	Effect,
	Option,
	Record as Rec,
	Redacted,
} from "effect"
import { type MapleDeployment, parseMapleDeploymentEffect } from "./cloudflare/stage.ts"
import type { SecretConsumer, SecretEnvironment } from "./secret.ts"
import * as Catalog from "./secrets.ts"
import { type DerivedSecret, isDerivedSecret } from "./secret-slot-keys.ts"

const secrets = Rec.values(Catalog)
const bySourceKey = new Map<string, (typeof secrets)[number]>(
	Arr.map(secrets, (secret) => [secret.envKey, secret]),
)
const boundNames = new Set(Arr.map(secrets, (secret) => secret.boundAs))

/** The deployable resolving config on this fiber. None outside a deployable's scope. */
const CurrentSecretConsumer = Context.Reference<Option.Option<SecretConsumer>>(
	"@maple/infra/CurrentSecretConsumer",
	{ defaultValue: () => Option.none() },
)

/** Set while `resolveDerived` parses: a `derivedFor` consumer may read the secret to derive from it. */
const CurrentDerivedRead = Context.Reference<boolean>("@maple/infra/CurrentDerivedRead", {
	defaultValue: () => false,
})

const CATALOG_PATH = "packages/infra/src/secrets.ts"

const refusal = (message: string) => new ConfigProvider.SourceError({ message })

/**
 * Default-deny over the catalog: one of its keys loads only for a consumer the secret lists. The
 * whole path names the key, since an env-backed provider resolves `["A", "B"]` as `A_B`.
 */
const guard = (provider: ConfigProvider.ConfigProvider): ConfigProvider.ConfigProvider =>
	ConfigProvider.make((path) =>
		Effect.gen(function* () {
			const secret = bySourceKey.get(Arr.join(Arr.map(path, String), "_"))
			if (secret === undefined) return yield* provider.load(path)
			const consumer = yield* CurrentSecretConsumer
			if (Option.isNone(consumer)) {
				return yield* refusal(
					`${secret.envKey} was read outside a deployable's scope. Resolve it through resolveAs or resolveWorkerEnv (@maple/infra/secret-guard).`,
				)
			}
			const derivedRead = yield* CurrentDerivedRead
			const derivable = derivedRead && (secret.meta.derivedFor?.includes(consumer.value) ?? false)
			if (!secret.meta.consumers.includes(consumer.value) && !derivable) {
				if (secret.meta.derivedFor?.includes(consumer.value) ?? false) {
					return yield* refusal(
						`${consumer.value} may receive only a value derived from ${secret.envKey}: read it through resolveDerived.`,
					)
				}
				return yield* refusal(
					`${consumer.value} may not read ${secret.envKey}: ${CATALOG_PATH} does not list it as a consumer.`,
				)
			}
			return yield* provider.load(path)
		}),
	)

const SECRET_ENVIRONMENTS = ["dev", "preview", "prod", "prod-eu"] satisfies ReadonlyArray<SecretEnvironment>

const isProdEnvironment = (environment: SecretEnvironment): boolean =>
	environment === "prod" || environment === "prod-eu"

/** The Infisical environment the deploy job exported (`INFISICAL_ENV_SLUG`). Unset on local `bun dev`. */
const loadedEnvironment = Config.option(Config.Literals(SECRET_ENVIRONMENTS, "INFISICAL_ENV_SLUG"))

/**
 * The catalog environment a deployed stage belongs to, derived from alchemy's `Stage`. Dev stages
 * return `none` so a local `bun dev` on `.env.local` (with `INFISICAL_ENV_SLUG` unset) is left
 * alone; CI jobs on `dev` still enforce `dev` via {@link loadedEnvironment}. `alchemy destroy`
 * (including PR teardown and the orphan sweep) skips the stack program (`buildWithoutProgram`), so
 * enforcing the stage's rules here does not break teardown.
 */
const stageEnvironment = ({ stage, region }: MapleDeployment): Option.Option<SecretEnvironment> => {
	switch (stage.kind) {
		case "prd":
			return Option.some(region === "eu" ? "prod-eu" : "prod")
		case "pr":
			return Option.some("preview")
		case "dev":
			return Option.none()
	}
}

/** Fails when `loaded` cannot legitimately supply secrets for `rawStage`. */
const refuseEnvironmentMismatch = (
	rawStage: string,
	deployment: MapleDeployment,
	loaded: SecretEnvironment,
) => {
	const target = stageEnvironment(deployment)
	if (deployment.stage.kind === "prd" && Option.isSome(target) && loaded !== target.value) {
		return Effect.fail(
			new Config.ConfigError(
				refusal(
					`Stage ${rawStage} expects the ${target.value} environment, but INFISICAL_ENV_SLUG is ${loaded}.`,
				),
			),
		)
	}
	if (deployment.stage.kind !== "prd" && isProdEnvironment(loaded)) {
		return Effect.fail(
			new Config.ConfigError(
				refusal(`Stage ${rawStage} cannot deploy with the ${loaded} environment loaded.`),
			),
		)
	}
	return Effect.void
}

/** Fails when `environment` holds a secret the catalog keeps out of it. Blank counts as unset. */
const refuseMisplaced = (
	environment: SecretEnvironment,
	stageContext?: { readonly rawStage: string; readonly loaded: Option.Option<SecretEnvironment> },
) =>
	Effect.gen(function* () {
		const provider = yield* ConfigProvider.ConfigProvider
		const held = yield* Effect.filter(
			Arr.filter(secrets, (secret) => !(secret.meta.environments?.includes(environment) ?? true)),
			(secret) => secret.optionalValue.parse(provider).pipe(Effect.map(Option.isSome)),
		)
		if (Arr.isReadonlyArrayNonEmpty(held)) {
			const keys = Arr.join(
				Arr.map(held, (secret) => secret.envKey),
				", ",
			)
			const message =
				stageContext !== undefined && !Option.contains(stageContext.loaded, environment)
					? Option.match(stageContext.loaded, {
							onNone: () =>
								`Stage ${stageContext.rawStage} (${environment}) cannot deploy while the environment holds ${keys}, which ${CATALOG_PATH} keeps out of ${environment}. Remove it there.`,
							onSome: (loaded) =>
								`Stage ${stageContext.rawStage} (${environment}) cannot deploy while the ${loaded} environment holds ${keys}, which ${CATALOG_PATH} keeps out of ${environment}. Load the ${environment} environment or remove it there.`,
						})
					: `The ${environment} environment holds ${keys}, which ${CATALOG_PATH} keeps out of it. Remove it there.`
			return yield* Effect.fail(new Config.ConfigError(refusal(message)))
		}
	})

/**
 * Run `effect` with the catalog guarding its config. Around the whole stack, a secret read outside
 * any deployable's scope (a Worker's init included) fails the deploy instead of going unchecked, as
 * does a secret kept out of either the loaded Infisical environment or the alchemy stage's target
 * environment (`pr-<n>` → `preview`, `prd` → `prod`, `prd-eu` → `prod-eu`).
 */
export const withSecretGuard = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const loaded = yield* loadedEnvironment
		const rawStage = yield* Effect.serviceOption(Stage)
		let stageCheck:
			| {
					readonly rawStage: string
					readonly deployment: MapleDeployment
					readonly target: Option.Option<SecretEnvironment>
			  }
			| undefined
		if (Option.isSome(rawStage)) {
			const deployment = yield* parseMapleDeploymentEffect(rawStage.value).pipe(
				Effect.mapError((error) => new Config.ConfigError(refusal(error.message))),
			)
			stageCheck = {
				rawStage: rawStage.value,
				deployment,
				target: stageEnvironment(deployment),
			}
		}
		if (stageCheck !== undefined && Option.isSome(loaded)) {
			yield* refuseEnvironmentMismatch(stageCheck.rawStage, stageCheck.deployment, loaded.value)
		}
		if (Option.isSome(loaded)) yield* refuseMisplaced(loaded.value)
		if (
			stageCheck !== undefined &&
			Option.isSome(stageCheck.target) &&
			!Option.contains(loaded, stageCheck.target.value)
		) {
			yield* refuseMisplaced(stageCheck.target.value, {
				rawStage: stageCheck.rawStage,
				loaded,
			})
		}
		return yield* effect.pipe(Effect.updateService(ConfigProvider.ConfigProvider, guard))
	})

/** Resolve `config` as `consumer`: the only way a deploy reads a catalog secret. */
export const resolveAs = <A>(consumer: SecretConsumer, config: Config.Config<A>) =>
	Effect.gen(function* () {
		const provider = yield* ConfigProvider.ConfigProvider
		return yield* config.parse(guard(provider))
	}).pipe(Effect.provideService(CurrentSecretConsumer, Option.some(consumer)))

/**
 * `derive(value)` of `config` resolved as `consumer`, for a secret that lists it in `derivedFor`:
 * the deployable is handed what `derive` returns, never the secret itself.
 */
export const resolveDerived = <A, E, R>(
	consumer: SecretConsumer,
	config: Config.Config<A>,
	derive: (value: A) => Effect.Effect<DerivedSecret, E, R>,
) =>
	resolveAs(consumer, config).pipe(
		Effect.provideService(CurrentDerivedRead, true),
		Effect.flatMap(derive),
		// The type already demands a minted value; this also stops one forced past it.
		Effect.filterOrFail(
			(derived): derived is DerivedSecret => isDerivedSecret(derived),
			() =>
				new Config.ConfigError(
					refusal(`resolveDerived for ${consumer} was handed a value no derivation minted`),
				),
		),
	)

/**
 * A Worker's config-sourced env, resolved as `consumer`. Also refuses a catalog secret read as a
 * plain value, which would make it a plain-text var on the Worker. By bound name only: one bound
 * under another name is not seen.
 */
export const resolveWorkerEnv = <A extends Record<string, unknown>>(
	consumer: SecretConsumer,
	config: Config.Config<A>,
) =>
	Effect.gen(function* () {
		const env = yield* resolveAs(consumer, config)
		const plainText = Arr.filter(
			Rec.keys(env),
			(name) => boundNames.has(name) && !Redacted.isRedacted(env[name]),
		)
		if (Arr.isReadonlyArrayNonEmpty(plainText)) {
			return yield* Effect.fail(
				new Config.ConfigError(
					refusal(
						`${consumer} would bind ${Arr.join(plainText, ", ")} as plain text. Bind it through its class in ${CATALOG_PATH}.`,
					),
				),
			)
		}
		return env
	})

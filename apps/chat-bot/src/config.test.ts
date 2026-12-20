import { ConfigProvider, Effect } from "effect"
import { expect, it } from "vitest"
import { resolveConnectorConfig as resolveConfig, type IngressConnector } from "./config.ts"
import { TEST_TOKEN_KEY, testSocketConnector } from "./test-support.ts"

/** Resolve against a Worker env the way the Worker does: through a `ConfigProvider` over it. */
const resolveConnectorConfig = (env: Record<string, unknown>, connector: IngressConnector) =>
	Effect.runSync(
		resolveConfig(connector).pipe(
			Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
		),
	)

it("resolving a connector's configuration", () => {
	// hands over the declared values, trimmed
	const result = resolveConnectorConfig({ [TEST_TOKEN_KEY]: "  a-token  " }, testSocketConnector())
	expect.soft(result).toEqual({ _tag: "ready", config: new Map([[TEST_TOKEN_KEY, "a-token"]]) })

	// leaves an optional setting out without calling the connector unconfigured
	const base = testSocketConnector()
	const connector: IngressConnector = {
		...base,
		ingress: {
			...base.ingress,
			requiredConfig: [
				...base.ingress.requiredConfig,
				{ name: "TEST_REGION", secret: false, optional: true },
			],
		},
	}
	expect.soft(resolveConnectorConfig({ [TEST_TOKEN_KEY]: "t" }, connector)).toEqual({
		_tag: "ready",
		config: new Map([[TEST_TOKEN_KEY, "t"]]),
	})
	expect.soft(resolveConnectorConfig({ [TEST_TOKEN_KEY]: "t", TEST_REGION: "eu" }, connector)).toEqual({
		_tag: "ready",
		config: new Map([
			[TEST_TOKEN_KEY, "t"],
			["TEST_REGION", "eu"],
		]),
	})
	// The required one still is.
	expect.soft(resolveConnectorConfig({ TEST_REGION: "eu" }, connector)).toEqual({
		_tag: "missing",
		names: [TEST_TOKEN_KEY],
	})

	// treats a blank value as absent rather than binding an empty string
	expect.soft(resolveConnectorConfig({ [TEST_TOKEN_KEY]: "   " }, testSocketConnector())).toEqual({
		_tag: "missing",
		names: [TEST_TOKEN_KEY],
	})

	// treats a binding that is not a string as absent
	// A Worker env carries resources as well as configuration, and a name
	// collision would otherwise hand a connector a namespace object.
	for (const value of [{}, { get: () => undefined }, null]) {
		expect.soft(resolveConnectorConfig({ [TEST_TOKEN_KEY]: value }, testSocketConnector())).toEqual({
			_tag: "missing",
			names: [TEST_TOKEN_KEY],
		})
	}
})

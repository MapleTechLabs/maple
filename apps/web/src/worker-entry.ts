/**
 * The deployed Worker's entry, as a plain module.
 *
 * `Cloudflare.Website.Vite` builds this through the Cloudflare Vite plugin and
 * deploys it as the Worker, which is why it is a module rather than the Effect
 * implementation the Worker class used to carry as its third argument: a vite
 * source owns the entry, and that argument has nowhere to go.
 *
 * `fetch` is the one place an Effect runs: the handler is an Effect end to end,
 * and the isolate's runtime carries the tracer and the OG renderer.
 */
import * as MapleCloudflareSDK from "@maple-dev/effect-sdk/cloudflare"
import { Layer, ManagedRuntime } from "effect"
import { FetchHttpClient } from "effect/http"
import { handleRequest } from "./handler"
import { OgRenderer } from "./og/render"
import { SERVICE_NAMES } from "./platform/service-identity"
import type { WebWorkerEnv } from "./worker-env"

const telemetry = MapleCloudflareSDK.make({
	serviceName: SERVICE_NAMES.worker,
	serviceNamespace: "core",
	repositoryUrl: "https://github.com/MapleTechLabs/maple",
})
// One per isolate, so neither the tracer nor the wasm renderer is rebuilt for every request.
const runtime = ManagedRuntime.make(Layer.mergeAll(telemetry.layer, OgRenderer.layer, FetchHttpClient.layer))

interface ExecutionContext {
	readonly waitUntil: (promise: Promise<unknown>) => void
}

export default {
	fetch: (request: Request, env: WebWorkerEnv, ctx: ExecutionContext): Promise<Response> =>
		runtime.runPromise(handleRequest(request, env)).finally(() => ctx.waitUntil(telemetry.flush(env))),
}

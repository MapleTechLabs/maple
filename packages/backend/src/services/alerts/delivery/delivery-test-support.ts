// Shared fixtures for the delivery transport suites.
import { AlertDeliveryError } from "@maple/domain/http"
import { Effect } from "effect"
import type { EffectTransportDeps } from "./Transport"

const unexpectedLinearCall = () =>
	Effect.fail(new AlertDeliveryError({ message: "unexpected Linear call", destinationType: "linear" }))

/** Linear deps for suites that send to no Linear destination: every call fails. */
export const unusedLinear: EffectTransportDeps["linear"] = {
	request: unexpectedLinearCall,
	findThread: unexpectedLinearCall,
	saveThread: unexpectedLinearCall,
	features: unexpectedLinearCall,
}

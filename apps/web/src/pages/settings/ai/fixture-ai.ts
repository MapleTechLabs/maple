/** The AI tab's fixtures: the OpenRouter key in each standing, and the auto-triage settings. */
import {
	AiTriageSettingsDocument,
	ModelProviderDocument,
	OpenRouterKeyDocument,
} from "@maple/domain/http"
import { Schema } from "effect"

export const keyDocument = (entitled: boolean, configured: boolean) =>
	Schema.decodeSync(OpenRouterKeyDocument)({
		entitled,
		configured,
		keyHint: configured ? "a1b2" : null,
		updatedAt: null,
		updatedBy: null,
	})

export const triageDocument = (enabled = true, maxRunsPerDay = 50) =>
	Schema.decodeSync(AiTriageSettingsDocument)({
		enabled,
		maxRunsPerDay,
		maxPassesPerDay: 300,
		usage: { runs: 6, passes: 31 },
		ordinaryPaused: false,
		priorityPaused: false,
		pausedDimension: null,
		resumesAt: null,
		updatedAt: null,
		updatedBy: null,
	})

/** The org's own endpoint row: `maple` when it runs on Maple's account. */
export const providerDocument = (
	provider: "maple" | "openai" | "anthropic" | "custom" = "maple",
	/** The deployment's issuer; null stands for a deployment that cannot sign at all. */
	issuer: string | null = "https://api.maple.test/_api/oidc/models",
) =>
	Schema.decodeSync(ModelProviderDocument)({
		provider,
		protocol: provider === "anthropic" ? "anthropic" : "openai",
		baseUrl: provider === "custom" ? "https://api.example.com/v1" : null,
		model: null,
		usesMapleAccount: provider === "maple",
		credential: "api_key",
		keyHint: provider === "maple" ? null : "a1b2",
		oidcIssuer: issuer,
		oidcAudience: issuer === null ? null : "maple-models",
		updatedAt: null,
		updatedBy: null,
	})

import { optionalString, stringWithDefault } from "@maple/infra/config-helpers"
import { Config } from "effect"
import { readOptionalConfig } from "@maple/backend-platform/config-read"

export const githubAppConfig = Config.all({
	GITHUB_APP_ID: optionalString("GITHUB_APP_ID"),
	GITHUB_APP_SLUG: optionalString("GITHUB_APP_SLUG"),
	GITHUB_APP_CLIENT_ID: optionalString("GITHUB_APP_CLIENT_ID"),
	GITHUB_API_BASE_URL: stringWithDefault("GITHUB_API_BASE_URL", "https://api.github.com"),
})

export const readGithubAppConfig = readOptionalConfig(githubAppConfig)

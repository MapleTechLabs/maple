import { optionalString } from "@maple/infra/config-helpers"
import { readOptionalConfig } from "@maple/backend-platform/config-read"

/** Comma-separated Slack user ids of the Maple team, added to every new support channel. */
export const supportSlackTeamUserIdsConfig = optionalString("MAPLE_SUPPORT_SLACK_TEAM_USER_IDS")
export const readSupportSlackTeamUserIds = readOptionalConfig(supportSlackTeamUserIdsConfig)

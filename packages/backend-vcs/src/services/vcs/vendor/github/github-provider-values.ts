import { GitCommitSha } from "@maple/domain/http"
import { Option, Schema } from "effect"

export const decodeGitShaOption = Schema.decodeUnknownOption(GitCommitSha)
export const finiteOrNull = (value: number) => (Number.isFinite(value) ? value : null)

// GitHub serves a stable avatar for any login at `<host>/<login>.png`, redirecting
// to that user's current avatar. Derive one from a login so commits whose ingestion
// path carries no avatar URL still resolve to a picture. The host is taken from the
// commit's own html URL (rather than hardcoding github.com) so github.com and GitHub
// Enterprise both stay correct. Returns null when there's no login (no commit author
// linked to a GitHub account) or the base URL can't be parsed — the only cases the
// dashboard renders with an initials fallback.
export const githubAvatarUrl = (htmlUrl: string, login: string | null): string | null => {
	if (!login) return null
	return Option.liftThrowable(
		() => new URL(`/${encodeURIComponent(login)}.png?size=64`, htmlUrl).href,
	)().pipe(Option.getOrNull)
}

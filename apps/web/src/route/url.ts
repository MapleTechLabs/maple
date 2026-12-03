import { Option, String as Str } from "effect"

/** A parsed absolute URL, the shape the route parser reads. `search` and `hash` exclude `?` and `#`. */
export type Url = Readonly<{
	protocol: string
	host: string
	port: Option.Option<string>
	pathname: string
	search: Option.Option<string>
	hash: Option.Option<string>
}>

const nonEmpty = Option.liftPredicate(Str.isNonEmpty)

/** Parses an absolute URL with the platform `URL`; `None` when it does not parse. */
export const fromString = (input: string): Option.Option<Url> => {
	if (!URL.canParse(input)) return Option.none()
	const url = new URL(input)
	// Split the href like the Foldkit parser did: the first `#`, then the first `?`.
	const [pathAndQuery, hashPart = ""] = Str.split(`${url.pathname}${url.search}${url.hash}`, "#")
	const [pathname, searchPart = ""] = Str.split(pathAndQuery, "?")
	return Option.some({
		protocol: url.protocol,
		host: url.hostname,
		port: nonEmpty(url.port),
		pathname: pathname === "" ? "/" : pathname,
		search: nonEmpty(searchPart),
		hash: nonEmpty(hashPart),
	})
}

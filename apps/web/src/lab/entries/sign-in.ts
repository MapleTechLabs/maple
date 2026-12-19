import { Schema } from "effect"
import { type FixtureLogin, signInFixturePage } from "../../pages/sign-in/fixtures"
import { labMount, nativeLab } from "../native-lab"

// `/lab/sign-in?item=<login>`: the self-hosted sign-in form (Effect UI) over a fake login that
// never answers, accepts, rejects the password or cannot reach the server. Type and submit to see it.

const ITEMS = [
	"pending",
	"accepted",
	"rejected",
	"unreachable",
] as const satisfies ReadonlyArray<FixtureLogin>

const isItem = Schema.is(Schema.Literals(ITEMS))

export const lab = nativeLab("Sign-in", (search) => {
	const requested = search.get("item")
	const item = isItem(requested) ? requested : "rejected"
	return labMount(`sign-in-${item}`, signInFixturePage(item), {})
})

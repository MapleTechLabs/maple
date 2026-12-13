import { toLoadFailure } from "@maple/views/data/load-failure"

export const failure = toLoadFailure(new Error("The warehouse is down"))

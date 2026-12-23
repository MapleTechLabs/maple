#!/usr/bin/env bun
/** Generates `src/i18n/messages.js` for the tests; `astro dev`, `build` and `sync` do it themselves. */
import { writeMessages } from "../src/i18n/generate"

writeMessages()

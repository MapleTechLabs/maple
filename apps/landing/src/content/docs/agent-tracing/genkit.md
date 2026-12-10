---
title: "Trace Genkit agents with OpenTelemetry"
description: "Send Genkit for Node.js flow, model, and tool spans to Maple with OpenTelemetry, grouped into one Agent Session per conversation."
group: "AI Frameworks"
order: 16
navLabel: "Genkit"
icon: "googleadk"
---

Genkit traces every flow, model call and tool call with OpenTelemetry, but it records them under its own `genkit:*` attributes, which [Agent Sessions](/docs/agent-sessions/overview) doesn't read. You export those spans to Maple and add a small span processor that copies them to the GenAI attributes Maple reads. You also pass a conversation id in each flow, or each message becomes its own session.

This guide covers Genkit for Node.js. You need `genkit` 1.22 or newer and Node.js 20 or newer.

## Quick setup with a coding agent

Copy this prompt into a coding agent that can run shell commands, such as Claude Code, Codex or Cursor. It installs the [maple-agent-tracing-genkit](https://github.com/MapleTechLabs/maple/tree/main/skills/maple-agent-tracing-genkit) skill and follows it.

```text
Set up Maple agent tracing for Genkit in this project.

Install the skill, then follow it:
npx skills add MapleTechLabs/maple/skills --skill maple-agent-tracing-genkit -y

My Maple ingest key is maple_pk_... and my organization is in the US region.
```

Use the **Public key** (`maple_pk_…`) from **Settings → Ingestion**. The agent may write the key into your source code, and a public key can only send telemetry, so it is safe to commit. If your organization is in the EU region, change `US` to `EU` in the prompt.


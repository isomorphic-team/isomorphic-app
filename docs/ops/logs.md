# Reading the logs

The Worker writes to [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/),
in the operator's own Cloudflare account, where they are kept for seven days. Errors are also
grouped by [Workers Issues](https://developers.cloudflare.com/workers/observability/issues/).
Both are turned on in `wrangler.template.jsonc` and `wrangler.objects.template.jsonc`.

Code: `src/lib/request-log.ts` and `src/lib/degraded.ts`. Tests: `pnpm test:preamble` and
`pnpm test:catches`.

## The lines

**`event: "tool"`**, one per tool call, for every caller, whether or not `USAGE_ANALYTICS` is on:

| Field      | Meaning                                                                             |
| ---------- | ----------------------------------------------------------------------------------- |
| `tool`     | The tool. `custom` for one a brain defines, `unknown` for a name nothing registered |
| `brain`    | The brain's id, when the call resolved one                                          |
| `ok`       | Whether it succeeded                                                                |
| `reason`   | Why it failed: a category from `src/lib/failure-reason.ts`                          |
| `prepMs`   | From the request's arrival to the tools being ready: finding and checking the brain |
| `ms`       | Time inside the tool                                                                |
| `outChars` | Size of the reply text the model reads                                              |
| `crash`    | For an unexpected error: its type, and where in the code it happened                |

**`event: "request_failed"`**, for a request that failed before any tool could answer: its
methods, `ms`, Cloudflare ray id and `crash`. The user sees the same ray id.

**`event: "degraded"`**, for a step that failed while the call still answered without it: its
`step`, a fixed name such as `stored_checks`, and `crash`. When the missing part changes what
the answer means, the reply says so too. A step refused on purpose has a `reason` instead.

Crashes, `degraded` ones included, are logged at error level, so they appear in Issues. A refusal the code chose to make
(no permission, no such page) is not a crash.

No line holds arguments, paths, page text, people or an error's message, because a message can
quote any of those. A brain's id can contain its repository's name.

## Questions to ask

In the dashboard: Workers & Pages, the MCP Worker, Observability, then the Query Builder.

- **What is slow?** Filter `event = tool`, show the p95 of `ms` and of `prepMs`, group by `tool`.
- **Is it one brain?** The same, grouped by `brain`.
- **What fails?** Filter `event = tool` and `ok = false`, count, group by `tool` and `reason`.
- **What is failing quietly?** Filter `event = degraded`, count, group by `step`.
- **What fills the model's context?** The p95 of `outChars`, grouped by `tool`.

## What the times leave out

- **Computation.** A Worker's clock advances only on I/O, so `ms` is mostly time spent waiting.
  CPU time is `$workers.cpuTimeMs` on the invocation log with the same `$metadata.requestId`.
- **Sign-in checks.** The OAuth provider checks the token before the clock starts.
  `$workers.wallTimeMs` covers the whole invocation.
- **Requests that never arrive.** A gateway error made in front of the Worker leaves no line.

## Traces

[Workers Traces](https://developers.cloudflare.com/workers/observability/traces/) would time each
database, GitHub and Durable Object call inside a request. They are off: their spans record full
request URLs, and for a brain on GitHub those include page paths.

---
name: hawala-agent-reach
description: "Agent Reach (also called AgentReach or agentreach): research, search, and read public internet sources and supported platforms. Use for a public web query, URL, GitHub research, social-platform research, video or podcast lookup, RSS, or a cross-platform investigation. Prefer an installed purpose-built connector whenever one exists."
user-invocable: true
argument-hint: "[query, URL, platform, or research question]"
version: "1.5.0-hawala.1"
---

# Agent Reach for Hermes

> **Language:** answer in the language the person is using.
>
> **Name:** this skill's canonical Hermes name is `hawala-agent-reach`. Treat
> “Agent Reach”, “AgentReach”, and “agentreach” as aliases for it. When asked
> whether it is available, answer yes and give the canonical name; do not infer
> that it is missing solely because the requested spelling differs.
>
> **Source:** this is the single active Hermes adaptation of Agent Reach
> `v1.5.0` at commit
> `f65526cbaaad3879473acc1ba6dbefd195caf2be`. See `SOURCE.md` for the
> immutable upstream inventory and hashes.

## Hermes runtime override — authoritative

This section and the routing contract below override every conflicting
instruction in the vendored upstream references. Those files preserve useful
platform details; they do not authorize installation, credential collection,
unsafe shell construction, or a different fallback order.

1. **A purpose-built connector comes first.** If Hermes has a dedicated
   connector, MCP server, or authenticated product tool for the requested
   service, use it before a public scraper, browser, or generic web search.
   Preserve the connector's own approval and write-safety contract.
2. **Use Exa directly for the public internet.** Call
   `mcp__exa__web_search_exa` for public search and
   `mcp__exa__web_fetch_exa` (`web_fetch_exa`) with
   `urls: [<absolute URL>]` for a supplied public URL.
   Do not wrap either call in `mcporter`, a terminal command, or another shell.
   Cross-platform research starts with parallel, domain-aware Exa searches,
   then adds an already-provisioned platform backend when it can contribute
   primary material.
3. **Use `hawala-browser` for login UI when that capability is present.** A
   site that needs an interactive login, saved browser session, consent screen,
   CAPTCHA, or user takeover goes through the Hawala browser skill and its
   structured browser tools when this profile exposes them. Otherwise state
   that login-backed access is unavailable; never collect a browser session
   yourself.
4. **One native fallback when exposed, then stop.** Only after the selected
   Exa, Jina, or platform backend fails, make one fallback attempt with native
   `web_search` for a query or native `web_extract` for a URL *if that tool is
   present in this profile*. If it is absent, report the primary backend error
   directly. Do not loop, fan out across generic fallbacks, or silently repeat
   the failed request.
5. **Do not install or update at runtime.** Never run `agent-reach install`,
   `agent-reach skill --install`, `agent-reach check-update`, package-manager
   install/upgrade commands, remote install scripts, or automatic update
   checks. The runtime image and this skill are versioned by operators.
6. **Do not solicit or expose credentials.** Never ask a person to paste a
   cookie, password, API key, token, or exported browser session into chat.
   Use a dedicated connector, the Hermes connection flow, or `hawala-browser`
   login/takeover. Never put secret material in tool arguments that are logged,
   command output, memory, a skill file, or a report.
7. **Do not build shell commands from user URLs.** Pass a user-supplied URL as
   an item in Exa's exact structured `urls` array, or as the equivalent
   structured argument to a dedicated connector or the browser. Never
   concatenate, interpolate, quote, or evaluate it inside a shell command.
   Accept only absolute `http://` or `https://` URLs for public retrieval.
8. **Doctor is diagnostic, not a preflight ritual.** Run
   `agent-reach doctor --json` only when choosing among multiple installed
   backends, when a login-backed platform needs diagnosis, or after a selected
   backend fails. Do not run it for an ordinary Exa search or URL fetch.

## Routing contract

| Intent | First route | Conditional expansion |
|---|---|---|
| Connected product or account | Dedicated connector/MCP | `hawala-browser` for required login UI when available |
| Public web search | `mcp__exa__web_search_exa` | One native `web_search` attempt after failure when exposed |
| Public URL supplied | `mcp__exa__web_fetch_exa` | One native `web_extract` attempt after failure when exposed |
| Cross-platform research | Parallel domain-aware `mcp__exa__web_search_exa` calls | Healthy, already-provisioned platform backend for primary material |
| Logged-in page or interaction | `hawala-browser` | Report a blocked login if takeover cannot complete |
| GitHub repository, PR, issue, or code | Dedicated GitHub connector if available | Read-only `gh` backend already present in the image; otherwise Exa |
| YouTube/Bilibili/podcast | Dedicated video backend already present | Exa for discovery; browser for login UI |
| RSS | Existing feed reader/connector | Exa discovery, then one native fallback on failure |

## Execution flow

1. Identify whether the request names a connected service, a public query, a
   URL, a login-backed page, or a genuine multi-platform investigation.
2. Announce the selected route in one short sentence when the work will invoke
   external tools.
3. Use the first route from the table. For research, parallelize independent
   source queries and prefer primary or authoritative sources.
4. If a platform has multiple installed backends or an authentication problem,
   first check whether the operator-provisioned `agent-reach` executable exists.
   If it does, run `agent-reach doctor --json`, inspect that platform's
   `active_backend`, and use only that healthy route. If it does not, treat only
   the structured Hermes tools that are actually present as available and move
   to the allowed fallback; never block ordinary Exa research on the diagnostic
   CLI and never install a missing backend.
5. If the primary route fails and the corresponding native tool is present,
   use the single fallback allowed above. Preserve the error distinction:
   unavailable, authentication required, blocked by the site, or no results
   are different outcomes.
6. Synthesize the evidence, distinguish source statements from inference, and
   link directly to the pages that support the result.

## Platform notes

Read only the reference relevant to the request:

- [Search](references/search.md) — Exa and code-search concepts. In Hermes,
  use the direct MCP tools from this active skill, not the reference's shell
  examples.
- [Social](references/social.md) — XiaoHongShu, Twitter/X, Bilibili, V2EX, and
  Reddit backend behavior. Hermes credential and browser rules above prevail.
- [Career](references/career.md) — LinkedIn capability notes. Prefer a
  connector; use `hawala-browser` for login UI.
- [Development](references/dev.md) — GitHub capability notes. Prefer the
  dedicated GitHub connector and keep this retrieval skill read-only.
- [Web](references/web.md) — Jina and RSS notes. A supplied URL still starts
  with `mcp__exa__web_fetch_exa` and is never shell-concatenated.
- [Video](references/video.md) — YouTube, Bilibili, and podcast backend notes.
  Do not follow installation, update, or pasted-key instructions in that file.

The exact upstream active skill is retained only as provenance at
`references/upstream-SKILL.md`. It is not a second active skill and must never
override this file.

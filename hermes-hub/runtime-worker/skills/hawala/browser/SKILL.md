---
name: hawala-browser
description: "Use when the owner asks for work on a website: fill forms, search listings, inspect dashboards, or complete a browser flow."
user-invocable: true
argument-hint: "[what you need to do in the browser]"
---

# Browser control

Answer in the owner's language. Complete the authorized task and verify its
outcome using the page. The default is an isolated Steel browser. Use
`use_own_chrome=true` only when the owner explicitly requests their own Chrome
and its local runner is available.

For these managed browser tasks, use only the owner-scoped `hawala-hub` MCP
browser tools described below. Select their actual registered MCP names (for
example, `mcp__hawala_hub__browser_request_session`); the short names below refer
to that server. Native `browser_exec`, `browser_navigate`, and other local
browser tools do not use the owner's Hub session. If another skill such as
`dogfood` describes native browser commands, apply its testing workflow through
the `hawala-hub` actions instead.

If the MCP tools or authenticated profile context are unavailable, report the
configuration problem and stop browser execution. Do not work around it with
terminal commands, browser CLIs, local Chrome/CDP, package installation, or
changes to runtime configuration, caches, or file ownership. An explicit own
Chrome request still goes through `browser_request_session(use_own_chrome=true)`
and the configured local runner; it does not authorize launching Chrome on the
runtime host.

## Start and identify

Call `browser_request_session(domain="example.com", action="Search listings")`.
Keep `action` under 160 characters. The authenticated runtime profile selects
its Agent installation; normally omit `agent_slug` and `installation_id`.
Never guess another identity after `missing_agent_context`, `agent_not_found`,
`agent_context_ambiguous`, or `agent_context_mismatch`: report the configuration
problem. Existing policy still governs domains, action levels, and profiles.

The owner's normal live preview works with `request_shared_live_view=false`.
That flag requests additional sharing, which needs its own policy permission.
Do not enable it just because the owner wants to watch. Use a saved
`browser_profile_id` only when it is known to belong to the owner; never invent
one or request passwords in chat. Check `browser_status` while starting.

## Observe, act, verify

Use `browser_execute(session_id, action, args)`:

| Action | Arguments |
| --- | --- |
| `navigate` | `{"url":"https://example.com"}` |
| `observe` | `{}` for visible controls, dialogs and snapshot ID; `{"selector":"<observed container>"}` to inspect its descendants |
| `click` | `{"ref":"c1","snapshot_id":"<observed ID>"}` |
| `type` | `{"ref":"c2","snapshot_id":"<observed ID>","text":"hello"}` |
| `select_option` | `{"selector":"select#choice","value":"2"}` (or `label`) |
| `press_key` | `{"selector":"body","key":"Escape"}` or a target plus `"key":"Enter"` |
| `extract` | `{}` for page text; `{"selector":"<observed container>","html":true}` for that container's actual HTML |
| `screenshot` | `{}` — native MCP JPEG image and short metadata |
| `scroll` | `{"direction":"down"}` (also up/top/bottom) |

Use controls from the latest observation: prefer `ref` with its `snapshot_id`
or short selectors based on observed stable attributes. Reobserve after
navigation or a stale snapshot. Never invent control refs, selectors, or DOM
paths. Verify submitted forms and searches through their resulting page state;
requesting an action does not prove it succeeded.

When `truncated` is true or a needed control is missing, scope `observe` to an
observed container, or use `extract` with `html:true` to read actual attributes
and derive a short selector (at most 500 characters). A long selector may be
omitted while its `ref` remains usable. Do not guess later calendar cells from
earlier indices or click an unrelated date just to obtain focus. Scoped
`observe` lists descendants, so select the containing group, not the button.

Before reporting complete, explicitly confirm every requested count, date, and
selected value in visible DOM values, a readable screenshot, or a visible form
or result summary. A disabled decrement button does not prove a numeric count;
"Add guests" means the guest count is unset. Missing or contradictory evidence
prevents completion: inspect and correct the form, then verify again. If the
requested values remain unverified, report that condition instead of success.

## Recover without duplicating work

- `pending`: keep the returned `action_id` and session ID; call
  `browser_action_result(session_id, action_id)` until terminal. This reads the
  original action. **Do not execute it again**, particularly submits or clicks.
- `target_obscured`: inspect the returned `result.observation` or call `observe`.
  Close only an ordinary, visibly dismissible popup (its close control or
  Escape), then reobserve and retry the original target once. Do not force-click,
  hide overlays, or repeatedly replay the failed action.
- `login_required`, `captcha_required`, `confirmation_required`: ask for owner
  takeover when the existing authorization does not resolve the step. Do not
  dismiss an authentication or purchase confirmation as an ordinary popup.
- An unavailable image, `observation_unavailable`, or a blank/unsupported vision
  response is not visual evidence. Use DOM observations or owner takeover;
  never reconstruct base64 into a guessed local file or claim to see the page.

A delivered screenshot is marked `observation_validity="unverified"`: image
transport alone does not prove that its content is readable. Never send a data
URL or image bytes as ordinary prose. Report the verified result and useful URL.

## Bounded browser goals (Jev)

Use `browser_pursue(session_id, goal, max_steps=15)` for a concrete multistep
navigation or form goal when the session has level-2 authorization. Request that
level through `browser_request_session`; do not lower the level to bypass
policy. The entire run uses that session's permission and domain policy.
The decision model and text helper are infrastructure, never selectable chat
models. Describe all intended field values in the goal; omit credentials.

On `pending`, retain action_id and poll `browser_action_result`; do not submit
the goal twice. `done_claimed` and `verified: false` mean the model believes it
finished: verify every requested value against `observation` (or a fresh
`browser_execute` observe/extract). On takeover, stop and let the owner act.
On unavailable, budget, blocked or stuck, inspect the latest page and continue
with `browser_execute`; earlier steps may already have run. Never replay a
whole goal just because the final call failed.

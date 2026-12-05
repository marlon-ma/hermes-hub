-- Let a Slack reply carry the name its owner chose.
--
-- One Slack app serves the whole workspace, so the sidebar name is shared and
-- cannot be per-user. The byline on each message can be — chat.postMessage
-- accepts `username` when the app holds chat:write.customize — and the name
-- already exists as personal_agent_setups.display_name.
--
-- display_name was selectable by `authenticated` but user_id was not, so the
-- worker could read the column without being able to tell whose row it was
-- reading. With one employee that happens to return the right answer; with two
-- it silently returns someone else's agent name. This grants the one column
-- needed to filter correctly, and nothing more.

grant select (user_id) on public.personal_agent_setups to authenticated;

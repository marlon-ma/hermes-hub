"use client";

import { LoaderCircle, LockKeyhole, Plus, Unplug } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import type { PersonalSlackState } from "@/lib/hermes/personal-slack";
import { SlackLogo } from "@/components/brand-logos";
import { PersonalSlackHealth } from "@/components/personal-slack-health";
import { Note, Panel, Pill, StatusDot, Tile, TileList } from "@/components/ui";

const errorMessages: Record<string, string> = {
  callback_failed: "Slack identity verification did not finish. Please try again.",
  identity_in_use: "That Slack account is already linked to another Stack account.",
  identity_verification_failed: "Slack returned an identity that could not be verified.",
  nonce_mismatch: "The Slack authorization session could not be verified. Please restart it.",
  not_configured: "The My Saad Slack App still needs administrator configuration.",
  oauth_denied: "Slack authorization was cancelled.",
  runtime_not_ready: "My Saad is not attached to a ready Personal runtime yet.",
  save_failed: "Slack verified you, but the link could not be saved. Please try again.",
  start_failed: "Slack authorization could not be started.",
  status_failed: "Slack connection status is unavailable right now.",
  state_mismatch: "The Slack authorization session expired. Please restart it.",
  token_exchange_failed: "Slack could not complete authorization.",
  wrong_workspace: "Choose the Stack Slack workspace to connect My Saad.",
};

export function PersonalSlackConnection({
  compact = false,
  configured,
  initialError,
  initialState,
  personalRuntimeReady,
}: {
  compact?: boolean;
  configured: boolean;
  initialError?: string | null;
  initialState: PersonalSlackState;
  personalRuntimeReady: boolean;
}) {
  const [connection, setConnection] = useState(initialState);
  const [pending, setPending] = useState(false);
  const [creatingChannel, setCreatingChannel] = useState(false);
  const [error, setError] = useState(
    initialError ? errorMessages[initialError] || "Slack connection needs attention." : null,
  );

  useEffect(() => {
    if (initialError) toast.error(errorMessages[initialError] || "Slack connection needs attention.");
  }, [initialError]);

  async function disconnect() {
    if (typeof window !== "undefined" && !window.confirm("Disconnect Slack? My Saad will leave your Slack workspace.")) return;
    setPending(true);
    setError(null);
    try {
      const response = await fetch("/api/personal/connections/slack", { method: "DELETE" });
      if (!response.ok) throw new Error("Slack could not be disconnected.");
      setConnection({
        connected: false,
        displayName: null,
        homeChannelId: null,
        homeChannelName: null,
        teamId: null,
        teamName: null,
        userId: null,
      });
      toast.success("Slack disconnected.");
    } catch (disconnectError) {
      const message = disconnectError instanceof Error ? disconnectError.message : "Slack could not be disconnected.";
      setError(message);
      toast.error(message);
    } finally {
      setPending(false);
    }
  }

  async function createChannel() {
    setCreatingChannel(true);
    setError(null);
    try {
      const response = await fetch("/api/personal/slack/home-channel", { method: "POST" });
      const payload = await response.json().catch(() => ({})) as {
        channelId?: unknown;
        channelName?: unknown;
        error?: unknown;
      };
      if (!response.ok) {
        throw new Error(
          typeof payload.error === "string"
            ? payload.error
            : "Could not create your private channel.",
        );
      }
      if (typeof payload.channelId !== "string") throw new Error("Slack did not return a channel.");
      setConnection((current) => ({
        ...current,
        homeChannelId: payload.channelId as string,
        homeChannelName: typeof payload.channelName === "string" ? payload.channelName : "",
      }));
      toast.success("Private channel created.");
    } catch (channelError) {
      const message = channelError instanceof Error
        ? channelError.message
        : "Could not create your private channel.";
      setError(message);
      toast.error(message);
    } finally {
      setCreatingChannel(false);
    }
  }

  const account = [connection.displayName ? `@${connection.displayName.replace(/^@/, "")}` : null, connection.teamName]
    .filter(Boolean)
    .join(" · ");
  const locked = !configured || !personalRuntimeReady;

  return (
    <Panel as="section" className={`connector-provider${compact ? " connector-provider-compact" : ""}`} pad={compact ? "sm" : "md"}>
      <header className="connector-provider-header">
        <div className="connector-logo"><SlackLogo /></div>
        <div className="connector-provider-copy">
          <div className="connector-provider-name">Slack</div>
          <div className="connector-provider-description">
            {connection.connected
              ? "My Saad is in your Slack — a private DM entrance to your Personal Runtime."
              : "A private DM entrance to the same memory, tools, and Super Agent that live in your Personal Container."}
          </div>
        </div>
        {!connection.connected ? (
          <a
            aria-disabled={locked}
            className="soft-button connector-add-account"
            href={locked ? "/connections" : "/api/personal/connections/slack"}
            onClick={(event) => {
              if (locked) event.preventDefault();
            }}
          >
            {locked
              ? <LockKeyhole aria-hidden="true" size={14} />
              : <Plus aria-hidden="true" size={14} />}
            {!personalRuntimeReady ? "Create My Saad first" : configured ? "Connect to Slack" : "Admin setup required"}
          </a>
        ) : null}
      </header>

      {error ? <Note className="connector-inline-error" role="alert" tone="attention">{error}</Note> : null}

      {connection.connected ? (
        <div className="connector-provider-body ui-stack">
          <TileList className="connector-accounts" well>
            <Tile
              className="connector-account-row"
              description="Only this Slack user ID routes to your runtime."
              leading={<StatusDot tone="positive" />}
              leadingTone="bare"
              static
              title={<>
                <Pill tone="accent">Personal</Pill>
                <span className="connector-account-hint">{account || "Slack identity verified"}</span>
              </>}
              trailing={(
                <button aria-label="Disconnect Slack" className="icon-button" disabled={pending} onClick={() => void disconnect()} type="button">
                  {pending ? <LoaderCircle aria-hidden="true" className="spin" size={15} /> : <Unplug aria-hidden="true" size={15} />}
                </button>
              )}
            />
            {connection.homeChannelId ? (
              <Tile
                className="connector-account-row"
                description="Your private channel — @Saad to start a task; each new thread is a fresh session."
                leading={<StatusDot tone="positive" />}
                leadingTone="bare"
                static
                title={<span className="connector-account-hint">#{connection.homeChannelName || "private channel"}</span>}
              />
            ) : null}
          </TileList>
          {!connection.homeChannelId ? (
            <div>
              <button
                className="soft-button"
                disabled={creatingChannel}
                onClick={() => void createChannel()}
                type="button"
              >
                {creatingChannel ? (
                  <LoaderCircle aria-hidden="true" className="spin" size={14} />
                ) : (
                  <Plus aria-hidden="true" size={14} />
                )}
                Create private channel
              </button>
            </div>
          ) : null}
          <PersonalSlackHealth />
        </div>
      ) : null}
    </Panel>
  );
}

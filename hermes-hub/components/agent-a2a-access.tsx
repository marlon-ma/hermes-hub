"use client";

import { Copy, KeyRound, LoaderCircle, Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { KeyValueList, Note, Panel, Pill, SectionHeader, TextField, Tile, TileList } from "@/components/ui";

type TokenRow = {
  id: string;
  peer_name: string;
  token_prefix: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
};

/** A code value with its copy button — the card URL and a freshly minted token. */
function CopyableCode({ value, label, onCopy }: { value: string; label: string; onCopy: (text: string, label: string) => void }) {
  return (
    <span className="agent-a2a-code">
      <code>{value}</code>
      <button className="soft-button" onClick={() => onCopy(value, label)} type="button"><Copy aria-hidden="true" size={13} /> Copy</button>
    </span>
  );
}

/**
 * A2A access for one agent: the public agent-card URL other agents fetch, and
 * the peer tokens they present. The Hub fronts the runtime's A2A listener, so
 * a token here reaches exactly this agent and nothing else on the runtime.
 */
export function AgentA2AAccess({
  agentId,
  cardUrl,
  initialTokens,
  ready,
}: {
  agentId: string;
  cardUrl: string | null;
  initialTokens: TokenRow[];
  ready: boolean;
}) {
  const [tokens, setTokens] = useState(initialTokens);
  const [peerName, setPeerName] = useState("");
  const [minted, setMinted] = useState<{ token: string; peerName: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const mutation = useRef(false);

  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`${label} copied.`);
    } catch {
      toast.error("Could not copy. Select the text and copy it by hand.");
    }
  }

  async function mint() {
    if (mutation.current) return;
    mutation.current = true;
    setBusy("mint");
    try {
      const response = await fetch(`/api/agents/${agentId}/a2a-tokens`, {
        body: JSON.stringify({ peerName: peerName.trim().toLowerCase() }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const body = await response.json().catch(() => null) as { token?: string; row?: TokenRow; error?: string } | null;
      if (!response.ok || !body?.token || !body.row) throw new Error(body?.error || "The token could not be created.");
      setTokens((current) => [body.row as TokenRow, ...current]);
      setMinted({ token: body.token, peerName: body.row.peer_name });
      setPeerName("");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The token could not be created.");
    } finally {
      mutation.current = false;
      setBusy(null);
    }
  }

  async function revoke(row: TokenRow) {
    if (mutation.current) return;
    if (!window.confirm(`Revoke ${row.peer_name}'s access? Their token stops working immediately.`)) return;
    mutation.current = true;
    setBusy(row.id);
    try {
      const response = await fetch(`/api/agents/${agentId}/a2a-tokens`, {
        body: JSON.stringify({ id: row.id }),
        headers: { "Content-Type": "application/json" },
        method: "DELETE",
      });
      const body = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) throw new Error(body?.error || "The token could not be revoked.");
      setTokens((current) => current.map((entry) => (entry.id === row.id ? { ...entry, revoked_at: new Date().toISOString() } : entry)));
      if (minted?.peerName === row.peer_name) setMinted(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The token could not be revoked.");
    } finally {
      mutation.current = false;
      setBusy(null);
    }
  }

  const live = tokens.filter((row) => !row.revoked_at);
  const revoked = tokens.filter((row) => row.revoked_at);

  return (
    <Panel pad="md" className="agent-a2a" aria-labelledby="agent-a2a-title">
      <SectionHeader
        as="h2"
        title={<span id="agent-a2a-title">Other agents (A2A)</span>}
        hint={<span className="agent-a2a-intro">Another company&apos;s agent, or any A2A client, can talk to this agent through the Hub. Give them the card URL and a token minted for them; the token reaches this agent only.</span>}
      />
      {!ready ? (
        <Note role="status" icon={<KeyRound aria-hidden="true" />}>
          This agent&apos;s runtime is not serving A2A yet. It picks it up on its next update.
        </Note>
      ) : (
        <div className="ui-stack">
          {cardUrl ? <KeyValueList items={[{ key: "Card URL", value: <CopyableCode value={cardUrl} label="Card URL" onCopy={copy} /> }]} /> : null}
          <form className="agent-a2a-mint ui-toolbar" onSubmit={(event) => { event.preventDefault(); void mint(); }}>
            <TextField
              className="agent-a2a-peer"
              aria-label="Peer name"
              disabled={Boolean(busy)}
              maxLength={63}
              onChange={(event) => setPeerName(event.target.value)}
              pattern="[a-z0-9][a-z0-9._-]*"
              placeholder="Who is this for? e.g. acme-research-bot"
              value={peerName}
              wrapperProps={{ "data-grow": "true" } as React.ComponentPropsWithoutRef<"div">}
            />
            <button className="primary-button" disabled={Boolean(busy) || !peerName.trim()} type="submit">
              {busy === "mint" ? <LoaderCircle aria-hidden="true" className="spin" size={14} /> : <Plus aria-hidden="true" size={14} />} Mint token
            </button>
          </form>
          {minted ? (
            <Note tone="accent" className="agent-a2a-minted" role="status" icon={<KeyRound aria-hidden="true" />}>
              <p>Token for <strong>{minted.peerName}</strong>. Shown once; copy it now.</p>
              <CopyableCode value={minted.token} label="Token" onCopy={copy} />
              <p>Callers send it as <code>Authorization: Bearer …</code> with JSON-RPC to the card URL&apos;s base.</p>
            </Note>
          ) : null}
          {live.length === 0 && revoked.length === 0 ? (
            <p className="agent-a2a-note">No peers yet.</p>
          ) : (
            <TileList well as="ul" aria-label="Peer tokens">
              {[...live, ...revoked].map((row) => (
                <li key={row.id}>
                  <Tile
                    static
                    size="sm"
                    className="agent-a2a-row"
                    data-revoked={Boolean(row.revoked_at)}
                    leading={<KeyRound size={15} />}
                    leadingTone={row.revoked_at ? undefined : "positive"}
                    title={<>{row.peer_name}<Pill tone={row.revoked_at ? "neutral" : "positive"} dot>{row.revoked_at ? "Revoked" : "Live"}</Pill></>}
                    description={(
                      <>
                        <code>{row.token_prefix}…</code>
                        {" · "}
                        {row.revoked_at
                          ? `revoked ${new Date(row.revoked_at).toLocaleDateString()}`
                          : row.last_used_at
                            ? `last used ${new Date(row.last_used_at).toLocaleString()}`
                            : "never used"}
                        {row.expires_at && !row.revoked_at ? ` · expires ${new Date(row.expires_at).toLocaleDateString()}` : ""}
                      </>
                    )}
                    trailing={!row.revoked_at ? (
                      <button className="soft-button" disabled={Boolean(busy)} onClick={() => void revoke(row)} type="button">
                        <Trash2 aria-hidden="true" size={13} /> Revoke
                      </button>
                    ) : undefined}
                  />
                </li>
              ))}
            </TileList>
          )}
        </div>
      )}
    </Panel>
  );
}

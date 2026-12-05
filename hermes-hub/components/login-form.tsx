"use client";

import { Building2, KeyRound, LogIn } from "lucide-react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useState } from "react";
import { Note, SegmentedTabs, TextField } from "@/components/ui";
import { createClient } from "@/lib/supabase/client";

type Mode = "signin" | "register";

export function LoginForm({ configured }: { configured: boolean }) {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>("signin");
  const [pending, setPending] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [notice, setNotice] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");

  function validEmail(value: string) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  }

  async function signIn() {
    if (!configured || pending) return;
    const trimmed = email.trim().toLowerCase();
    if (!validEmail(trimmed)) {
      setErrorMessage("Enter a valid email address.");
      return;
    }
    if (!password) {
      setErrorMessage("Enter your password.");
      return;
    }
    setPending(true);
    setErrorMessage("");
    setNotice("");
    const supabase = createClient();
    const { error } = await supabase.auth.signInWithPassword({ email: trimmed, password });
    if (error) {
      setPending(false);
      setErrorMessage("That email and password don't match. Reset your password if you've forgotten it.");
      return;
    }
    router.push("/home");
    router.refresh();
  }

  async function registerAllowlist() {
    if (!configured || pending) return;
    const trimmed = email.trim().toLowerCase();
    if (!validEmail(trimmed)) {
      setErrorMessage("Enter a valid email address.");
      return;
    }
    if (password.length < 8) {
      setErrorMessage("Password must be at least 8 characters.");
      return;
    }
    if (password !== confirm) {
      setErrorMessage("Passwords do not match.");
      return;
    }

    setPending(true);
    setErrorMessage("");
    setNotice("");
    const supabase = createClient();
    const { data, error } = await supabase.auth.signUp({ email: trimmed, password });
    if (error) {
      setPending(false);
      // Already registered? Point them at the Sign in tab rather than silently
      // trying their password — an explicit door beats a hidden fallback.
      if (error.code === "user_already_exists" || /already registered/i.test(error.message)) {
        setMode("signin");
        setErrorMessage("That email is already registered. Sign in with your password below.");
        return;
      }
      setErrorMessage(error.message);
      return;
    }
    // Email confirmations are disabled project-wide, so a successful signup
    // returns a session immediately and the allowlist hook already gated the
    // email. If a session is missing anyway, say what happened rather than
    // leaving the person on an empty screen.
    if (data.session) {
      router.push("/home");
      router.refresh();
      return;
    }
    setPending(false);
    setNotice("Account created — check your inbox for a confirmation link.");
  }

  async function resetPassword() {
    if (!configured || pending) return;
    const trimmed = email.trim().toLowerCase();
    if (!validEmail(trimmed)) {
      setErrorMessage("Enter your email above, then choose Forgot password.");
      return;
    }
    setPending(true);
    setErrorMessage("");
    setNotice("");
    const supabase = createClient();
    // The recovery link lands on /auth/confirm (type=recovery), which verifies
    // the token and establishes a session — a real way back in even if the old
    // password is lost.
    const { error } = await supabase.auth.resetPasswordForEmail(trimmed, {
      redirectTo: `${window.location.origin}/auth/confirm?next=/home`,
    });
    setPending(false);
    if (error) {
      setErrorMessage(error.message);
      return;
    }
    setNotice("If that email is registered, a sign-in link is on its way. Check your inbox.");
  }

  async function signInWithGoogle() {
    if (!configured || pending) return;
    setPending(true);
    setErrorMessage("");
    setNotice("");
    const supabase = createClient();
    const { error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: `${window.location.origin}/auth/callback` },
    });
    if (error) {
      setPending(false);
      setErrorMessage(error.message);
    }
  }

  const isRegister = mode === "register";

  function switchMode(next: string) {
    if (pending) return;
    setMode(next === "register" ? "register" : "signin");
    setErrorMessage("");
    setNotice("");
  }

  return (
    <div className="login-form">
      <button className="soft-button full" onClick={signInWithGoogle} disabled={!configured || pending}>
        <Building2 size={16} /> {pending ? "Opening Google Workspace…" : "Continue with Stack Google Workspace"}
      </button>

      {/* Whitespace and a quiet label separate the two doors — no rule. */}
      <div className="login-divider" aria-hidden="true">
        <span>or</span>
      </div>

      <SegmentedTabs
        className="login-mode-toggle"
        label="Sign in or create account"
        stretch
        value={mode}
        onChange={switchMode}
        items={[
          { id: "signin", label: "Sign in", disabled: pending },
          { id: "register", label: "Create account", disabled: pending },
        ]}
      />

      <div className="login-allowlist">
        <p className="small muted">
          {isRegister
            ? "Stack allowlist email — register directly, no email confirmation."
            : "Welcome back. Sign in with your Stack email and password."}
        </p>
        <TextField
          aria-label="Work email"
          autoComplete="email"
          disabled={!configured || pending}
          onChange={(event) => setEmail(event.target.value)}
          placeholder="teammate@example.com"
          type="email"
          value={email}
        />
        <TextField
          aria-label="Password"
          autoComplete={isRegister ? "new-password" : "current-password"}
          disabled={!configured || pending}
          minLength={isRegister ? 8 : undefined}
          onChange={(event) => setPassword(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && !isRegister) signIn(); }}
          placeholder={isRegister ? "Password (8+ characters)" : "Password"}
          type="password"
          value={password}
        />
        {isRegister ? (
          <TextField
            aria-label="Confirm password"
            autoComplete="new-password"
            disabled={!configured || pending}
            minLength={8}
            onChange={(event) => setConfirm(event.target.value)}
            placeholder="Confirm password"
            type="password"
            value={confirm}
          />
        ) : null}

        {isRegister ? (
          <button className="primary-button full" disabled={!configured || pending} onClick={registerAllowlist} type="button">
            <KeyRound size={16} />
            {pending ? "Creating account…" : "Create account"}
          </button>
        ) : (
          <button className="primary-button full" disabled={!configured || pending} onClick={signIn} type="button">
            <LogIn size={16} />
            {pending ? "Signing in…" : "Sign in"}
          </button>
        )}

        {!isRegister ? (
          <button className="login-link-button" disabled={!configured || pending} onClick={resetPassword} type="button">
            Forgot password?
          </button>
        ) : null}
      </div>

      {errorMessage ? <Note tone="attention" className="login-form-error" role="alert">{errorMessage}</Note> : null}
      {notice ? <Note tone="info" className="login-form-notice" role="status">{notice}</Note> : null}
      {!configured ? <Link className="ghost-button full" href="/home">Open UI preview</Link> : null}
    </div>
  );
}

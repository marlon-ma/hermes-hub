import { AmbientBackground } from "@/components/ambient-background";
import { LoginErrorNotice } from "@/components/login-error-notice";
import { LoginForm } from "@/components/login-form";
import { SaadMascot } from "@/components/saad-mascot";
import { Panel } from "@/components/ui";
import { hasSupabaseConfig } from "@/lib/supabase/config";

export default function LoginPage() {
  return (
    <>
      <AmbientBackground />
      <main className="login-shell">
        <Panel pad="none" className="login-card">
          <SaadMascot state="welcome" />
          <div className="ui-eyebrow">Stack private beta</div>
          <h1 className="login-title">Saad is waiting.</h1>
          <p className="login-description">Stack employees only. Allowlist access.</p>
          <LoginErrorNotice />
          <LoginForm configured={hasSupabaseConfig} />
        </Panel>
      </main>
    </>
  );
}

"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { Building2, AlertCircle, Shield, ArrowRight, ArrowLeft } from "lucide-react";

export default function EnterpriseLoginPage() {
  const router = useRouter();
  const [identifier, setIdentifier] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await api.get(`/auth/sso/login?identifier=${encodeURIComponent(identifier)}`);
      
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "SSO login unavailable for this email domain");
      }
      
      const data = await res.json();
      
      if (["OIDC", "SAML"].includes(data.protocol) && typeof data.loginUrl === "string" && new URL(data.loginUrl).protocol === "https:") {
        window.location.href = data.loginUrl;
      } else {
        throw new Error("Invalid SSO configuration returned from server");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "SSO Discovery failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-dvh flex-col bg-canvas p-4 sm:p-8">
      <Link href="/" className="auth-brand text-fg">
        <img src="/brand/sentinel-mark.svg" width={36} height={36} alt="" />
        Sentinel Vault
      </Link>
      <div className="auth-main grow py-8">
        <form onSubmit={onSubmit} className="auth-card space-y-5">
          <div>
            <h1>Enterprise sign-in.</h1>
            <p>Use your organization email to continue.</p>
          </div>
          <div>
            <label className="label" htmlFor="sso-email">Work email</label>
            <input id="sso-email" required type="email" autoComplete="email"
              value={identifier} onChange={(e) => setIdentifier(e.target.value)}
              placeholder="employee@company.com" className="field min-h-12" disabled={busy} />
          </div>

          {error && (
            <div className="rounded-xl bg-danger/10 border border-danger/30 p-3 text-xs text-danger flex items-start gap-2">
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <Button type="submit" variant="primary" className="w-full h-11" isLoading={busy}>
            <span>Continue with SSO</span>
            {!busy && <ArrowRight size={16} className="ml-1.5" />}
          </Button>

          <Link href="/login" className="flex min-h-11 items-center justify-center rounded-btn border border-line px-3 text-sm font-semibold hover:bg-surface-2">
            Back to personal sign-in
          </Link>
        </form>
      </div>
    </main>
  );
}

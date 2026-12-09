"use client";

import { useEffect, useRef, useState } from "react";
import { startAuthentication } from "@simplewebauthn/browser";
import { usePathname, useRouter } from "next/navigation";
import Link from "next/link";
import { deriveMasterKey, deriveAuthHash, decryptVaultKey } from "@/lib/crypto";
import { api, setTokens, clearTokens } from "@/lib/api";
import { useVault } from "@/context/VaultContext";
import { Mail, Lock, Eye, EyeOff, ArrowRight, Building, AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000/api";

type Challenge = { mfaRequired: true; mfaToken: string; methods?: string[] };
type Completed = { accessToken: string; encryptedVaultKey: { iv: string; ciphertext: string } };

// Explicit runtime validation: neither a partial nor an ambiguous response can unlock.
function loginResponse(data: unknown): Challenge | Completed {
  if (!data || typeof data !== "object") throw new Error("Invalid authentication response.");
  const value = data as Record<string, any>;
  if (value.mfaRequired === true && typeof value.mfaToken === "string" && value.mfaToken && !value.accessToken) {
    return { mfaRequired: true, mfaToken: value.mfaToken,
      methods: Array.isArray(value.methods) ? value.methods.filter((m: unknown) => typeof m === "string") : undefined };
  }
  if (!value.mfaRequired && typeof value.accessToken === "string" && value.accessToken &&
      typeof value.encryptedVaultKey?.iv === "string" && value.encryptedVaultKey.iv &&
      typeof value.encryptedVaultKey?.ciphertext === "string" && value.encryptedVaultKey.ciphertext) {
    return value as Completed;
  }
  throw new Error("Invalid authentication response.");
}

export default function LoginPage() {
  const router = useRouter();
  const ssoCallback = usePathname()?.replace(/\/$/, "") === "/sso-callback";
  const { setSession, clearSession } = useVault();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);

  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [factor, setFactor] = useState("totp");
  const [code, setCode] = useState("");
  const pending = useRef<{ key: Uint8Array; email: string; token: string } | null>(null);
  const generation = useRef(0);
  const submitting = useRef(false);

  function erasePending() {
    pending.current?.key.fill(0);
    pending.current = null;
  }
  function reset() {
    generation.current++;
    erasePending();
    setChallenge(null);
    setCode("");
    setPassword("");
    clearTokens();
    clearSession();
  }
  useEffect(() => () => { generation.current++; erasePending(); }, []);

  async function authenticate(path: string, body: unknown) {
    const response = await api.post(path, body);
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || "Authentication failed. Sign in again.");
    }
    return response.json();
  }

  async function complete(data: Completed, key: Uint8Array, accountEmail: string, attempt: number) {
    const vaultKey = await decryptVaultKey(data.encryptedVaultKey, key);
    if (generation.current !== attempt) { vaultKey.fill(0); return false; }
    // Install authorization only after local cryptographic unlocking succeeds.
    setTokens(data.accessToken);
    setSession(vaultKey, accountEmail);
    router.push("/vault");
    return true;
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    reset();
    const attempt = generation.current;
    setError(null); setBusy(true); setStatusMessage("Deriving keys locally (Argon2id)...");
    let key: Uint8Array | undefined;
    let issued = false;
    let completed = false;
    try {
      let accountEmail = email;
      let kdf;
      let raw;
      if (ssoCallback) {
        raw = await authenticate("/auth/sso/complete", {});
        issued = typeof raw?.accessToken === "string";
        accountEmail = raw.email;
        kdf = raw.kdf;
      } else {
        const kdfRes = await fetch(`${API_BASE}/auth/kdf?email=${encodeURIComponent(email)}`);
        if (!kdfRes.ok) throw new Error("Invalid account email or master password.");
        kdf = await kdfRes.json();
      }
      key = await deriveMasterKey(password, { saltHex: kdf.salt, memoryKb: kdf.memoryKb, iterations: kdf.iterations, parallelism: kdf.parallelism });
      if (generation.current !== attempt) return;
      if (!ssoCallback) {
        const authHash = await deriveAuthHash(key);
        if (generation.current !== attempt) return;
        raw = await authenticate("/auth/login", { email, authHash });
      }
      issued = typeof raw?.accessToken === "string";
      const data = loginResponse(raw);
      issued = !("mfaRequired" in data);
      if (generation.current !== attempt) return;
      if ("mfaRequired" in data) {
        pending.current = { key, email: accountEmail, token: data.mfaToken };
        key = undefined; // ownership transferred to component memory until completion/reset
        setChallenge(data);
        setFactor(data.methods?.includes("totp") !== false ? "totp" : data.methods?.includes("passkey") ? "passkey" : "recovery");
      } else {
        completed = await complete(data, key, accountEmail, attempt);
      }
    } catch (err) {
      if (generation.current === attempt) { reset(); setError(err instanceof Error ? err.message : "Authentication failed."); }
    } finally {
      key?.fill(0);
      if (issued && !completed) await api.post("/auth/logout").catch(() => {});
      submitting.current = false;
      setBusy(false); setStatusMessage(null);
    }
  }

  async function onMfaSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting.current || !pending.current) return;
    submitting.current = true;
    const attempt = generation.current;
    const local = pending.current;
    setBusy(true); setError(null); setStatusMessage("Verifying authentication...");
    let issued = false;
    let completed = false;
    try {
      let raw: unknown;
      if (factor === "passkey") {
        const begin = await authenticate("/auth/passkeys/authenticate/begin", { email: local.email });
        const response = await startAuthentication({ optionsJSON: begin.options });
        if (generation.current !== attempt) return;
        raw = await authenticate("/auth/passkeys/authenticate/complete", { challengeId: begin.challengeId, response, mfaToken: local.token });
      } else {
        raw = await authenticate(factor === "recovery" ? "/auth/recovery/verify" : "/auth/mfa/totp/authenticate",
          factor === "recovery" ? { mfaToken: local.token, recoveryCode: code } : { mfaToken: local.token, code });
      }
      issued = !!raw && typeof raw === "object" && "accessToken" in raw;
      const data = loginResponse(raw);
      if ("mfaRequired" in data) throw new Error("MFA completion did not establish a session.");
      issued = true;
      if (generation.current !== attempt) return;
      completed = await complete(data, local.key, local.email, attempt);
      if (completed) { erasePending(); setChallenge(null); setCode(""); }
    } catch (err) {
      if (generation.current === attempt) { reset(); setError((err instanceof Error ? err.message : "Authentication failed.") + " Sign in again to retry."); }
    } finally {
      if (issued && !completed) await api.post("/auth/logout").catch(() => {});
      submitting.current = false;
      setBusy(false); setStatusMessage(null);
    }
  }

  return (
    <div className="min-h-screen bg-canvas text-fg lg:grid lg:grid-cols-[46%_minmax(0,1fr)]">
      <aside className="flex flex-col gap-7 bg-navigation p-6 text-white sm:p-8 lg:min-h-screen lg:gap-12 lg:px-[8%]">
        <Link href="/" className="flex w-fit items-center gap-2.5 font-display text-lg font-bold">
          <img src="/brand/sentinel-mark.svg" width={36} height={36} alt="" />
          Sentinel Vault
        </Link>
        <p className="font-display text-2xl font-bold lg:hidden">Privacy by design.</p>
        <div className="hidden lg:block">
          <h2 className="font-display text-[clamp(3.5rem,5.4vw,5rem)] font-bold leading-[.98]">Privacy.<br />By design.</h2>
          <div className="my-5 h-[7px] w-28 rounded-sm bg-brand" aria-hidden="true" />
          <p className="text-lg text-white/75">Your master password unlocks your vault locally.</p>
          <div className="vault-motif mt-6" aria-hidden="true">
            <div className="vault-motif-frame">
              <div className="vault-motif-frame vault-motif-accent">
                <div className="vault-motif-frame">
                  <img src="/brand/sentinel-mark.svg" width={36} height={36} alt="" />
                </div>
              </div>
            </div>
          </div>
        </div>
      </aside>
      <main className="flex min-w-0 flex-col items-center gap-6 px-4 py-6 sm:px-8 lg:justify-center">
        <div className="flex w-full max-w-[568px] justify-end gap-3 text-sm text-fg-muted">
          <span>New to Sentinel Vault?</span>
          <Link href="/register" className="font-semibold text-accent hover:underline">Create an account</Link>
        </div>
        <div className="w-full max-w-[568px] rounded-[14px] border border-line bg-surface p-6 sm:p-10">
          <div className="mb-6">
            <h1 className="font-display text-4xl font-bold">{challenge ? "Verify your identity." : "Unlock your vault."}</h1>
            <p className="mt-2 text-base text-fg-muted">{ssoCallback ? "Use your master password to decrypt your vault locally." : "Sign in to access your encrypted credentials."}</p>
          </div>

          {/* Error Banner */}
          {error && (
            <div className="mb-4 p-3 bg-danger/10 border border-danger/30 rounded-lg flex items-start gap-2.5 text-xs text-danger">
              <AlertCircle size={15} className="shrink-0 mt-0.5" />
              <div className="leading-relaxed">{error}</div>
            </div>
          )}

          {/* Form */}
          {challenge ? (
            <form className="space-y-4" onSubmit={onMfaSubmit}>
              <p className="text-xs text-fg-muted">Complete verification to unlock your vault.</p>
              <label className="text-xs block" htmlFor="factor">Verification method</label>
              <select id="factor" value={factor} disabled={busy} onChange={(e) => { setFactor(e.target.value); setCode(""); }} className="w-full bg-surface-2 border border-line rounded-lg p-2 text-xs">
                {(!challenge.methods || challenge.methods.includes("totp")) && <option value="totp">Authenticator code</option>}
                {challenge.methods?.includes("passkey") && <option value="passkey">Passkey</option>}
                <option value="recovery">Recovery code</option>
              </select>
              {factor !== "passkey" && <Input id="mfa-code" label={factor === "recovery" ? "Recovery code" : "Authentication code"} value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" required disabled={busy} />}
              <Button type="submit" variant="primary" className="w-full" isLoading={busy}>Verify and unlock</Button>
              <Button type="button" variant="secondary" className="w-full" onClick={() => { reset(); setError(null); }}>Cancel and return to sign in</Button>
            </form>
          ) : <form className="space-y-4" onSubmit={onSubmit}>
            {!ssoCallback && <div>
              <Input
                label="Account Email"
                id="email"
                name="email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@company.com"
                icon={<Mail size={16} />}
                disabled={busy}
              />
            </div>}

            <div>
              <div className="relative">
                <Input
                  label="Master Password"
                  id="password"
                  name="password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••••••••••"
                  icon={<Lock size={16} />}
                  className="pr-10 font-mono text-xs"
                  disabled={busy}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-2.5 top-[28px] text-fg-subtle hover:text-fg transition-colors focus:outline-none"
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  disabled={busy}
                >
                  {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </div>

            <div className="pt-2 space-y-3">
              <Button
                type="submit"
                variant="primary"
                className="w-full min-h-12 text-sm font-semibold"
                isLoading={busy}
              >
                {!busy && (
                  <>
                    <span>Unlock Vault</span>
                    <ArrowRight size={14} className="ml-1.5" />
                  </>
                )}
              </Button>

              {statusMessage && (
                <p className="text-center text-2xs font-mono text-accent animate-pulse">
                  {statusMessage}
                </p>
              )}

              <div className="relative flex items-center py-1.5">
                <div className="flex-grow border-t border-line" />
                <span className="flex-shrink-0 mx-3 text-[10px] font-mono uppercase tracking-wider text-fg-subtle">
                  Enterprise
                </span>
                <div className="flex-grow border-t border-line" />
              </div>

              <Link href="/enterprise/login" className="block w-full">
                <Button variant="secondary" size="sm" className="w-full h-8 text-2xs gap-1.5">
                  <Building size={14} className="text-uv" />
                  <span>Enterprise SSO Login (SAML 2.0 / OIDC)</span>
                </Button>
              </Link>
            </div>
          </form>}

          {/* Cryptographic Privacy Notice */}
          <div className="mt-5 pt-3.5 border-t border-line flex items-start gap-2 text-[10px] text-fg-subtle leading-relaxed font-mono">
            <Lock size={12} className="text-accent shrink-0 mt-0.5" />
            <p>
              <strong className="text-fg-muted">RAM Isolation:</strong> Keys are derived in your local browser session via Argon2id. The master password never traverses the network.
            </p>
          </div>
        </div>
      </main>
    </div>
  );
}

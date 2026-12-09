"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  generateSaltHex,
  defaultKdfParams,
  deriveMasterKey,
  deriveAuthHash,
  generateVaultKey,
  encryptVaultKey,
} from "@/lib/crypto";
import { api, setTokens } from "@/lib/api";
import { useVault } from "@/context/VaultContext";
import { Shield, Mail, KeyRound, Eye, EyeOff, Lock, ArrowRight, ShieldCheck, AlertCircle, CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";

export default function RegisterPage() {
  const router = useRouter();
  const { setSession } = useVault();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);

  const getPasswordStrength = (pass: string) => {
    let score = 0;
    if (pass.length === 0) return score;
    if (pass.length >= 8) score += 1;
    if (pass.length >= 14) score += 1;
    if (/[A-Z]/.test(pass) && /[a-z]/.test(pass) && /[0-9]/.test(pass)) score += 1;
    if (/[^a-zA-Z0-9]/.test(pass)) score += 1;
    return score; // 0 to 4
  };

  const strength = getPasswordStrength(password);
  
  const getStrengthMeta = (score: number) => {
    switch (score) {
      case 1:
        return { label: "Weak — min 8 chars", color: "bg-danger", text: "text-danger" };
      case 2:
        return { label: "Fair — add numbers & mixed case", color: "bg-warning", text: "text-warning" };
      case 3:
        return { label: "Good — add special symbols", color: "bg-accent", text: "text-accent" };
      case 4:
        return { label: "Strong — high entropy", color: "bg-emerald-500", text: "text-success" };
      default:
        return { label: "", color: "bg-surface-3", text: "text-fg-subtle" };
    }
  };

  const strengthMeta = getStrengthMeta(strength);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (password.length < 8) {
      setError("Master password must be at least 8 characters long.");
      return;
    }
    if (password !== confirm) {
      setError("Master passwords do not match. Please re-enter.");
      return;
    }

    setBusy(true);
    setStatusMessage("Generating cryptographic CSPRNG salt & KDF params...");

    try {
      const saltHex = generateSaltHex();
      const kdf = defaultKdfParams(saltHex);

      setStatusMessage("Deriving Master Encryption Key (Argon2id)...");
      const masterKey = await deriveMasterKey(password, kdf);
      const authHash = await deriveAuthHash(masterKey);

      setStatusMessage("Generating 256-bit Vault Encryption Key...");
      const vaultKey = generateVaultKey();
      const encryptedVaultKey = await encryptVaultKey(vaultKey, masterKey);

      setStatusMessage("Registering zero-knowledge account on server...");
      const res = await api.post("/auth/register", {
        email,
        authHash,
        kdfSalt: kdf.saltHex,
        kdfMemoryKb: kdf.memoryKb,
        kdfIterations: kdf.iterations,
        kdfParallelism: kdf.parallelism,
        encryptedVaultKeyCiphertext: encryptedVaultKey.ciphertext,
        encryptedVaultKeyIv: encryptedVaultKey.iv,
      });

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Account registration failed.");
      }

      const data = await res.json();
      setTokens(data.accessToken, data.refreshToken);
      setSession(vaultKey, email);

      router.push("/vault");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Registration failed.");
    } finally {
      setBusy(false);
      setStatusMessage(null);
    }
  }

  return (
    <div className="auth-layout">
      <aside className="auth-editorial">
        <Link href="/" className="auth-brand">
          <img src="/brand/sentinel-mark.svg" width={36} height={36} alt="" />
          Sentinel Vault
        </Link>
        <div className="hidden lg:block">
          <h2>Make privacy personal.</h2>
          <div className="my-6 h-1.5 w-28 bg-brand" aria-hidden="true" />
          <p>Your master password is yours.<br />Choose a strong password and keep it safe.</p>
        </div>
      </aside>
      <main className="auth-main">
        <div className="auth-card">
          <div className="mb-6">
            <h1>Create your vault.</h1>
            <p>Set up your private workspace.</p>
          </div>

          {/* Error Banner */}
          {error && (
            <div className="mb-4 p-3 bg-danger/10 border border-danger/30 rounded-lg flex items-start gap-2.5 text-xs text-danger">
              <AlertCircle size={15} className="shrink-0 mt-0.5" />
              <div className="leading-relaxed">{error}</div>
            </div>
          )}

          {/* Form */}
          <form className="space-y-4" onSubmit={onSubmit}>
            <div>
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
            </div>

            <div>
              <div className="relative">
                <Input
                  label="Master Password"
                  id="password"
                  name="password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="new-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Create a strong passphrase"
                  icon={<KeyRound size={16} />}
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

              {/* Password Strength Meter */}
              {password.length > 0 && (
                <div className="pt-2 space-y-1">
                  <div className="flex gap-1.5 h-1">
                    {[1, 2, 3, 4].map((level) => (
                      <div
                        key={level}
                        className={`flex-1 rounded-full transition-all duration-300 ${
                          level <= strength ? strengthMeta.color : "bg-surface-3"
                        }`}
                      />
                    ))}
                  </div>
                  <div className="flex justify-between items-center text-[10px] font-mono">
                    <span className={strengthMeta.text}>{strengthMeta.label}</span>
                    <span className="text-fg-subtle">{password.length} chars</span>
                  </div>
                </div>
              )}
            </div>

            <div>
              <div className="relative">
                <Input
                  label="Confirm Master Password"
                  id="confirm_password"
                  name="confirm_password"
                  type={showConfirm ? "text" : "password"}
                  autoComplete="new-password"
                  required
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  placeholder="Repeat your passphrase"
                  icon={<Lock size={16} />}
                  className="pr-10 font-mono text-xs"
                  disabled={busy}
                />
                <button
                  type="button"
                  onClick={() => setShowConfirm(!showConfirm)}
                  className="absolute right-2.5 top-[28px] text-fg-subtle hover:text-fg transition-colors focus:outline-none"
                  aria-label={showConfirm ? "Hide password" : "Show password"}
                  disabled={busy}
                >
                  {showConfirm ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
              {confirm.length > 0 && (
                <div className="text-[10px] font-mono flex items-center gap-1 mt-1.5">
                  {password === confirm ? (
                    <span className="text-success flex items-center gap-1">
                      <CheckCircle2 size={12} /> Passwords match
                    </span>
                  ) : (
                    <span className="text-danger">Passwords do not match</span>
                  )}
                </div>
              )}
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
                    <span>Create vault</span>
                    <ArrowRight size={14} className="ml-1.5" />
                  </>
                )}
              </Button>

              {statusMessage && (
                <p className="text-center text-2xs font-mono text-accent animate-pulse">
                  {statusMessage}
                </p>
              )}
            </div>
          </form>

          <p className="mt-5 rounded-md bg-selected p-3 text-sm text-fg">
            Keep your master password safe. The server cannot retrieve or reset it.
          </p>
          <p className="mt-4 text-sm text-fg-muted">
            Already registered? <Link href="/login" className="font-semibold text-accent underline">Sign in</Link>
          </p>
        </div>
      </main>
    </div>
  );
}

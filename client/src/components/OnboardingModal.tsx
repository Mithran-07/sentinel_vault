"use client";

import { useState } from "react";
import { Shield, KeyRound, Activity, ChevronRight, Check } from "lucide-react";
import { Button } from "@/components/ui/Button";

export function OnboardingModal({ onComplete }: { onComplete: () => void }) {
  const [step, setStep] = useState(0);

  const steps = [
    {
      title: "Welcome to Sentinel Vault",
      eyebrow: "ARCHITECTURE BRIEFING",
      description: "An enterprise-grade credential security platform engineered with zero-knowledge cryptographic guarantees. Your plaintext secrets are never seen by any server.",
      icon: Shield,
      accent: "text-accent",
    },
    {
      title: "Encrypted at source. Private by design.",
      eyebrow: "CRYPTOGRAPHIC DESIGN",
      description: "Your Master Key is derived locally in browser memory via Argon2id. Every credential item is encrypted with AES-256-GCM before transport. The database only ever receives opaque ciphertext.",
      icon: KeyRound,
      accent: "text-uv",
    },
    {
      title: "Security & threat posture.",
      eyebrow: "CONTINUOUS COMPLIANCE",
      description: "Review audit events, configure passkeys and TOTP, and monitor password health in your vault.",
      icon: Activity,
      accent: "text-lime",
    },
  ];

  const handleNext = () => {
    if (step < steps.length - 1) {
      setStep(step + 1);
    } else {
      onComplete();
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-[100] flex items-center justify-center bg-canvas/85 backdrop-blur-md px-4 animate-fade-in"
    >
      <div className="interaction-sheet max-w-lg animate-pop-in">
        <div className="flex min-h-[min(31rem,80dvh)] flex-col items-start p-6 text-left">
          {/* Icon Badge */}
          <div className="mb-5">
            <img src="/brand/sentinel-mark.svg" alt="" width={36} height={36} />
          </div>

          <div className="eyebrow mb-1.5">{steps[step].eyebrow}</div>
          <h2 className="font-display text-3xl font-bold text-fg mb-4">
            {steps[step].title}
          </h2>
          <p className="text-xs text-fg-muted leading-relaxed min-h-[64px] max-w-sm">
            {steps[step].description}
          </p>

          {/* Stepper Dots */}
          <div className="flex items-center gap-1.5 my-6">
            {steps.map((_, i) => (
              <div
                key={i}
                className={`h-1.5 rounded-full transition-all duration-300 ${
                  i === step ? "w-6 bg-accent" : "w-1.5 bg-surface-3"
                }`}
              />
            ))}
          </div>

          {/* Actions */}
          <div className="mt-auto flex w-full items-center justify-between gap-2 border-t border-line pt-4">
            <button
              onClick={onComplete}
              className="min-h-11 rounded-btn border border-line px-3 text-sm text-fg hover:bg-surface-2"
            >
              Skip Introduction
            </button>
            <Button onClick={handleNext} variant="primary" size="sm">
              {step === steps.length - 1 ? (
                <>
                  <span>Enter Vault</span>
                  <Check size={14} className="ml-1" />
                </>
              ) : (
                <>
                  <span>Continue</span>
                  <ChevronRight size={14} className="ml-1" />
                </>
              )}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

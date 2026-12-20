"use client";

import { useEffect, useState } from "react";
import { ArrowRight, Loader2, MailCheck } from "lucide-react";
import { Button } from "@/components/ui/button";

const RESEND_SECONDS = 60;

/**
 * The step between creating an account and using it on the hosted service:
 * the 6 digit code mailed to the address. Shown after sign up, and on sign in
 * for an account that never typed its code.
 */
export function EmailCodeStep({
  email,
  onVerified,
  onBack,
  extraFields,
}: {
  email: string;
  onVerified: () => Promise<void>;
  onBack: () => void;
  /** Choices made at sign up that only matter once the address is confirmed, such as a newsletter opt in. */
  extraFields?: Record<string, boolean>;
}) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [cooldown, setCooldown] = useState(RESEND_SECONDS);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/auth/verify-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...extraFields, email, code }),
      });
      const data = (await response.json()) as { error?: string };
      if (!response.ok) {
        setError(data.error || "That code did not work. Please try again.");
        setCode("");
        return;
      }
      await onVerified();
    } catch {
      setError("An error occurred. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  const resend = async () => {
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/auth/verify-email/resend", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      if (!response.ok) {
        const data = (await response.json()) as { error?: string };
        setError(data.error || "Could not send a new code. Please try again.");
        return;
      }
      setNotice("A new code is on its way, it can take a minute to arrive.");
      setCooldown(RESEND_SECONDS);
    } catch {
      setError("An error occurred. Please try again.");
    }
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="text-center mb-4">
        <div className="w-16 h-16 mx-auto rounded-full bg-linear-to-r from-cyan-500/20 to-blue-600/20 flex items-center justify-center mb-3">
          <MailCheck className="w-8 h-8 text-cyan-600 dark:text-cyan-400" />
        </div>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          We sent a 6 digit code to <span className="font-semibold text-slate-900 dark:text-white break-all">{email}</span>.
          Enter it below to confirm your email address.
        </p>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 text-sm text-red-600 dark:text-red-400">
          {error}
        </div>
      )}
      {notice && (
        <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-900/30 border border-emerald-200 dark:border-emerald-800 text-sm text-emerald-700 dark:text-emerald-400">
          {notice}
        </div>
      )}

      <input
        type="text"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]*"
        maxLength={6}
        placeholder="000000"
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
        className="w-full h-16 text-center text-2xl tracking-widest font-mono rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-cyan-500 focus:border-transparent transition-all"
        autoFocus
        required
      />

      <Button
        type="submit"
        disabled={busy || code.length !== 6}
        className="w-full h-14 rounded-xl bg-linear-to-r from-cyan-500 to-blue-600 hover:from-cyan-600 hover:to-blue-700 text-white font-bold text-base shadow-lg shadow-cyan-500/30 transition-all hover:scale-[1.02] hover:shadow-xl hover:shadow-cyan-500/40"
      >
        {busy ? (
          <Loader2 className="w-5 h-5 animate-spin" />
        ) : (
          <>
            Confirm email
            <ArrowRight className="w-5 h-5 ml-2" />
          </>
        )}
      </Button>

      <p className="text-xs text-center text-slate-500 dark:text-slate-400">
        No email after a few minutes? Check your spam folder, then ask for a new code.
      </p>

      <div className="flex items-center justify-between text-sm">
        <button
          type="button"
          onClick={onBack}
          className="text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200"
        >
          Use a different email
        </button>
        <button
          type="button"
          onClick={resend}
          disabled={cooldown > 0}
          className="font-medium text-cyan-600 hover:text-cyan-700 dark:text-cyan-400 dark:hover:text-cyan-300 disabled:text-slate-400 dark:disabled:text-slate-500 disabled:cursor-not-allowed"
        >
          {cooldown > 0 ? `Send a new code in ${cooldown}s` : "Send a new code"}
        </button>
      </div>
    </form>
  );
}

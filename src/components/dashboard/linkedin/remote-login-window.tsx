"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Lock, RotateCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

import { PROXY_COUNTRIES } from "@/lib/proxy-countries";
import { WINDOW_KEYS, framePoint } from "@/lib/remote-login";
import { cn } from "@/lib/utils";

/**
 * The remote login window, the dashboard's half.
 *
 * LinkedIn's own sign in page runs in a Chrome on the account's dedicated
 * address (worker/src/linkedin/window-pass.ts). This shows the newest picture
 * of it and sends back what the person does on it: a click where they clicked,
 * the characters they type, the few keys a login form needs. They sign in to
 * LinkedIn themselves, and LinkedGrow never asks for the password or keeps it.
 *
 * Typing goes through a real input that sits out of sight and takes the focus
 * whenever the picture is clicked, so a phone opens its keyboard and a desktop
 * types straight away, the same element serving both.
 */

type WindowStatus = "none" | "waiting" | "live" | "done" | "failed" | "expired";

interface WindowState {
  status: WindowStatus;
  message: string | null;
  seq: number;
  width: number | null;
  height: number | null;
  frame: string | null;
}

type Input =
  | { kind: "click"; x: number; y: number }
  | { kind: "text"; text: string }
  | { kind: "key"; key: string }
  | { kind: "scroll"; dy: number };

const POLL_MS = 350;
const FLUSH_MS = 120;
const MAX_TEXT = 200;

function isWindowKey(key: string): boolean {
  return (WINDOW_KEYS as readonly string[]).includes(key);
}

/**
 * One window, from its first poll to its end. The dialog mounts a new one,
 * keyed on the window's id, each time a window is opened, so a reopened
 * window starts polling from scratch.
 */
export function RemoteLoginWindow({
  accountId,
  onDone,
  onReopen,
  reopening = false,
}: {
  accountId: string;
  onDone?: () => void;
  onReopen?: () => void;
  reopening?: boolean;
}) {
  const [state, setState] = useState<WindowState | null>(null);
  const [picture, setPicture] = useState<string | null>(null);
  const seq = useRef(-1);
  const finished = useRef(false);
  const typed = useRef("");
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Inputs go out one after another, never in parallel: a password typed in
  // two requests that overtake each other arrives scrambled.
  const queue = useRef<Promise<void>>(Promise.resolve());
  const keyboard = useRef<HTMLInputElement | null>(null);
  const scrollBy = useRef(0);
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Read through a ref so a parent that passes a new function on every render
  // does not restart the poll each time.
  const doneHandler = useRef(onDone);
  useEffect(() => {
    doneHandler.current = onDone;
  }, [onDone]);

  const send = useCallback(
    (input: Input) => {
      queue.current = queue.current
        .then(async () => {
          await fetch(`/api/linkedin/accounts/${accountId}/window/input`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(input),
          });
        })
        .catch(() => {});
    },
    [accountId]
  );

  const flush = useCallback(() => {
    if (flushTimer.current) {
      clearTimeout(flushTimer.current);
      flushTimer.current = null;
    }
    const text = typed.current;
    typed.current = "";
    for (let i = 0; i < text.length; i += MAX_TEXT) {
      send({ kind: "text", text: text.slice(i, i + MAX_TEXT) });
    }
  }, [send]);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      try {
        const res = await fetch(
          `/api/linkedin/accounts/${accountId}/window?after=${seq.current}`,
          { cache: "no-store" }
        );
        if (res.ok) {
          const data = (await res.json()) as WindowState;
          if (data.frame) {
            seq.current = data.seq;
            setPicture(`data:image/jpeg;base64,${data.frame}`);
          }
          setState(data);
          if (data.status === "done" && !finished.current) {
            finished.current = true;
            doneHandler.current?.();
          }
          if (data.status !== "waiting" && data.status !== "live") return;
        }
      } catch {
        // One missed poll is invisible. The next is a third of a second away.
      }
      if (!stopped) timer = setTimeout(poll, POLL_MS);
    };
    poll();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [accountId]);

  const click = (event: React.MouseEvent<HTMLImageElement>) => {
    if (!state?.width || !state?.height) return;
    const point = framePoint(
      { x: event.clientX, y: event.clientY },
      event.currentTarget.getBoundingClientRect(),
      { width: state.width, height: state.height }
    );
    if (!point) return;
    flush();
    send({ kind: "click", x: point.x, y: point.y });
    keyboard.current?.focus({ preventScroll: true });
  };

  const keyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (isWindowKey(event.key)) {
      event.preventDefault();
      flush();
      send({ kind: "key", key: event.key });
    }
  };

  const typedChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const text = event.target.value.replace(/[\u0000-\u001f\u007f]/g, "");
    event.target.value = "";
    if (!text) return;
    typed.current += text;
    if (flushTimer.current) clearTimeout(flushTimer.current);
    flushTimer.current = setTimeout(flush, FLUSH_MS);
  };

  const wheel = (event: React.WheelEvent<HTMLDivElement>) => {
    scrollBy.current += event.deltaY;
    if (scrollTimer.current) return;
    scrollTimer.current = setTimeout(() => {
      const dy = Math.max(-2000, Math.min(2000, Math.round(scrollBy.current)));
      scrollBy.current = 0;
      scrollTimer.current = null;
      if (dy !== 0) send({ kind: "scroll", dy });
    }, 150);
  };

  const status = state?.status ?? "waiting";

  // Escape belongs to LinkedIn while the window is live: its own dialogs close
  // with it. The dialog around this one ignores it then (WindowLoginDialog),
  // and it is sent here whatever has the focus, unless the hidden input has
  // it, whose own handler already sent it.
  useEffect(() => {
    if (status !== "live") return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.target === keyboard.current) return;
      flush();
      send({ kind: "key", key: "Escape" });
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [status, flush, send]);

  if (status === "done") {
    return (
      <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-[13px] leading-relaxed text-emerald-800 dark:border-emerald-500/25 dark:bg-emerald-500/10 dark:text-emerald-200">
        {state?.message ?? "Signed in. Your LinkedIn account is connected."}
      </div>
    );
  }

  if (status === "failed" || status === "expired" || status === "none") {
    return (
      <div className="flex flex-col gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 dark:border-amber-500/25 dark:bg-amber-500/10 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-[13px] leading-relaxed text-amber-800 dark:text-amber-200">
          {state?.message ?? "This window is closed. Open it again to sign in."}
        </p>
        {onReopen && (
          <Button
            className="flex-none"
            disabled={reopening}
            onClick={onReopen}
            size="sm"
            type="button"
            variant="outline"
          >
            {reopening ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <RotateCw className="mr-2 h-4 w-4" />
            )}
            Open the window again
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <p className="flex items-start gap-2 text-[13px] leading-relaxed text-slate-600 dark:text-slate-300">
        <Lock className="mt-0.5 h-4 w-4 flex-none text-slate-400 dark:text-slate-500" />
        {status === "live"
          ? "This is LinkedIn's own sign in page, running on your account's dedicated address. Sign in below, and LinkedGrow never sees or stores your password."
          : state?.message ??
            "Preparing your account's own address. This takes about a minute."}
      </p>

      <div
        className="relative overflow-hidden rounded-xl border border-border bg-slate-50 dark:bg-white/[0.03]"
        onWheel={wheel}
      >
        {picture ? (
          // A data URL that changes three times a second. next/image would try
          // to optimise every frame, so the plain element is the right one.
          <img
            alt="LinkedIn sign in page"
            className="block h-auto w-full cursor-pointer select-none"
            draggable={false}
            onClick={click}
            src={picture}
          />
        ) : (
          <div className="flex h-64 items-center justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-slate-400 dark:text-slate-500" />
          </div>
        )}
        <input
          aria-label="Typing goes to the LinkedIn page"
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          className="absolute bottom-0 left-0 h-px w-px opacity-0"
          onChange={typedChange}
          onKeyDown={keyDown}
          ref={keyboard}
          spellCheck={false}
          type="text"
        />
      </div>

      {status === "live" && (
        <p className="text-[12px] leading-relaxed text-slate-500 dark:text-slate-400">
          Click a field on the page, then type. If LinkedIn asks for a code or an
          approval on your phone, do it here the way you would on LinkedIn.
        </p>
      )}
    </div>
  );
}

/**
 * Connecting an account, or signing one in again, through the window.
 *
 * A new account asks for one thing first, the country its dedicated address is
 * bought in. An account that already exists (`reconnectId`) goes straight to
 * the window.
 */
export function WindowLoginDialog({
  open,
  onOpenChange,
  onConnected,
  reconnectId = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConnected: (id: string) => void;
  reconnectId?: string | null;
}) {
  const [country, setCountry] = useState("");
  const [accountId, setAccountId] = useState<string | null>(null);
  const [loginId, setLoginId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  const openFor = useCallback(async (id: string) => {
    setSaving(true);
    setError("");
    try {
      const res = await fetch(`/api/linkedin/accounts/${id}/window`, { method: "POST" });
      const data = (await res.json().catch(() => ({}))) as { error?: string; loginId?: string };
      if (!res.ok || !data.loginId) {
        setError(data.error || "The sign in window could not be opened.");
        return;
      }
      setLoginId(data.loginId);
      setAccountId(id);
    } catch {
      setError("The sign in window could not be opened. Try again in a moment.");
    } finally {
      setSaving(false);
    }
  }, []);

  useEffect(() => {
    if (open && reconnectId && !accountId) openFor(reconnectId);
  }, [open, reconnectId, accountId, openFor]);

  const reset = () => {
    setCountry("");
    setAccountId(null);
    setLoginId(null);
    setError("");
    setDone(false);
  };

  const close = (next: boolean) => {
    if (!next) {
      // Closing the dialog closes the window too, so no Chrome stays open on
      // a LinkedIn account nobody is looking at.
      if (accountId && !done) {
        fetch(`/api/linkedin/accounts/${accountId}/window`, { method: "DELETE" }).catch(() => {});
      }
      reset();
    }
    onOpenChange(next);
  };

  const connect = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/linkedin/accounts/window", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ country }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        id?: string;
        loginId?: string;
        error?: string;
      };
      if (!res.ok || !data.id) {
        setError(data.error || "The account could not be connected.");
        return;
      }
      setLoginId(data.loginId ?? null);
      setAccountId(data.id);
      onConnected(data.id);
    } catch {
      setError("The account could not be connected. Try again in a moment.");
    } finally {
      setSaving(false);
    }
  };

  const finished = useCallback(() => {
    setDone(true);
    if (accountId) onConnected(accountId);
  }, [accountId, onConnected]);

  return (
    <Dialog onOpenChange={close} open={open}>
      <DialogContent
        // Wide while a window is showing, so LinkedIn's 1280 pixel page is
        // shown about 1000 pixels wide or more on a desktop and stays
        // readable. The country step before it keeps the narrow dialog.
        className={cn(
          "max-h-[90vh] overflow-y-auto rounded-2xl sm:max-w-3xl",
          accountId && "lg:max-w-6xl"
        )}
        // Escape is LinkedIn's while a window is showing (RemoteLoginWindow
        // sends it there). Closing the dialog would cancel the sign in.
        onEscapeKeyDown={(event) => {
          if (accountId && !done) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {reconnectId ? "Sign in to LinkedIn again" : "Connect a LinkedIn account"}
          </DialogTitle>
          <DialogDescription>
            You sign in on LinkedIn&apos;s own page, from the fixed address that belongs to
            this account alone. LinkedGrow never asks for your password and never stores it.
          </DialogDescription>
        </DialogHeader>

        {accountId ? (
          <RemoteLoginWindow
            accountId={accountId}
            key={loginId ?? accountId}
            onDone={finished}
            onReopen={() => openFor(accountId)}
            reopening={saving}
          />
        ) : reconnectId ? (
          <div className="flex h-40 items-center justify-center">
            {saving ? (
              <Loader2 className="h-6 w-6 animate-spin text-slate-400 dark:text-slate-500" />
            ) : (
              <Button onClick={() => openFor(reconnectId)} type="button" variant="outline">
                <RotateCw className="mr-2 h-4 w-4" />
                Open the window again
              </Button>
            )}
          </div>
        ) : (
          <form className="space-y-4" id="window-connect" onSubmit={connect}>
            <div className="space-y-2">
              <label className="block text-[13px] font-medium text-slate-900 dark:text-white">
                Country
              </label>
              <Select onValueChange={setCountry} value={country}>
                <SelectTrigger>
                  <SelectValue placeholder="Choose a country" />
                </SelectTrigger>
                <SelectContent>
                  {PROXY_COUNTRIES.map((c) => (
                    <SelectItem key={c.code} value={c.code}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-[13px] leading-relaxed text-slate-500 dark:text-slate-400">
                Pick where you actually are. LinkedIn compares it against where this
                account has always signed in from, and it can only be changed once a month.
              </p>
            </div>
          </form>
        )}

        {error && (
          <p className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-900/20 dark:text-red-300">
            {error}
          </p>
        )}

        <DialogFooter className="gap-2 sm:justify-between">
          <Button onClick={() => close(false)} type="button" variant="ghost">
            {done ? "Close" : "Cancel"}
          </Button>
          {!accountId && !reconnectId && (
            <Button disabled={saving || !country} form="window-connect" type="submit">
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : "Open the sign in window"}
            </Button>
          )}
          {done && (
            <Button onClick={() => close(false)} type="button">
              Done
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

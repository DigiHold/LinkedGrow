import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages } from "next-intl/server";
import { SessionProvider } from "@/components/providers/session-provider";
import { ThemeProvider } from "@/components/providers/theme-provider";
import { ScrollLockFix } from "@/components/providers/scroll-lock-fix";
import { ScrollToTop } from "@/components/providers/scroll-to-top";
import {
  OrganizationJsonLd,
  WebsiteJsonLd,
  SoftwareApplicationJsonLd,
} from "@/components/seo/json-ld";
import { isCloud } from "@/lib/edition";
import { requestAppUrl } from "@/lib/app-url-server";
import "./globals.css";

// The five faces are served from src/fonts, each family's latin file exactly as
// Google Fonts serves it, with its OFL.txt beside it. next/font/google failed
// production builds whenever Google answered with a font address Turbopack
// cannot read. Every family is one variable file declared once per weight, the
// same faces next/font/google declared, so a weight in between still resolves
// to the face it did before.

// Sora - premium geometric sans-serif, bold and futuristic for headings
const sora = localFont({
  src: [
    { path: "../fonts/sora/sora-latin.woff2", weight: "400" },
    { path: "../fonts/sora/sora-latin.woff2", weight: "500" },
    { path: "../fonts/sora/sora-latin.woff2", weight: "600" },
    { path: "../fonts/sora/sora-latin.woff2", weight: "700" },
    { path: "../fonts/sora/sora-latin.woff2", weight: "800" },
  ],
  variable: "--font-display",
  display: "swap",
});

// DM Sans - clean, modern body font
const dmSans = localFont({
  src: [
    { path: "../fonts/dm-sans/dm-sans-latin.woff2", weight: "400" },
    { path: "../fonts/dm-sans/dm-sans-latin.woff2", weight: "500" },
    { path: "../fonts/dm-sans/dm-sans-latin.woff2", weight: "600" },
    { path: "../fonts/dm-sans/dm-sans-latin.woff2", weight: "700" },
  ],
  variable: "--font-body",
  display: "swap",
});

// Host Grotesk - v2 display face. Scoped to the v2 dashboard for now via
// font-grotesk; --font-display stays on Sora until the marketing rebuild.
const hostGrotesk = localFont({
  src: [
    { path: "../fonts/host-grotesk/host-grotesk-latin.woff2", weight: "400" },
    { path: "../fonts/host-grotesk/host-grotesk-latin.woff2", weight: "500" },
    { path: "../fonts/host-grotesk/host-grotesk-latin.woff2", weight: "600" },
    { path: "../fonts/host-grotesk/host-grotesk-latin.woff2", weight: "700" },
  ],
  variable: "--font-grotesk",
  display: "swap",
});

// Instrument Sans and Caveat belong to the v3 marketing design. Scoped to those
// components by their own variables, so nothing already shipped changes face.
const instrumentSans = localFont({
  src: [
    { path: "../fonts/instrument-sans/instrument-sans-latin.woff2", weight: "400" },
    { path: "../fonts/instrument-sans/instrument-sans-latin.woff2", weight: "500" },
    { path: "../fonts/instrument-sans/instrument-sans-latin.woff2", weight: "600" },
    { path: "../fonts/instrument-sans/instrument-sans-latin.woff2", weight: "700" },
  ],
  variable: "--font-instrument",
  display: "swap",
});

const caveat = localFont({
  src: [
    { path: "../fonts/caveat/caveat-latin.woff2", weight: "400" },
    { path: "../fonts/caveat/caveat-latin.woff2", weight: "600" },
  ],
  variable: "--font-hand",
  display: "swap",
});

const TITLE = "Lead Generation on LinkedIn, Run by an AI Agent | LinkedGrow";
const DESCRIPTION =
  "Lead generation on LinkedIn, run by an agent that finds your leads, sends the invitation and opens the conversation, inside limits that keep your account safe.";

// The default OG image lives on the cloud's R2 bucket. A self hosted instance
// has no public image to offer, so it advertises none.
const CLOUD_OG_IMAGE = "https://pub-86332bae77404495924b3ef7d4cbe7db.r2.dev/og/home.webp";

// The address is the one this request arrived on, so a self hosted instance
// answers with its own canonical whatever address somebody put in front of it.
// The cloud reads its pinned value and no header, so nothing it prerenders
// today starts rendering per request.
export async function generateMetadata(): Promise<Metadata> {
  const APP_URL = await requestAppUrl();
  return {
    metadataBase: new URL(APP_URL),
    title: TITLE,
    description: DESCRIPTION,
    authors: [{ name: "LinkedGrow" }],
    openGraph: {
      title: TITLE,
      description: DESCRIPTION,
      url: APP_URL,
      siteName: "LinkedGrow",
      type: "website",
      ...(isCloud()
        ? {
            images: [
              {
                url: CLOUD_OG_IMAGE,
                width: 1200,
                height: 630,
                alt: "LinkedGrow, the LinkedIn AI agent that finds leads and opens conversations",
              },
            ],
          }
        : {}),
    },
    twitter: {
      card: "summary_large_image",
      title: TITLE,
      description: DESCRIPTION,
      ...(isCloud() ? { images: [CLOUD_OG_IMAGE] } : {}),
    },
    alternates: {
      canonical: APP_URL,
    },
  };
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#0a0a0a" },
  ],
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const locale = await getLocale();
  const messages = await getMessages();

  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        {/* Prevent flash of wrong theme */}
        <script
          dangerouslySetInnerHTML={{
            __html: `
              (function() {
                try {
                  var theme = localStorage.getItem('theme');
                  if (theme === 'dark' || (theme === 'system' || !theme) && window.matchMedia('(prefers-color-scheme: dark)').matches) {
                    document.documentElement.classList.add('dark');
                  } else {
                    document.documentElement.classList.remove('dark');
                  }
                } catch (e) {}
              })();
            `,
          }}
        />
        {/* The marketing schema describes the cloud company and product, and
            the analytics script reports to the cloud's own instance. A self
            hosted instance sends nothing anywhere. */}
        {isCloud() && (
          <>
            <script defer data-site="linkedgrow" data-persist="true" src="https://insight.nicolaslecocq.com/t.js" />
            <OrganizationJsonLd />
            <WebsiteJsonLd />
            <SoftwareApplicationJsonLd />
          </>
        )}
      </head>
      <body className={`${sora.variable} ${dmSans.variable} ${hostGrotesk.variable} ${instrumentSans.variable} ${caveat.variable} font-sans antialiased`}>
        <NextIntlClientProvider messages={messages}>
          <ThemeProvider>
            <SessionProvider>
              <ScrollLockFix />
              <ScrollToTop />
              {children}
            </SessionProvider>
          </ThemeProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}

// The base-path shim installs from src/instrumentation-client.ts (browser),
// not here — layout.tsx is a server component and would keep the shim out of
// the client bundle entirely.
import type { Metadata } from "next";
import { IBM_Plex_Mono } from "next/font/google";
import localFont from "next/font/local";
import "./globals.css";
import "./office-tokens.css";

export const metadata: Metadata = {
  title: "Stack Office",
  description: "The 3D office for your Stack agents.",
};

// Nexa is the hub's brand face (same files as ../public/fonts). The office is
// embedded inside the hub, so it has to read as the same product rather than
// upstream's Bebas Neue / IBM Plex Sans pairing. Two declarations because
// display and body are separate CSS variables; Next serves one copy of each
// file. Mono deliberately stays IBM Plex Mono — the log, terminal and ledger
// panels are column-aligned and need a real monospace, which Nexa is not.
//
// The src arrays are written out twice on purpose: next/font resolves these
// options at build time and cannot follow a shared const, which fails the build
// with "module not found" pointing at the localFont call.
const display = localFont({
  src: [
    { path: "../../public/fonts/Nexa-Regular.ttf", weight: "400", style: "normal" },
    { path: "../../public/fonts/Nexa-Bold.ttf", weight: "700", style: "normal" },
    { path: "../../public/fonts/Nexa-ExtraBold.ttf", weight: "800", style: "normal" },
  ],
  variable: "--font-display",
  display: "swap",
});

const sans = localFont({
  src: [
    { path: "../../public/fonts/Nexa-Regular.ttf", weight: "400", style: "normal" },
    { path: "../../public/fonts/Nexa-Bold.ttf", weight: "700", style: "normal" },
    { path: "../../public/fonts/Nexa-ExtraBold.ttf", weight: "800", style: "normal" },
  ],
  variable: "--font-sans",
  display: "swap",
});

const mono = IBM_Plex_Mono({
  variable: "--font-mono",
  weight: ["400", "500", "600"],
  subsets: ["latin"],
});

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html:
              "(function(){try{var t=localStorage.getItem('theme');var m=window.matchMedia('(prefers-color-scheme: dark)').matches;var d=t?t==='dark':m;document.documentElement.classList.toggle('dark',d);}catch(e){}})();",
          }}
        />
      </head>
      <body className={`${display.variable} ${sans.variable} ${mono.variable} antialiased`}>
        <main className="h-screen w-screen overflow-hidden bg-background">{children}</main>
      </body>
    </html>
  );
}

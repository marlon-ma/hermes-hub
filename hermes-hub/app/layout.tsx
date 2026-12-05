import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { DIR, LOCALE } from "@/lib/i18n";
import "./globals.css";

// Nexa is the Stack brand face (same files as hawala-web/public/fonts). Only
// 400/700/800 exist, so the CSS weight scale is limited to those three — see
// styles/tokens.css. Body and display share the family; display is set apart by
// size and weight, not by a second typeface.
const nexa = localFont({
  src: [
    { path: "../public/fonts/Nexa-Regular.ttf", weight: "400", style: "normal" },
    { path: "../public/fonts/Nexa-Bold.ttf", weight: "700", style: "normal" },
    { path: "../public/fonts/Nexa-ExtraBold.ttf", weight: "800", style: "normal" },
  ],
  variable: "--font-nexa",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Saad",
  description: "A workspace for Stack and its agents.",
};

// viewportFit cover + the safe-area insets in styles/chat.css together keep
// the composer clear of the home indicator in standalone (installed) mode.
// themeColor matches --canvas in styles/tokens.css for both palettes.
export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#faf9f5" },
    { media: "(prefers-color-scheme: dark)", color: "#262624" },
  ],
  viewportFit: "cover",
};

// Applies the persisted (or system) theme before first paint so there is no
// flash of the wrong palette. Maps legacy "warm"/"sage" values to "light"/"dark".
const THEME_INIT_SCRIPT = `(function () {
  try {
    var stored = window.localStorage.getItem("hermes-theme");
    var theme;
    if (stored === "light" || stored === "dark") theme = stored;
    else if (stored === "warm") theme = "light";
    else if (stored === "sage") theme = "dark";
    else theme = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    document.documentElement.dataset.theme = theme;
  } catch (error) {
    document.documentElement.dataset.theme = "light";
  }
})();`;

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang={LOCALE}
      dir={DIR}
      data-theme="light"
      suppressHydrationWarning
      className={nexa.variable}
    >
      <body>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        {children}
      </body>
    </html>
  );
}

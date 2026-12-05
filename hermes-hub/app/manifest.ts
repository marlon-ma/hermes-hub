import type { MetadataRoute } from "next";

// Installable Hub. The responsive work already carries the phone experience;
// this converts it into a home-screen product. Deliberately NO service worker
// (the app is useless offline by design — every surface is a live view into a
// runtime) and NO web push (Slack is the push rail; do not build web-push
// redundantly). theme/background colors match --canvas in styles/tokens.css.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Saad",
    short_name: "Saad",
    description: "A workspace for Stack and its agents.",
    start_url: "/home",
    display: "standalone",
    background_color: "#faf9f5",
    theme_color: "#faf9f5",
    icons: [
      { src: "/images/saad/app-icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/images/saad/app-icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  };
}

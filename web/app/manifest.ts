import type { MetadataRoute } from "next";

// Colours are --background from globals.css; a manifest cannot read CSS variables.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Bridge",
    short_name: "Bridge",
    description: "Send files, text and links directly between your devices.",
    start_url: "/",
    display: "standalone",
    background_color: "#eaf1f3",
    theme_color: "#eaf1f3",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}

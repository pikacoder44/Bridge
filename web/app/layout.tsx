import type { Metadata, Viewport } from "next";
// Overpass descends from Highway Gothic, the lettering on road and bridge signs.
import { Overpass, Overpass_Mono } from "next/font/google";
import "./globals.css";

const overpass = Overpass({ variable: "--font-overpass", subsets: ["latin"] });
const overpassMono = Overpass_Mono({ variable: "--font-overpass-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "Bridge: your devices, finally connected",
  description: "Pair browsers with a code and send files, text and links directly between them.",
  applicationName: "Bridge",
  appleWebApp: { capable: true, title: "Bridge", statusBarStyle: "default" },
  formatDetection: { telephone: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  // Browser chrome cannot read CSS variables; these are --background from globals.css.
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#eaf1f3" },
    { media: "(prefers-color-scheme: dark)", color: "#11191f" },
  ],
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${overpass.variable} ${overpassMono.variable} antialiased`}>
      <body>{children}</body>
    </html>
  );
}

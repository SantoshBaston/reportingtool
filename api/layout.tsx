import type { Metadata } from "next";
import "./globals.css";
import "./brand.css";
import "./workspace-shell.css";
import "./role-dashboard.css";
import "./demo-preview.css";
import "./login-security.css";

export const metadata: Metadata = {
  title: "Insuserve1 Operations Hub",
  description: "Client operations, team productivity and accountable service delivery for Insuserve1.",
  icons: { icon: "/brand/favicon-32x32.png" },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="antialiased">{children}</body>
    </html>
  );
}

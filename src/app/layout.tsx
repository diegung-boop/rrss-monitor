import React from 'react';
import './globals.css';

export const metadata = {
  title: 'Sentinela — Social & Media Intelligence Platform',
  description: 'Source-agnostic digital media intelligence dashboard',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}

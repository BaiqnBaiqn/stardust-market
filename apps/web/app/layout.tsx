import type { Metadata, Viewport } from 'next';
import { Instrument_Sans } from 'next/font/google';
import type { ReactNode } from 'react';
import { Tune } from '@/components/Tune';
import { Providers } from './providers';
import './globals.css';

const text = Instrument_Sans({ subsets: ['latin'], variable: '--font-text', display: 'swap' });

export const metadata: Metadata = {
  title: 'Stardust Market',
  description: 'Buy and sell Stardust for USDC before the event closes. Independent, custodial, and unaudited.',
};

export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#17171a' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={text.variable}>
      <body>
        <Providers>{children}</Providers>
        <Tune />
      </body>
    </html>
  );
}

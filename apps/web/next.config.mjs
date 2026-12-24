/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ['@sm/core'],
  poweredByHeader: false,
  // The page moves money on a click, so it must never be shown inside another site's frame.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
        ],
      },
    ];
  },
  // The browser only ever talks to this origin; /api is proxied to the market server, so the
  // session cookie is first-party.
  async rewrites() {
    // The destination is fixed when the site is built. A production build with none would send
    // every request to this machine, so it stops instead.
    if (!process.env.API_URL && process.env.NODE_ENV === 'production') {
      throw new Error('API_URL is not set. Set it to the market server, for example http://server:8080, before building.');
    }
    const api = (process.env.API_URL || 'http://localhost:8080').replace(/\/+$/, '');
    return [{ source: '/api/:path*', destination: `${api}/api/:path*` }];
  },
};

export default nextConfig;

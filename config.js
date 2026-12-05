/* Deployment configuration. Automatically uses local API on localhost, and standalone cloud PWA mode on mobile/production. */
window.__BROKERAI_CONFIG__ = {
  apiBaseUrl: (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'))
    ? 'http://localhost:8081/api'
    : '',
  // Free Supabase Auth (Email OTP / Magic Link) + Whitelist Configuration (safe public publishable key; protected by Postgres RLS)
  supabaseUrl: 'https://rkbqhsdrukewjjitbtka.supabase.co',
  supabaseAnonKey: 'sb_publishable_S4QtqzceEEGXfeAvbbnfzQ_rY2gaKcI',
  // Clerk Email OTP Auth (when clerkPublishableKey is set, OTP & sessions run through Clerk; leave empty to use Supabase Auth)
  clerkPublishableKey: 'pk_test_c3RpbGwtbW9jY2FzaW4tNTA4MC5jbGVyay5hY2NvdW50cy5kZXYk',
  clerkFrontendApi: 'still-moccasin-5080.clerk.accounts.dev',
  clerkJwtTemplate: '',
  adminWhatsApp: '917506215806'
};

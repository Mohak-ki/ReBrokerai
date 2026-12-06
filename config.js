/* Deployment configuration. Automatically uses local API and Clerk dev instance on localhost, and standalone cloud PWA + Clerk production on rebrokerai.in. */
window.__BROKERAI_CONFIG__ = {
  apiBaseUrl: (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'))
    ? 'http://localhost:8081/api'
    : '',
  // Free Supabase Auth (Email OTP / Magic Link) + Whitelist Configuration (safe public publishable key; protected by Postgres RLS)
  supabaseUrl: 'https://rkbqhsdrukewjjitbtka.supabase.co',
  supabaseAnonKey: 'sb_publishable_S4QtqzceEEGXfeAvbbnfzQ_rY2gaKcI',
  // Clerk Email OTP Auth (uses pk_live_ on production domains and pk_test_ on localhost; leave empty to use Supabase Auth)
  clerkPublishableKey: (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'))
    ? 'pk_test_c3RpbGwtbW9jY2FzaW4tNTA4MC5jbGVyay5hY2NvdW50cy5kZXYk'
    : 'pk_live_Y2xlcmsucmVicm9rZXJhaS5pbiQ',
  clerkFrontendApi: (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'))
    ? 'still-moccasin-5080.clerk.accounts.dev'
    : 'clerk.rebrokerai.in',
  clerkJwtTemplate: '',
  adminWhatsApp: '917506215806'
};

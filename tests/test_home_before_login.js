const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const path = require('path');

const rootDir = 'C:/Users/mohak_ds7mule/Documents/Codex/2026-08-08/files-mentioned-by-the-user-you/outputs/brokerai-web';
const appCode = fs.readFileSync(path.join(rootDir, 'assets/app.js'), 'utf8');
const cssCode = fs.readFileSync(path.join(rootDir, 'assets/styles.css'), 'utf8');
const htmlCode = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
const robotsCode = fs.readFileSync(path.join(rootDir, 'robots.txt'), 'utf8');
const sitemapCode = fs.readFileSync(path.join(rootDir, 'sitemap.xml'), 'utf8');

// 1. Verify syntax compilation
new vm.Script(appCode);
console.log('✅ assets/app.js compiles cleanly');

// 2. Verify SEO & Search Indexing Assets
assert(htmlCode.includes('ReBrokerAI'), 'index.html must include ReBrokerAI title/brand');
assert(htmlCode.includes('rel="canonical" href="https://www.rebrokerai.in/"'), 'Canonical URL required');
assert(htmlCode.includes('application/ld+json'), 'JSON-LD schema required');
assert(htmlCode.includes('home-hero-title'), 'Pre-rendered static homepage shell required in index.html');
assert(robotsCode.includes('Sitemap: https://www.rebrokerai.in/sitemap.xml'), 'robots.txt sitemap required');
assert(sitemapCode.includes('https://www.rebrokerai.in/'), 'sitemap.xml root entry required');
console.log('✅ SEO meta tags, JSON-LD, pre-rendered shell, robots.txt & sitemap.xml verified');

// 3. Verify CSS classes exist
['.home-shell', '.home-hero', '.home-showcase', '.home-modules-grid', '.home-workflow-box', '.home-plans-grid'].forEach(cls => {
  assert(cssCode.includes(cls), `Missing CSS class ${cls}`);
});
console.log('✅ Minimalist Home CSS classes verified');

const elements = {};
function makeEl(id, cache = true) {
  if (cache && elements[id]) return elements[id];
  const el = {
    id,
    innerHTML: '',
    style: {},
    dataset: {},
    _children: [],
    classList: { add: () => {}, remove: () => {}, toggle: () => {} },
    attributes: {},
    getAttribute: function(k) { return this.attributes[k] || null; },
    appendChild: function(c) { this._children.push(c); return c; },
    append: function(...cs) { this._children.push(...cs); },
    querySelector: (sel) => elements[sel.replace(/^#/, '')] || null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    scrollIntoView: () => {}
  };
  if (cache) elements[id] = el;
  return el;
}

const appEl = makeEl('app');
['home-go-dashboard-btn', 'home-nav-otp-btn', 'home-hero-otp-btn', 'home-bottom-otp-btn', 'home-footer-login-btn', 'home-hero-dash-btn', 'auth-back-home-btn', 'logout-btn', 'signout'].forEach(id => makeEl(id));
const localStorageMock = (() => {
  let store = { 'brokerai.token': 'old-stale-token', 'brokerai.user': JSON.stringify({ fullName: 'Old User' }) };
  return {
    getItem: k => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: k => { delete store[k]; },
    clear: () => { store = {}; }
  };
})();

const ctx = {
  console,
  setTimeout,
  clearTimeout,
  Date,
  Math,
  JSON,
  Array,
  Object,
  String,
  Number,
  Boolean,
  Buffer,
  atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  URLSearchParams,
  localStorage: localStorageMock,
  sessionStorage: localStorageMock,
  navigator: { userAgent: 'NodeTest' },
  window: {
    location: { hash: '', search: '', origin: 'https://www.rebrokerai.in' },
    addEventListener: () => {},
    scrollTo: () => {},
    __BROKERAI_CONFIG__: {}
  },
  document: {
    _appended: [],
    addEventListener: () => {},
    removeEventListener: () => {},
    getElementById: (id) => (id === 'app' ? appEl : (elements[id] || null)),
    querySelector: (sel) => (sel === '#app' ? appEl : (elements[sel.replace(/^#/, '')] || null)),
    querySelectorAll: () => [],
    createElement: () => makeEl('dyn', false),
    body: { appendChild: (el) => { ctx.document._appended.push(el); }, append: (el) => { ctx.document._appended.push(el); } }
  }
};
vm.createContext(ctx);

(async () => {
  vm.runInContext(appCode, ctx);

  // Old stale token should be wiped on load, landing on Homepage with single Open Workspace -> Login button (zero OTP Login buttons)
  assert(appEl.innerHTML.includes('home-shell'), 'Fresh visit should render home-shell');
  const renderedButtons = appEl.innerHTML.match(/<button[\s\S]*?<\/button>/gi) || [];
  assert(!renderedButtons.some((b) => /OTP Login|Partner Sign In/i.test(b)), 'Homepage must not display any OTP Login or Partner Sign In button');
  assert(!appEl.innerHTML.includes('id="home-nav-otp-btn"'), 'Navbar must not display OTP Login button');
  assert(!appEl.innerHTML.includes('id="home-hero-otp-btn"'), 'Hero must not display duplicate login button');
  assert(appEl.innerHTML.includes('Open Workspace →'), 'Unauthenticated Homepage must show Open Workspace button');
  assert(!appEl.innerHTML.includes('otp-auth-card'), 'Should NOT show OTP card before clicking Open Workspace / Login');
  assert(!appEl.innerHTML.includes('href="#/admin"'), 'Homepage footer must NOT expose public Platform Owner Desk link');

  // Scenario A: Logged-out visitor clicks Open Workspace -> directed to existing Login page (#/login)
  assert(typeof elements['home-go-dashboard-btn'].onclick === 'function', 'Open Workspace button must bind click handler');
  elements['home-go-dashboard-btn'].onclick();
  assert.strictEqual(ctx.window.location.hash, '#/login', 'Scenario A: Clicking Open Workspace while logged out must route to #/login');
  assert(appEl.innerHTML.includes('otp-auth-card'), 'Scenario A: Clicking Open Workspace while logged out must render existing login page');
  assert(appEl.innerHTML.includes('id="auth-plans"') && appEl.innerHTML.includes('Starter Solo') && appEl.innerHTML.includes('Pro Closer') && appEl.innerHTML.includes('Up to 2 Staff') && appEl.innerHTML.includes('Agency Elite'), 'Login page must display the same monthly packages with Pro Closer up to 2 staff below the form');
  console.log('✅ Scenario A passed: Logged-out visitor clicking Open Workspace goes to #/login with monthly packages shown below form');

  // Verify expired JWT or demo token cannot bypass login
  const expiredPayload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 120 })).toString('base64');
  localStorageMock.setItem('brokerai.v186SupabaseAuth', 'true');
  localStorageMock.setItem('brokerai.token', `eyJhbGciOiJIUzI1NiJ9.${expiredPayload}.sig`);
  localStorageMock.setItem('brokerai.user', JSON.stringify({ fullName: 'Expired User', email: 'expired@test.in' }));
  ctx.window.location.hash = '#/dashboard';
  vm.runInContext(appCode, ctx);
  assert.strictEqual(ctx.window.location.hash, '#/login', 'Expired JWT on #/dashboard must redirect to #/login');
  assert(appEl.innerHTML.includes('otp-auth-card'), 'Expired JWT must render login page, not workspace');

  // Scenario E: Existing authenticated user visits root -> Homepage first, clicking Open Workspace enters #/dashboard
  localStorageMock.setItem('brokerai.v186SupabaseAuth', 'true');
  localStorageMock.setItem('brokerai.token', 'active-otp-token');
  localStorageMock.setItem('brokerai.user', JSON.stringify({ fullName: 'Aarav Mehta', agencyName: 'Mehta Prime Realty' }));
  ctx.window.location.hash = '';
  vm.runInContext(appCode, ctx);
  assert(appEl.innerHTML.includes('home-shell'), 'Root visit while logged in must still show Homepage first');
  assert(appEl.innerHTML.includes('Open Workspace →'), 'Authenticated Homepage must show Open Workspace button');
  elements['home-go-dashboard-btn'].onclick();
  assert.strictEqual(ctx.window.location.hash, '#/dashboard', 'Scenario E: Authenticated user clicking Open Workspace must open #/dashboard');
  assert(appEl.innerHTML.includes('Mehta Prime Realty'), 'Scenario E: Authenticated Open Workspace must mount workspace dashboard');
  console.log('✅ Scenario E passed: Existing authenticated user clicking Open Workspace enters workspace directly');

  // Scenario D: User logs out -> Workspace becomes protected again
  await Promise.resolve(ctx.window.handleSignOut());
  assert.strictEqual(ctx.window.location.hash, '#/login', 'Scenario D: Logout must redirect to #/login');
  assert(appEl.innerHTML.includes('otp-auth-card'), 'Scenario D: Logout must render login screen');

  // Scenario B: Logged-out visitor directly enters workspace URLs -> Redirected to #/login
  for (const protectedHash of ['#/dashboard', '#/leads', '#/properties', '#/deals', '#/settings', '#/admin']) {
    ctx.window.location.hash = protectedHash;
    await ctx.window.render();
    assert.strictEqual(ctx.window.location.hash, '#/login', `Scenario B: Unauthenticated ${protectedHash} must redirect to #/login`);
    assert(appEl.innerHTML.includes('otp-auth-card'), `Scenario B: Unauthenticated ${protectedHash} must render login page`);
  }
  console.log('✅ Scenarios B & D passed: Protected workspace routes and post-logout access redirect cleanly to #/login');

  // Navigating to #/login renders Email OTP login screen with NO public demo logins or simulator
  ctx.window.location.hash = '#/login';
  await ctx.window.render();
  assert(appEl.innerHTML.includes('otp-auth-card'), 'Route #/login must render OTP login card');
  assert(appEl.innerHTML.includes('auth-email-input'), 'Route #/login must render email OTP input');
  assert(appEl.innerHTML.includes('auth-back-home-btn'), 'Login card must include Back to Home button');
  assert(!appEl.innerHTML.includes('role-demo-pill'), 'Must NOT render public Quick Test Login buttons');
  assert(!appEl.innerHTML.includes('simulated-sms-banner'), 'Must NOT render simulated SMS OTP banner');
  assert(!appEl.innerHTML.includes('auto-fill-otp-btn'), 'Must NOT render Auto-fill OTP button');
  console.log('✅ Navigating to #/login renders Invite-Only Email OTP screen without public demo bypasses');

  // Scenario C: Authenticated paying buyer workspace: starts clean automatically (zero dummy data) and resists plan tampering
  localStorageMock.setItem('brokerai.v186SupabaseAuth', 'true');
  localStorageMock.setItem('brokerai.token', 'active-otp-token');
  localStorageMock.setItem('brokerai.currentPlan', 'starter');
  localStorageMock.setItem('brokerai.user', JSON.stringify({ fullName: 'Aarav Mehta', agencyName: 'Mehta Prime Realty', role: 'PRINCIPAL_BROKER', packageTier: 'starter' }));

  ctx.window.location.hash = '#/dashboard';
  vm.runInContext(appCode, ctx);
  assert.strictEqual(ctx.window.getStoredLeads().length, 0, 'Paid client workspace must automatically start clean with 0 dummy leads');
  assert(appEl.innerHTML.includes('No buyer leads added yet'), 'Paid dashboard should immediately render clean empty state');
  assert(appEl.innerHTML.includes('Clean workspace ready'), 'Paid dashboard activity card should render clean empty state');
  assert(!appEl.innerHTML.includes('Sample Preview Data Active'), 'Paid buyer dashboard must NOT display sample preview banner');

  // Tampering with localStorage.currentPlan or calling getPlanCapabilities('agency') must NOT unlock higher tier for paid buyer
  localStorageMock.setItem('brokerai.currentPlan', 'agency');
  ctx.window.location.hash = '#/matches';
  await ctx.window.render();
  assert.strictEqual(ctx.window.getPlanCapabilities('agency').planId, 'starter', 'Client plan lock must ignore agency spoof attempts');
  assert.strictEqual(localStorageMock.getItem('brokerai.currentPlan'), 'starter', 'render() must restore tampered localStorage.currentPlan');
  assert(appEl.innerHTML.includes('is Locked'), 'Starter buyer typing #/matches directly must hit upgrade wall even after localStorage tamper');

  ctx.window.clearWorkspaceToEmpty();
  assert.strictEqual(localStorageMock.getItem('brokerai.token'), 'active-otp-token', 'clearWorkspaceToEmpty must preserve auth token');
  assert.strictEqual(localStorageMock.getItem('brokerai.v186SupabaseAuth'), 'true', 'clearWorkspaceToEmpty must preserve Supabase session flag');
  assert(localStorageMock.getItem('brokerai.user'), 'clearWorkspaceToEmpty must preserve signed-in user');

  ctx.document._appended.length = 0;
  ctx.window.planActivationModal('agency', 12);
  function collectHtml(el) {
    if (!el) return '';
    return (el.innerHTML || '') + (el._children || []).map(collectHtml).join('\n');
  }
  const modalHtml = ctx.document._appended.map(collectHtml).join('\n');
  assert(modalHtml.includes('wa-instant-activate-btn') && modalHtml.includes('Request Upgrade via WhatsApp'), 'planActivationModal should render WhatsApp upgrade order CTA');
  assert(!modalHtml.includes('instant-demo-activate-btn'), 'planActivationModal must NOT render instant-demo-activate-btn bypass');
  console.log('✅ Scenario C & workspace checks passed: Paid clean start, anti-package-switch lock, auth preservation & upgrade modal');

  console.log('🎉 ALL HOME-FIRST, AUTH SCENARIOS (A-E), SECURITY GATE & SEO TESTS PASSED!');
})().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});

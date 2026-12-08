const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const path = require('path');

const rootDir = 'C:/Users/mohak_ds7mule/Documents/Codex/2026-08-08/files-mentioned-by-the-user-you/outputs/brokerai-web';
const appCode = fs.readFileSync(path.join(rootDir, 'assets/app.js'), 'utf8');
const sqlCode = fs.readFileSync(path.join(rootDir, 'supabase-setup.sql'), 'utf8');
const configCode = fs.readFileSync(path.join(rootDir, 'config.js'), 'utf8');

console.log('--- Testing Invite-Only Supabase Email OTP Flow (v186) ---');

// 1. Verify config.js defines Supabase keys & never service_role
assert(configCode.includes('supabaseUrl'), 'config.js must include supabaseUrl');
assert(configCode.includes('supabaseAnonKey'), 'config.js must include supabaseAnonKey');
assert(!configCode.toLowerCase().includes('service_role'), 'config.js must never contain service_role key');
assert(sqlCode.toLowerCase().includes('create table if not exists public.approved_clients'), 'supabase-setup.sql must define approved_clients table');
assert(sqlCode.toLowerCase().includes('enable row level security'), 'supabase-setup.sql must enable RLS');
assert(sqlCode.includes('mohakvaswani7@gmail.com'), 'supabase-setup.sql must seed owner SUPER_ADMIN row');
assert(sqlCode.includes('register_client_device'), 'supabase-setup.sql must define register_client_device 2-device RPC');
assert(sqlCode.includes('unregister_client_device'), 'supabase-setup.sql must define unregister_client_device RPC');
assert(sqlCode.includes('max_devices integer not null default 2'), 'supabase-setup.sql must enforce default max_devices = 2');
console.log('✅ config.js & supabase-setup.sql security + 2-device RPC checks passed');

// 2. Build interactive DOM mock to exercise real form submissions inside app.js
const elements = {};
function makeEl(id) {
  if (elements[id]) return elements[id];
  const el = {
    id,
    innerHTML: '',
    value: '',
    textContent: '',
    disabled: false,
    style: {},
    dataset: {},
    attributes: {},
    classList: { add: () => {}, remove: () => {} },
    getAttribute(k) { return this.attributes[k] || null; },
    appendChild: () => {},
    querySelector: (sel) => elements[sel.replace(/^#/, '')] || null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    focus: () => {},
    select: () => {},
    remove: () => {},
    scrollIntoView: () => {}
  };
  elements[id] = el;
  return el;
}

const appEl = makeEl('app');
['auth-error-box', 'otp-email-form', 'auth-email-input', 'send-otp-btn',
 'otp-verify-error', 'otp-verify-form', 'verify-otp-btn', 'resend-otp-btn',
 'back-to-email-btn', 'auth-back-home-btn', 'supabase-quick-connect-form',
 'sb-url-input', 'sb-key-input', 'superadmin-content-container',
 'otp-box-0', 'otp-box-1', 'otp-box-2',
 'otp-box-3', 'otp-box-4', 'otp-box-5'].forEach(makeEl);

const localStorageMock = (() => {
  let store = { 'brokerai.v186SupabaseAuth': 'true' };
  return {
    getItem: k => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: k => { delete store[k]; },
    clear: () => { store = {}; }
  };
})();

const fetchCalls = [];
let mockBehavior = 'SUCCESS_BROKER';

async function mockFetch(url, opts = {}) {
  const body = opts.body ? JSON.parse(opts.body) : null;
  fetchCalls.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body });

  if (url.endsWith('/auth/v1/otp')) {
    if (mockBehavior === 'UNAUTHORIZED_EMAIL') {
      return {
        ok: false,
        status: 422,
        text: async () => JSON.stringify({ msg: 'Signups not allowed for otp' })
      };
    }
    return { ok: true, status: 200, text: async () => '{}' };
  }

  if (url.endsWith('/auth/v1/verify')) {
    if (body.token !== '654321') {
      return { ok: false, status: 403, text: async () => JSON.stringify({ error_description: 'Token has expired or is invalid' }) };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ access_token: 'jwt-valid-token', refresh_token: 'rt-valid' })
    };
  }

  if (url.includes('/rest/v1/approved_clients')) {
    if (mockBehavior === 'SUSPENDED') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify([{
          email: 'client@agency.in',
          owner_name: 'Rohan Kapoor',
          agency_name: 'Kapoor Realty',
          package_tier: 'pro',
          role: 'PRINCIPAL_BROKER',
          status: 'SUSPENDED'
        }])
      };
    }
    if (mockBehavior === 'SUPER_ADMIN') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify([{
          email: 'mohakvaswani7@gmail.com',
          owner_name: 'Mohak Vaswani',
          agency_name: 'ReBrokerAI Platform HQ',
          package_tier: 'enterprise',
          role: 'SUPER_ADMIN',
          status: 'ACTIVE'
        }])
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify([{
        email: 'client@agency.in',
        phone: '+91 9820012345',
        owner_name: 'Aarav Mehta',
        agency_name: 'Mehta Prime Realty',
        rera_number: 'A51700099999',
        package_tier: 'pro',
        role: 'PRINCIPAL_BROKER',
        status: 'ACTIVE'
      }])
    };
  }

  if (url.endsWith('/rest/v1/rpc/register_client_device')) {
    if (mockBehavior === 'DEVICE_LIMIT_REACHED') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          allowed: false,
          reason: 'DEVICE_LIMIT_REACHED',
          max_devices: 2,
          device_count: 2,
          devices: [
            { device_id: 'dev-laptop-1', device_label: 'Windows PC · Chrome' },
            { device_id: 'dev-phone-2', device_label: 'Android Phone · Chrome' }
          ]
        })
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        allowed: true,
        max_devices: 2,
        device_count: 1,
        devices: [{ device_id: body?.p_device_id || 'dev-test', device_label: body?.p_device_label || 'Test Browser' }]
      })
    };
  }

  if (url.endsWith('/rest/v1/rpc/unregister_client_device')) {
    return { ok: true, status: 200, text: async () => JSON.stringify({ removed: true, device_count: 0 }) };
  }

  if (url.endsWith('/auth/v1/user')) {
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        id: 'user-123',
        email: mockBehavior === 'SUPER_ADMIN' ? 'mohakvaswani7@gmail.com' : 'client@agency.in'
      })
    };
  }

  return { ok: false, status: 404, text: async () => '{}' };
}

const flush = () => new Promise(r => setTimeout(r, 25));

const ctx = {
  console,
  setTimeout,
  clearTimeout,
  setInterval: () => 1,
  clearInterval: () => {},
  Date,
  Math,
  JSON,
  Array,
  Object,
  String,
  Number,
  Boolean,
  URLSearchParams,
  fetch: mockFetch,
  localStorage: localStorageMock,
  sessionStorage: localStorageMock,
  navigator: { userAgent: 'NodeTest' },
  window: {
    location: { hash: '#/login', search: '', origin: 'https://www.rebrokerai.in' },
    addEventListener: () => {},
    scrollTo: () => {},
    __BROKERAI_CONFIG__: {
      supabaseUrl: 'https://demo-project.supabase.co',
      supabaseAnonKey: 'anon-public-key-123'
    }
  },
  document: {
    getElementById: id => elements[id] || null,
    querySelector: sel => elements[sel.replace(/^#/, '')] || null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: () => makeEl('dyn_' + Math.random()),
    body: { appendChild: () => {}, append: () => {} }
  }
};

(async () => {
  vm.createContext(ctx);
  vm.runInContext(appCode, ctx);

  // Test A: Uninvited random visitor email gets rejected cleanly with create_user: false
  mockBehavior = 'UNAUTHORIZED_EMAIL';
  elements['auth-email-input'].value = 'stranger@gmail.com';
  await elements['otp-email-form'].onsubmit({ preventDefault: () => {} });
  await flush();

  const firstOtpReq = fetchCalls.find(c => c.url.endsWith('/auth/v1/otp'));
  assert(firstOtpReq, 'Should POST to /auth/v1/otp');
  assert.strictEqual(firstOtpReq.body.create_user, false, 'CRITICAL: create_user MUST be false to block open signups');
  assert(elements['auth-error-box'].innerHTML.includes('Access restricted to invited brokerage partners'), 'Stranger email should see Access restricted notice');
  console.log('✅ Test A passed: Random visitor rejected & create_user: false enforced');

  // Test B: Approved Principal Broker enters email -> gets Step 2 -> enters 6-digit OTP -> enters CRM with exact package & agency
  mockBehavior = 'SUCCESS_BROKER';
  elements['auth-email-input'].value = 'client@agency.in';
  await elements['otp-email-form'].onsubmit({ preventDefault: () => {} });
  await flush();
  assert(appEl.innerHTML.includes('Check Your Email'), 'Approved email should transition to Step 2 OTP boxes');

  '654321'.split('').forEach((d, idx) => { elements[`otp-box-${idx}`].value = d; });
  await elements['otp-verify-form'].onsubmit({ preventDefault: () => {} });
  await flush();

  const savedUser = JSON.parse(localStorageMock.getItem('brokerai.user'));
  assert.strictEqual(savedUser.fullName, 'Aarav Mehta');
  assert.strictEqual(savedUser.agencyName, 'Mehta Prime Realty');
  assert.strictEqual(savedUser.packageTier, 'pro');
  assert.strictEqual(localStorageMock.getItem('brokerai.owner_auth'), null, 'Broker must NOT get SUPER_ADMIN owner_auth flag');
  assert.strictEqual(ctx.window.location.hash, '#/dashboard', 'Verified broker should land on #/dashboard');
  console.log('✅ Test B passed: Verified email OTP hydrates Principal Broker + Agency + Package from RLS table');

  // Test C: Suspended client cannot enter even with valid OTP
  localStorageMock.clear();
  localStorageMock.setItem('brokerai.v186SupabaseAuth', 'true');
  ctx.window.location.hash = '#/login';
  ctx.window.authView('login');
  mockBehavior = 'SUSPENDED';
  elements['auth-email-input'].value = 'client@agency.in';
  await elements['otp-email-form'].onsubmit({ preventDefault: () => {} });
  await flush();
  '654321'.split('').forEach((d, idx) => { elements[`otp-box-${idx}`].value = d; });
  await elements['otp-verify-form'].onsubmit({ preventDefault: () => {} });
  await flush();
  assert.strictEqual(localStorageMock.getItem('brokerai.token'), null, 'Suspended account must NOT receive session token');
  assert(elements['otp-verify-error'].innerHTML.includes('SUSPENDED'), 'Suspended user should see clear status error');
  console.log('✅ Test C passed: SUSPENDED client blocked from logging in');

  // Test D: SUPER_ADMIN gets #/admin access & owner_auth flag
  ctx.window.location.hash = '#/login';
  ctx.window.authView('login');
  mockBehavior = 'SUPER_ADMIN';
  elements['auth-email-input'].value = 'mohakvaswani7@gmail.com';
  await elements['otp-email-form'].onsubmit({ preventDefault: () => {} });
  await flush();
  '654321'.split('').forEach((d, idx) => { elements[`otp-box-${idx}`].value = d; });
  await elements['otp-verify-form'].onsubmit({ preventDefault: () => {} });
  await flush();
  assert.strictEqual(localStorageMock.getItem('brokerai.owner_auth'), 'true', 'SUPER_ADMIN must get owner_auth flag');
  assert.strictEqual(ctx.window.location.hash, '#/admin', 'SUPER_ADMIN should navigate to #/admin');
  console.log('✅ Test D passed: Verified SUPER_ADMIN gains #/admin access');

  // Test E: Magic Link redirect (#access_token=...&refresh_token=...&type=magiclink) works without template edits
  localStorageMock.clear();
  localStorageMock.setItem('brokerai.v186SupabaseAuth', 'true');
  mockBehavior = 'SUCCESS_BROKER';
  ctx.window.location.hash = '#access_token=magic-jwt-token&refresh_token=magic-rt&token_type=bearer&type=magiclink';
  vm.runInContext(appCode, ctx);
  await flush();
  await flush();
  const magicUser = JSON.parse(localStorageMock.getItem('brokerai.user'));
  assert.strictEqual(localStorageMock.getItem('brokerai.token'), 'magic-jwt-token', 'Magic link access_token must be stored');
  assert.strictEqual(magicUser.agencyName, 'Mehta Prime Realty', 'Magic link login must hydrate agency from approved_clients');
  assert.strictEqual(ctx.window.location.hash, '#/dashboard', 'Verified Magic Link broker should land on #/dashboard');
  console.log('✅ Test E passed: Default Supabase Magic Link redirect logs in & hydrates license cleanly');

  // Test F: Paid account starts clean (zero dummy data) and resists localStorage plan switching
  assert.strictEqual(localStorageMock.getItem('brokerai.cleanStart'), 'true', 'Paid login must enforce cleanStart');
  assert.strictEqual(ctx.window.getStoredLeads().length, 0, 'Paid login must have 0 dummy leads');
  localStorageMock.setItem('brokerai.currentPlan', 'agency');
  assert.strictEqual(ctx.window.getPlanCapabilities('agency').planId, 'pro', 'Pro client cannot switch to agency locally');
  console.log('✅ Test F passed: Zero dummy data on paid login + package switch locked');

  // Test G: 3rd device login is blocked when 2 devices are already active
  localStorageMock.clear();
  localStorageMock.setItem('brokerai.v186SupabaseAuth', 'true');
  mockBehavior = 'DEVICE_LIMIT_REACHED';
  ctx.window.location.hash = '#/login';
  ctx.window.authView('login');
  elements['auth-email-input'].value = 'client@agency.in';
  await elements['otp-email-form'].onsubmit({ preventDefault: () => {} });
  await flush();
  '654321'.split('').forEach((d, idx) => { elements[`otp-box-${idx}`].value = d; });
  await elements['otp-verify-form'].onsubmit({ preventDefault: () => {} });
  await flush();
  assert.strictEqual(localStorageMock.getItem('brokerai.token'), null, '3rd device login must be blocked (no session token saved)');
  assert(elements['otp-verify-error'].innerHTML.includes('Maximum 2 device logins allowed'), 'Must show clear 2-device limit message');
  console.log('✅ Test G passed: 3rd device strictly blocked by global 2-device lock');

  // Test H: Explicit Sign Out releases active device slot cleanly via unregister_client_device RPC
  mockBehavior = 'SUCCESS_BROKER';
  ctx.window.location.hash = '#/login';
  ctx.window.authView('login');
  elements['auth-email-input'].value = 'client@agency.in';
  await elements['otp-email-form'].onsubmit({ preventDefault: () => {} });
  await flush();
  '654321'.split('').forEach((d, idx) => { elements[`otp-box-${idx}`].value = d; });
  await elements['otp-verify-form'].onsubmit({ preventDefault: () => {} });
  await flush();
  assert(localStorageMock.getItem('brokerai.token'), 'Authenticated user has token before sign out');
  await ctx.window.handleSignOut();
  await flush();
  const unregisterCall = fetchCalls.find(c => c.url.endsWith('/rest/v1/rpc/unregister_client_device'));
  assert(unregisterCall, 'Sign Out must call unregister_client_device RPC to release slot');
  assert.strictEqual(localStorageMock.getItem('brokerai.token'), null, 'Token must be cleared on Sign Out');
  console.log('✅ Test H passed: Sign Out cleanly releases device slot');

  console.log('🎉 ALL SUPABASE EMAIL OTP, 2-DEVICE LIMIT, ZERO-DUMMY & PLAN-LOCK TESTS PASSED!');
})().catch(err => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});

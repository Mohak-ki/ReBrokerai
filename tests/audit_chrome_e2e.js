const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const CHROME_PATH = process.env.CHROME_PATH || (process.platform === 'win32'
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : '/usr/bin/google-chrome');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8'
};

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const cleanUrl = (req.url || '/').split('?')[0];
      const reqPath = cleanUrl === '/' ? '/index.html' : cleanUrl;
      const filePath = path.resolve(ROOT, `.${reqPath}`);
      if (!filePath.startsWith(ROOT)) {
        res.writeHead(403).end('Forbidden');
        return;
      }
      fs.readFile(filePath, (err, data) => {
        if (err) {
          res.writeHead(err.code === 'ENOENT' ? 404 : 500).end('Not found');
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Cache-Control': 'no-store'
        });
        res.end(data);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function waitForDebugEndpoint(port, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return await res.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for Chrome DevTools endpoint');
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(`${msg.error.message} (${msg.error.code})`));
          else entry.resolve(msg.result);
        }
      } else if (msg.method) {
        const handlers = this.listeners.get(msg.method) || [];
        handlers.forEach((h) => h(msg.params));
      }
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evalExpr(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed';
      throw new Error(desc);
    }
    return res.result?.value;
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function main() {
  const { server, baseUrl } = await startStaticServer();
  const debugPort = 9220 + Math.floor(Math.random() * 500);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brokerai-chrome-audit-'));

  const chrome = spawn(CHROME_PATH, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profileDir}`,
    '--window-size=1440,900',
    'about:blank'
  ], { stdio: 'ignore' });

  const consoleErrors = [];
  const consoleWarnings = [];
  const runtimeExceptions = [];
  const networkFailures = [];
  const httpErrors = [];

  try {
    await waitForDebugEndpoint(debugPort);
    const targetRes = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
    const target = await targetRes.json();
    const cdp = new CDPClient(target.webSocketDebuggerUrl);
    await cdp.connect();

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Performance.enable');
    await cdp.send('DOM.enable');

    // Performance observers for real CWV measurement (non-invasive read-only)
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        window.__CWV__ = { fcp: null, lcp: null, cls: 0, lcpElement: null, longTasks: 0, maxLongTaskMs: 0 };
        try {
          new PerformanceObserver((list) => {
            for (const e of list.getEntries()) {
              if (e.name === 'first-contentful-paint') window.__CWV__.fcp = Math.round(e.startTime);
            }
          }).observe({ type: 'paint', buffered: true });
          new PerformanceObserver((list) => {
            const entries = list.getEntries();
            const last = entries[entries.length - 1];
            if (last) {
              window.__CWV__.lcp = Math.round(last.startTime);
              window.__CWV__.lcpElement = last.element ? (last.element.tagName + (last.element.className ? '.' + String(last.element.className).split(' ').join('.') : '')) : null;
            }
          }).observe({ type: 'largest-contentful-paint', buffered: true });
          new PerformanceObserver((list) => {
            for (const e of list.getEntries()) {
              if (!e.hadRecentInput) window.__CWV__.cls += e.value;
            }
          }).observe({ type: 'layout-shift', buffered: true });
          new PerformanceObserver((list) => {
            for (const e of list.getEntries()) {
              window.__CWV__.longTasks++;
              if (e.duration > window.__CWV__.maxLongTaskMs) window.__CWV__.maxLongTaskMs = Math.round(e.duration);
            }
          }).observe({ type: 'longtask', buffered: true });
        } catch {}
        // Intercept window.open & alert/confirm/prompt cleanly so headless Chrome doesn't spawn background tabs/dialogs
        window.__openedUrls = [];
        window.open = function(url) { window.__openedUrls.push(String(url)); return { closed: false, document: { write(){}, close(){} }, focus(){}, print(){} }; };
        window.confirm = function() { return true; };
        window.alert = function() {};
      `
    });

    const reqUrlMap = new Map();
    cdp.on('Network.requestWillBeSent', (p) => {
      reqUrlMap.set(p.requestId, p.request.url);
    });
    cdp.on('Network.responseReceived', (p) => {
      if (p.response.status >= 400) {
        httpErrors.push({ url: p.response.url, status: p.response.status, type: p.type });
      }
    });
    cdp.on('Network.loadingFailed', (p) => {
      const url = reqUrlMap.get(p.requestId) || p.requestId;
      if (!p.canceled) networkFailures.push({ url, errorText: p.errorText, type: p.type });
    });
    cdp.on('Runtime.consoleAPICalled', (p) => {
      const text = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      if (p.type === 'error') consoleErrors.push(text);
      else if (p.type === 'warning') consoleWarnings.push(text);
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      runtimeExceptions.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'Unknown JS exception');
    });

    // =========================================================================
    // PHASE 1: PUBLIC HOMEPAGE PERFORMANCE + RESPONSIVE + CONSOLE + INTERACTIONS
    // =========================================================================
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const loadDone = new Promise((res) => cdp.on('Page.loadEventFired', res));
    await cdp.send('Page.navigate', { url: baseUrl + '/' });
    await loadDone;
    await new Promise((r) => setTimeout(r, 900));

    const perfStats = await cdp.evalExpr(`(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const resources = performance.getEntriesByType('resource').map(r => ({
        name: r.name.replace(location.origin, ''),
        type: r.initiatorType,
        dur: Math.round(r.duration),
        size: r.transferSize || r.encodedBodySize || 0
      }));
      const imgs = [...document.querySelectorAll('img')].map(img => ({
        src: img.getAttribute('src'),
        complete: img.complete,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        clientW: img.clientWidth,
        clientH: img.clientHeight
      }));
      return {
        hash: location.hash,
        title: document.title,
        cwv: { ...window.__CWV__, cls: Number(window.__CWV__.cls.toFixed(4)) },
        nav: nav ? {
          ttfb: Math.round(nav.responseStart - nav.requestStart),
          domInteractive: Math.round(nav.domInteractive),
          domContentLoaded: Math.round(nav.domContentLoadedEventEnd),
          loadEventEnd: Math.round(nav.loadEventEnd)
        } : null,
        resources,
        imgs,
        hasHomeShell: Boolean(document.querySelector('.home-shell')),
        heroHeadline: document.querySelector('.home-hero-title')?.textContent?.trim()
      };
    })()`);

    console.log('=== PHASE 1: HOMEPAGE PERFORMANCE & ASSETS (1440x900) ===');
    console.log(JSON.stringify(perfStats, null, 2));

    // Check Homepage & Login across ALL 7 requested viewports
    const viewports = [
      { name: 'Mobile-375', width: 375, height: 812, mobile: true },
      { name: 'Mobile-390', width: 390, height: 844, mobile: true },
      { name: 'Mobile-430', width: 430, height: 932, mobile: true },
      { name: 'Tablet-768', width: 768, height: 1024, mobile: false },
      { name: 'Laptop-1366', width: 1366, height: 768, mobile: false },
      { name: 'Desktop-1440', width: 1440, height: 900, mobile: false },
      { name: 'LargeDesktop-1920', width: 1920, height: 1080, mobile: false }
    ];

    const responsiveResults = { homepage: [], login: [] };
    for (const vp of viewports) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile });
      await new Promise((r) => setTimeout(r, 120));
      const homeCheck = await cdp.evalExpr(`(() => {
        const docEl = document.documentElement;
        const overflowX = docEl.scrollWidth - docEl.clientWidth;
        const navBtn = document.querySelector('#home-go-dashboard-btn')?.getBoundingClientRect();
        const heroH1 = document.querySelector('.home-hero-title')?.getBoundingClientRect();
        const planCards = [...document.querySelectorAll('.home-plan-card')].map(c => ({ w: Math.round(c.getBoundingClientRect().width), h: Math.round(c.getBoundingClientRect().height) }));
        return {
          viewport: '${vp.name}',
          clientWidth: docEl.clientWidth,
          scrollWidth: docEl.scrollWidth,
          overflowX,
          navBtnVisible: navBtn ? (navBtn.width > 0 && navBtn.height > 0 && navBtn.right <= docEl.clientWidth + 1) : false,
          heroH1Visible: heroH1 ? (heroH1.width > 0 && heroH1.height > 0) : false,
          planCardCount: planCards.length,
          minPlanCardWidth: Math.min(...planCards.map(p => p.w))
        };
      })()`);
      responsiveResults.homepage.push(homeCheck);
    }

    // Test interactive homepage showcase tabs & navigation -> #/login
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const homeInteractions = await cdp.evalExpr(`(() => {
      const results = {};
      // 1. Showcase tabs
      const tabs = [...document.querySelectorAll('#home-preview-tabs .home-preview-tab')];
      results.showcaseTabsTested = [];
      for (const tab of tabs) {
        tab.click();
        results.showcaseTabsTested.push({
          key: tab.getAttribute('data-preview-key'),
          active: tab.classList.contains('active'),
          bodyHeading: document.querySelector('#home-showcase-body h3, #home-showcase-body .home-showcase-info h3, #home-showcase-body .home-crm-title')?.textContent?.trim() || 'rendered'
        });
      }
      // 2. Plan buttons count & labels
      results.planButtons = [...document.querySelectorAll('.home-plan-cta')].map(b => ({ plan: b.getAttribute('data-plan-name'), text: b.textContent.trim() }));
      // 3. No OTP Login buttons on homepage
      results.homeButtons = [...document.querySelectorAll('button')].map(b => ({ id: b.id, text: b.textContent.trim() }));
      // 4. Click Open Workspace while logged out -> #/login
      document.querySelector('#home-go-dashboard-btn').click();
      results.afterOpenWorkspaceHash = location.hash;
      results.hasOtpCard = Boolean(document.querySelector('.otp-auth-card'));
      results.hasAuthPlans = Boolean(document.querySelector('#auth-plans'));
      results.authPlanButtonsCount = document.querySelectorAll('#auth-plans .home-plan-cta').length;
      return results;
    })()`);

    // Check Login page across ALL 7 viewports
    for (const vp of viewports) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile });
      await new Promise((r) => setTimeout(r, 120));
      const loginCheck = await cdp.evalExpr(`(() => {
        const docEl = document.documentElement;
        const card = document.querySelector('.otp-auth-card')?.getBoundingClientRect();
        const input = document.querySelector('#auth-email-input')?.getBoundingClientRect();
        const sendBtn = document.querySelector('#send-otp-btn')?.getBoundingClientRect();
        const plans = document.querySelector('#auth-plans')?.getBoundingClientRect();
        return {
          viewport: '${vp.name}',
          overflowX: docEl.scrollWidth - docEl.clientWidth,
          cardFits: card ? (card.right <= docEl.clientWidth + 1 && card.left >= -1) : false,
          inputVisible: input ? input.height > 20 : false,
          sendBtnVisible: sendBtn ? sendBtn.height > 20 : false,
          plansVisible: plans ? (plans.height > 100 && plans.right <= docEl.clientWidth + 1) : false
        };
      })()`);
      responsiveResults.login.push(loginCheck);
    }

    // Test protected route redirects while logged out
    const protectedRedirects = await cdp.evalExpr(`(async () => {
      const protectedRoutes = ['#/dashboard', '#/properties', '#/leads', '#/matches', '#/deals', '#/visits', '#/follow-ups', '#/documents', '#/reports', '#/settings', '#/pricing', '#/team', '#/admin'];
      const out = [];
      for (const r of protectedRoutes) {
        location.hash = r;
        await new Promise(res => setTimeout(res, 40));
        out.push({ requested: r, landedHash: location.hash, blockedToLogin: location.hash === '#/login' && Boolean(document.querySelector('.otp-auth-card')) });
      }
      return out;
    })()`);

    // =========================================================================
    // PHASE 2: AUTHENTICATED FULL WORKSPACE AUDIT (ISOLATED TEST SESSION, MOCKED SUPABASE WRITE PROTECTION)
    // =========================================================================
    // Test empty/invalid OTP submission UI first, then inject isolated test session (no live API side-effects)
    const authValidationTest = await cdp.evalExpr(`(async () => {
      // Back to #/login
      location.hash = '#/login';
      await new Promise(r => setTimeout(r, 40));
      const form = document.querySelector('#otp-email-form');
      const emailInput = document.querySelector('#auth-email-input');
      emailInput.value = 'invalid-email';
      const isValidHtml5 = form.checkValidity();
      // Click Back to Home
      document.querySelector('#auth-back-home-btn').click();
      const returnedHomeHash = location.hash;
      return { isValidHtml5, returnedHomeHash };
    })()`);

    // Helper to create a syntactically valid non-expired test JWT & seed isolated client session (Agency Elite -> tests ALL routes, then Pro Closer & Starter Solo)
    const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const expSec = Math.floor(Date.now() / 1000) + 7200;
    const payloadB64 = Buffer.from(JSON.stringify({ sub: 'audit-user-1', email: 'audit@rebrokerai.test', exp: expSec })).toString('base64url');
    const fakeJwt = `${headerB64}.${payloadB64}.auditsig`;

    // Navigate cleanly with localStorage seeded BEFORE boot and block external Supabase fetch writes cleanly
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.evalExpr(`(() => {
      // Intercept fetch to Supabase/localhost so NO external network calls mutate production DB during local audit
      const origFetch = window.fetch.bind(window);
      window.fetch = async function(input, opts = {}) {
        const u = String(input || '');
        if (u.includes('supabase.co')) {
          if (u.includes('/rest/v1/approved_clients')) {
            return new Response(JSON.stringify([{
              email: 'audit@rebrokerai.test',
              owner_name: 'Audit Broker',
              agency_name: 'Thane Crest Realty',
              rera_number: 'A51700088990',
              city: 'Thane West',
              phone: '919820000000',
              package_tier: localStorage.getItem('brokerai.currentPlan') || 'agency',
              role: 'SUPER_ADMIN',
              status: 'ACTIVE',
              max_devices: 2,
              active_devices: []
            }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(JSON.stringify({ allowed: true, max_devices: 2, devices: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return origFetch(input, opts);
      };
      localStorage.setItem('brokerai.token', '${fakeJwt}');
      localStorage.setItem('brokerai.user', JSON.stringify({
        fullName: 'Audit Broker',
        role: 'SUPER_ADMIN',
        email: 'audit@rebrokerai.test',
        phone: '919820000000',
        agencyName: 'Thane Crest Realty',
        packageTier: 'agency'
      }));
      localStorage.setItem('brokerai.owner_auth', 'true');
      localStorage.setItem('brokerai.currentPlan', 'agency');
      if (typeof window.restoreSampleWorkspaceData === 'function') window.restoreSampleWorkspaceData();
    })()`);
    // Install Supabase fetch interceptor for reloads so live DB is never touched during local audit
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        if (window.__fetchGuarded) return;
        window.__fetchGuarded = true;
        const _origFetch = window.fetch.bind(window);
        window.fetch = async function(input, opts = {}) {
          const u = String(input || '');
          if (u.includes('supabase.co')) {
            if (u.includes('/rest/v1/approved_clients')) {
              return new Response(JSON.stringify([{
                email: 'audit@rebrokerai.test',
                owner_name: 'Audit Broker',
                agency_name: 'Thane Crest Realty',
                rera_number: 'A51700088990',
                city: 'Thane West',
                phone: '919820000000',
                package_tier: localStorage.getItem('brokerai.currentPlan') || 'agency',
                role: 'SUPER_ADMIN',
                status: 'ACTIVE',
                max_devices: 2,
                active_devices: []
              }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response(JSON.stringify({ allowed: true, max_devices: 2, devices: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          return _origFetch(input, opts);
        };
      })();`
    });
    const reloadDone = new Promise((res) => cdp.on('Page.loadEventFired', res));
    await cdp.send('Page.navigate', { url: baseUrl + '/?audit=1#/dashboard' });
    await reloadDone;
    await new Promise((r) => setTimeout(r, 300));
    await cdp.evalExpr(`(() => { if (typeof window.restoreSampleWorkspaceData === 'function' && (!localStorage.getItem('brokerai.properties') || localStorage.getItem('brokerai.properties') === '[]')) window.restoreSampleWorkspaceData(); })()`);

    // Audit EVERY workspace route on Desktop (1440px) & Mobile (375px)
    const allRoutes = [
      '#/dashboard', '#/leads', '#/clients', '#/properties', '#/matches', '#/deals',
      '#/visits', '#/calendar', '#/follow-ups', '#/documents', '#/commissions',
      '#/reports', '#/team', '#/branches', '#/letterhead', '#/notifications',
      '#/settings', '#/pricing', '#/admin', '#/p/101'
    ];

    const routeAudit = [];
    for (const r of allRoutes) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      const desk = await cdp.evalExpr(`(async () => {
        const beforeErrs = 0;
        location.hash = '${r}';
        await new Promise(res => setTimeout(res, 120));
        const docEl = document.documentElement;
        const buttons = [...document.querySelectorAll('button, a.button, [role="button"]')];
        const deadOrUnstyled = buttons.filter(b => b.offsetParent !== null && !b.textContent.trim() && !b.getAttribute('aria-label') && !b.getAttribute('title') && !b.querySelector('svg')).length;
        const h1 = document.querySelector('h1, .micro-hero-title, .view-title')?.textContent?.trim() || '';
        const errBanner = document.querySelector('h2')?.textContent?.includes('Error loading page');
        return {
          route: '${r}',
          landedHash: location.hash,
          h1: h1.slice(0, 60),
          errBanner,
          buttonCount: buttons.length,
          deadOrUnstyled,
          overflowX1440: docEl.scrollWidth - docEl.clientWidth
        };
      })()`);

      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
      await new Promise((res) => setTimeout(res, 80));
      const mob = await cdp.evalExpr(`(() => {
        const docEl = document.documentElement;
        const topbar = document.querySelector('.topbar')?.getBoundingClientRect();
        const bottomNav = document.querySelector('.mobile-bottom-nav')?.getBoundingClientRect();
        return {
          overflowX375: docEl.scrollWidth - docEl.clientWidth,
          topbarFits: topbar ? (topbar.right <= docEl.clientWidth + 1) : true,
          bottomNavFits: bottomNav ? (bottomNav.right <= docEl.clientWidth + 1) : true
        };
      })()`);
      routeAudit.push({ ...desk, ...mob });
    }

    // Reset to desktop for interactive CRUD Journeys B, C, D, E & Modal/Search/Filter/Sort checks
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // Journey B: Property Management CRUD + Search/Filter + Status + Gallery + Delete
    const journeyB = await cdp.evalExpr(`(async () => {
      location.hash = '#/properties';
      await new Promise(r => setTimeout(r, 120));
      const initialCount = JSON.parse(localStorage.getItem('brokerai.properties') || '[]').length;

      // Test Cost Sheet button click (detect costSheetDrawer ReferenceError if unpatched!)
      let costBtnError = null;
      try {
        const costBtn = document.querySelector('[data-cost-prop]');
        if (costBtn) costBtn.click();
      } catch (e) {
        costBtnError = String(e.message || e);
      }
      await new Promise(r => setTimeout(r, 40));
      const costModalOpened = Boolean(document.querySelector('.modal'));
      document.querySelectorAll('.modal-backdrop, .drawer-backdrop').forEach(e => e.remove());

      // Open Add Property drawer
      document.querySelector('#new-property').click();
      await new Promise(r => setTimeout(r, 80));
      const drawerExists = Boolean(document.querySelector('.drawer'));
      const form = document.querySelector('#property-form');
      if (form) {
        form.querySelector('[name="title"]').value = 'QA Audit Skyview 2 BHK Pokhran';
        form.querySelector('[name="society"]').value = 'Skyview Residences';
        form.querySelector('[name="location"]').value = 'Pokhran Road 2, Thane West';
        form.querySelector('[name="price"]').value = '16500000';
        form.querySelector('[name="area"]').value = '820';
        const bhkEl = form.querySelector('[name="bhk"]');
        if (bhkEl) bhkEl.value = '2';
      }
      document.querySelector('#save-property').click();
      await new Promise(r => setTimeout(r, 120));
      const afterAdd = JSON.parse(localStorage.getItem('brokerai.properties') || '[]');
      const addedProp = afterAdd.find(p => (p.title || '').includes('QA Audit Skyview'));

      // Search for added property
      const searchEl = document.querySelector('#property-search');
      let searchMatched = false;
      if (searchEl) {
        searchEl.value = 'QA Audit Skyview';
        searchEl.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(r => setTimeout(r, 60));
        searchMatched = document.body.innerText.includes('QA Audit Skyview');
        searchEl.value = '';
        searchEl.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(r => setTimeout(r, 60));
      }

      // Open Gallery modal for added property
      let galleryOpened = false;
      if (addedProp && typeof window.propertyGalleryModal === 'function') {
        window.propertyGalleryModal(addedProp);
        await new Promise(r => setTimeout(r, 60));
        galleryOpened = Boolean(document.querySelector('.modal'));
        document.querySelectorAll('.modal-backdrop, .drawer-backdrop').forEach(e => e.remove());
      }

      // Edit added property
      let editedOk = false;
      if (addedProp && typeof window.propertyDrawer === 'function') {
        window.propertyDrawer(addedProp);
        await new Promise(r => setTimeout(r, 60));
        const editForm = document.querySelector('#property-form');
        if (editForm) {
          editForm.querySelector('[name="title"]').value = 'QA Audit Skyview 2 BHK Edited';
          const statusSel = editForm.querySelector('[name="status"]');
          if (statusSel) statusSel.value = 'NEGOTIATION';
        }
        document.querySelector('#save-property').click();
        await new Promise(r => setTimeout(r, 100));
        const updatedList = JSON.parse(localStorage.getItem('brokerai.properties') || '[]');
        editedOk = updatedList.some(p => String(p.id) === String(addedProp.id) && p.title === 'QA Audit Skyview 2 BHK Edited' && p.status === 'NEGOTIATION');
      }

      return { initialCount, costBtnError, costModalOpened, drawerExists, added: Boolean(addedProp), afterAddCount: afterAdd.length, searchMatched, galleryOpened, editedOk };
    })()`);

    // Journey C: Add Client/Lead -> Save Requirement -> Search -> Matches
    const journeyC = await cdp.evalExpr(`(async () => {
      location.hash = '#/leads';
      await new Promise(r => setTimeout(r, 120));
      const initialLeads = JSON.parse(localStorage.getItem('brokerai.leads') || '[]').length;
      document.querySelector('#new-lead').click();
      await new Promise(r => setTimeout(r, 80));
      const form = document.querySelector('#lead-form');
      if (form) {
        form.querySelector('[name="name"]').value = 'QA Audit Buyer Deshmukh';
        form.querySelector('[name="phone"]').value = '9820012345';
        const locEl = form.querySelector('[name="preferredLocation"]');
        if (locEl) locEl.value = 'Pokhran Road 2, Thane West';
        const bhkEl = form.querySelector('[name="bhk"]');
        if (bhkEl) bhkEl.value = '2';
        const maxEl = form.querySelector('[name="budget"]');
        if (maxEl) maxEl.value = '17500000';
      }
      document.querySelector('#save-lead-btn').click();
      await new Promise(r => setTimeout(r, 120));
      const leadsAfter = JSON.parse(localStorage.getItem('brokerai.leads') || '[]');
      const addedLead = leadsAfter.find(l => l.name === 'QA Audit Buyer Deshmukh');

      // Test Commercial (bhk = "0") bug in leadDrawer
      document.querySelector('#new-lead').click();
      await new Promise(r => setTimeout(r, 60));
      const cForm = document.querySelector('#lead-form');
      if (cForm) {
        cForm.querySelector('[name="name"]').value = 'QA Commercial Buyer';
        cForm.querySelector('[name="phone"]').value = '9820099999';
        cForm.querySelector('[name="bhk"]').value = '0';
      }
      document.querySelector('#save-lead-btn').click();
      await new Promise(r => setTimeout(r, 80));
      const commLead = JSON.parse(localStorage.getItem('brokerai.leads') || '[]').find(l => l.name === 'QA Commercial Buyer');

      // Search leads
      let leadSearchOk = false;
      const ls = document.querySelector('#lead-search');
      if (ls) {
        ls.value = 'Deshmukh';
        ls.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(r => setTimeout(r, 50));
        leadSearchOk = document.body.innerText.includes('QA Audit Buyer Deshmukh');
      }

      // Check AI Matchmaker view
      location.hash = '#/matches';
      await new Promise(r => setTimeout(r, 120));
      const matchesRendered = document.body.innerText.includes('Match') && !document.querySelector('h2')?.textContent?.includes('Error loading page');

      return { initialLeads, added: Boolean(addedLead), commSavedAsCommercial: commLead?.requirement?.propertyCategory === 'COMMERCIAL', leadSearchOk, matchesRendered };
    })()`);

    // Journey D & E: Schedule Site Visit + Create Follow-up & Mark Complete
    const journeyDE = await cdp.evalExpr(`(async () => {
      location.hash = '#/visits';
      await new Promise(r => setTimeout(r, 120));
      const calTodayHasHandler = typeof document.querySelector('#cal-today-btn')?.onclick === 'function';
      const newVisitBtn = document.querySelector('#new-visit');
      let visitCreated = false;
      let defaultVisitPrefill = '';
      if (newVisitBtn) {
        newVisitBtn.click();
        await new Promise(r => setTimeout(r, 80));
        const vf = document.querySelector('#visit-form');
        if (vf) {
          const leadSel = vf.querySelector('[name="leadId"]');
          const propSel = vf.querySelector('[name="propertyId"]');
          const dt = vf.querySelector('[name="scheduledAt"]');
          defaultVisitPrefill = dt ? dt.value : '';
          if (leadSel && leadSel.options.length > 1) leadSel.value = leadSel.options[1].value;
          if (propSel && propSel.options.length > 1) propSel.value = propSel.options[1].value;
          if (dt) dt.value = '2026-12-10T11:30';
        }
        document.querySelector('#save-visit')?.click();
        await new Promise(r => setTimeout(r, 100));
        const visits = JSON.parse(localStorage.getItem('brokerai.visits') || '[]');
        visitCreated = visits.some(v => v.scheduledAt === '2026-12-10T11:30');
      }

      // Journey E: Follow-ups
      location.hash = '#/follow-ups';
      await new Promise(r => setTimeout(r, 120));
      const addFuBtn = document.querySelector('#new-followup');
      let fuCreated = false;
      let fuCreatedMarkedOverdueImmediately = false;
      let fuCompleted = false;
      if (addFuBtn) {
        addFuBtn.click();
        await new Promise(r => setTimeout(r, 80));
        const ff = document.querySelector('#followup-form');
        if (ff) {
          const leadSel = ff.querySelector('[name="leadId"]');
          if (leadSel && leadSel.options.length > 1) leadSel.value = leadSel.options[1].value;
          const title = ff.querySelector('[name="title"]');
          if (title) title.value = 'QA Followup Callback';
        }
        document.querySelector('#save-followup')?.click();
        await new Promise(r => setTimeout(r, 100));
        const fus = JSON.parse(localStorage.getItem('brokerai.followUps') || '[]');
        const created = fus.find(f => f.title === 'QA Followup Callback');
        fuCreated = Boolean(created);
        fuCreatedMarkedOverdueImmediately = Boolean(created && created.isOverdue);
        if (created) {
          const doneBtn = document.querySelector('[data-complete-followup-id="' + created.id + '"]');
          if (doneBtn) {
            doneBtn.click();
            await new Promise(r => setTimeout(r, 100));
            const fusAfter = JSON.parse(localStorage.getItem('brokerai.followUps') || '[]');
            const updated = fusAfter.find(f => f.id === created.id);
            fuCompleted = Boolean(updated && updated.status === 'COMPLETED');
          }
        }
      }
      return { calTodayHasHandler, defaultVisitPrefill, visitCreated, fuCreated, fuCreatedMarkedOverdueImmediately, fuCompleted };
    })()`);

    // Audit all modals directly in Chrome
    const modalFns = [
      'demoTourModal', 'planSimulatorModal', 'spotlightCommandModal', 'installPwaModal',
      'csvImportModal', 'propertyGalleryModal', 'propertyBrochurePdfModal', 'coBrokeringAgreementModal',
      'whatsAppDispatcherModal', 'stampDutyCostCalculatorModal', 'rentalAgreementModal',
      'allotmentLetterModal', 'tokenReceiptModal', 'magicWhatsAppParserModal',
      'brokerageInvoiceModal', 'promptAddAgentModal', 'promptAddBranchDeskModal',
      'auditEventsModal', 'promptGrantPackageModal'
    ];
    const modalAudit = await cdp.evalExpr(`(async () => {
      const fns = ${JSON.stringify(modalFns)};
      const results = [];
      for (const fn of fns) {
        try {
          document.querySelectorAll('.modal-backdrop, .drawer-backdrop, .spotlight-backdrop').forEach(e => e.remove());
          await window[fn]();
          await new Promise(r => setTimeout(r, 30));
          const hasDom = Boolean(document.querySelector('.modal, .drawer, .spotlight-modal'));
          const errText = document.body.innerText.includes('undefined') ? 'contains_undefined' : null;
          results.push({ fn, status: hasDom ? 'OPENED' : 'NO_DOM', note: errText });
          document.querySelectorAll('.modal-backdrop, .drawer-backdrop, .spotlight-backdrop').forEach(e => e.remove());
        } catch (err) {
          results.push({ fn, status: 'THREW', error: String(err.message || err) });
        }
      }
      return results;
    })()`);

    // Journey A logout check
    const logoutCheck = await cdp.evalExpr(`(async () => {
      location.hash = '#/dashboard';
      await new Promise(r => setTimeout(r, 80));
      const signOutBtn = document.querySelector('#sign-out-btn') || document.querySelector('#logout-btn');
      if (signOutBtn) signOutBtn.click();
      await new Promise(r => setTimeout(r, 120));
      const tokenAfter = localStorage.getItem('brokerai.token');
      location.hash = '#/dashboard';
      await new Promise(r => setTimeout(r, 80));
      return {
        foundSignOutBtn: Boolean(signOutBtn),
        tokenCleared: !tokenAfter,
        protectedAfterLogoutHash: location.hash,
        showsOtpLogin: Boolean(document.querySelector('.otp-auth-card'))
      };
    })()`);

    console.log('\n=== RESPONSIVE CHECKS ===');
    console.log(JSON.stringify(responsiveResults, null, 2));
    console.log('\n=== HOME INTERACTIONS ===');
    console.log(JSON.stringify(homeInteractions, null, 2));
    console.log('\n=== PROTECTED REDIRECTS ===');
    console.log(JSON.stringify(protectedRedirects, null, 2));
    console.log('\n=== AUTH VALIDATION ===');
    console.log(JSON.stringify(authValidationTest, null, 2));
    console.log('\n=== ROUTE AUDIT ===');
    console.log(JSON.stringify(routeAudit, null, 2));
    console.log('\n=== JOURNEY B (PROPERTIES) ===');
    console.log(JSON.stringify(journeyB, null, 2));
    console.log('\n=== JOURNEY C (LEADS & MATCHES) ===');
    console.log(JSON.stringify(journeyC, null, 2));
    console.log('\n=== JOURNEY D & E (VISITS & FOLLOW-UPS) ===');
    console.log(JSON.stringify(journeyDE, null, 2));
    console.log('\n=== MODAL AUDIT ===');
    console.log(JSON.stringify(modalAudit, null, 2));
    console.log('\n=== LOGOUT CHECK ===');
    console.log(JSON.stringify(logoutCheck, null, 2));
    console.log('\n=== CONSOLE & NETWORK DIAGNOSTICS ===');
    console.log(JSON.stringify({ consoleErrors, consoleWarnings, runtimeExceptions, networkFailures, httpErrors }, null, 2));

    cdp.close();
  } finally {
    try { chrome.kill(); } catch {}
    server.close();
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error('AUDIT SCRIPT CRASHED:', err);
  process.exit(1);
});

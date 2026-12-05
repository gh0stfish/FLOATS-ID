/*!
 * Floats SDK — one Floats ID across every Floats game.
 *
 * Canonical copy: FLOATS-ID/sdk/floats-sdk.js. Each game ships its own copy so
 * it keeps working if the launcher is down; update the copies together.
 *
 *   Floats.init({ game, title, catalog, corner, prompt })
 *   Floats.onAuth(fn)             fn(user|null, profile|null); returns unsubscribe
 *   Floats.user / Floats.profile  current account (null when signed out)
 *   Floats.ready                  Promise, resolves once the saved session was checked
 *   Floats.openAccount()          the sign-in page (or the account page when signed in)
 *   Floats.ask({...})             "Sign in or continue as guest?" → 'signed-in' | 'guest' | 'cancel'
 *   Floats.showCorner(bool)       show / hide the corner account button
 *   Floats.achievements.update({ id: progress })   unlock + toast + cloud report
 *   Floats.achievements.list()
 *   Floats.cloud.load() / Floats.cloud.save(data, meta)   one cloud save per game
 *   Floats.client()               Promise of the shared Supabase client
 *   Floats.toast(text)
 *   Floats.track.start(game)      count this visit and its play time (init does it for you;
 *                                 pass track:false to init to turn it off). Only runs once the
 *                                 player allows play statistics (consent banner); never with
 *                                 Global Privacy Control on.
 *   Floats.privacy.open(view)     privacy & data panel ('privacy' | 'delete'): stats on/off,
 *                                 download my data, delete my Floats ID
 *   Floats.privacy.analytics      true when play statistics are allowed on this device
 *   Floats.legal.ensure()         signed-in player has agreed to the current Terms (asks if not)
 *   Floats.legal.privacy / .terms URLs of the legal pages
 *
 * The UI lives in a Shadow DOM so it never inherits or leaks a game's styles.
 * Every Floats site is served from the same origin, so the Supabase session in
 * localStorage is shared: sign in once in the launcher or any game and you are
 * signed in everywhere.
 */
(function () {
  'use strict';
  if (window.Floats && window.Floats.version) return;

  const SUPABASE_URL = 'https://qcmevhlnsmjvtvnnzcxc.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_QCBr5IhW8bhaeIp4KG0Vkw_9VswUn7r';
  // Same origin as the game (github.io or the custom domain), so the launcher shares the sign-in.
  const LAUNCHER_URL = (/^https?:$/.test(location.protocol) ? location.origin : 'https://gh0stfish.github.io') + '/FLOATS-ID/';
  // supabase-js is served next to this file (no third-party CDN sees players' IP addresses).
  const SDK_SRC = (document.currentScript && document.currentScript.src) || '';
  const SUPABASE_JS = SDK_SRC ? new URL('supabase.js', SDK_SRC).href : LAUNCHER_URL + 'sdk/supabase.js';

  // Legal. Bump TERMS_VERSION when the Terms or Privacy Policy change in a way players must agree to.
  const TERMS_VERSION = '2026-12-05';
  // The contact address lives only on the legal pages (FLOATS-ID/legal), so it is changed in one place.
  const LEGAL = {
    privacy: LAUNCHER_URL + 'legal/privacy.html',
    terms: LAUNCHER_URL + 'legal/terms.html',
    storage: LAUNCHER_URL + 'legal/privacy.html#storage',
    contact: LAUNCHER_URL + 'legal/privacy.html#contact'
  };

  /* ------------------------------------------------------------------ */
  /* Storage helpers (never throw: private mode / file:// can block it)  */
  /* ------------------------------------------------------------------ */
  const store = {
    get(k, fb) { try { const v = localStorage.getItem(k); return v == null ? fb : JSON.parse(v); } catch (e) { return fb; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ } },
    sget(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } },
    sset(k, v) { try { sessionStorage.setItem(k, v); } catch (e) { /* ignore */ } }
  };

  /* ------------------------------------------------------------------ */
  /* Supabase client (one per page, shared with the host app)            */
  /* ------------------------------------------------------------------ */
  let clientPromise = null;
  function client() {
    if (window.__floatsSupabase) return Promise.resolve(window.__floatsSupabase);
    if (!clientPromise) {
      clientPromise = new Promise((resolve, reject) => {
        const make = () => {
          if (!window.supabase || !window.supabase.createClient) { reject(new Error('Floats ID could not load.')); return; }
          window.__floatsSupabase = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
            auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
          });
          resolve(window.__floatsSupabase);
        };
        if (window.supabase && window.supabase.createClient) { make(); return; }
        let s = document.querySelector('script[data-floats-supabase]');
        if (!s) {
          s = document.createElement('script');
          s.src = SUPABASE_JS; s.async = true; s.dataset.floatsSupabase = '1';
          document.head.appendChild(s);
        }
        s.addEventListener('load', make, { once: true });
        s.addEventListener('error', () => reject(new Error('Floats ID is offline. You can keep playing as a guest.')), { once: true });
      });
      clientPromise.catch(() => { clientPromise = null; });
    }
    return clientPromise;
  }

  /** Sign-in methods switched on in Supabase (Google is hidden unless it really works). */
  let settingsPromise = null;
  function googleEnabled() {
    if (!settingsPromise) {
      settingsPromise = fetch(SUPABASE_URL + '/auth/v1/settings', { headers: { apikey: SUPABASE_KEY } })
        .then((r) => (r.ok ? r.json() : null)).catch(() => null);
    }
    return settingsPromise.then((st) => !!(st && st.external && st.external.google));
  }
  function friendlyAuthError(ex, fallback) {
    const m = String((ex && ex.message) || '');
    if (/sending .*email|confirmation email|smtp/i.test(m)) return 'We couldn\'t send your verification email right now. Please try again in a few minutes.';
    if (/database error|saving new user/i.test(m)) return 'We couldn\'t create your Floats ID. Try a slightly different name.';
    if (/rate limit|too many|security purposes/i.test(m)) return 'Too many tries. Wait a minute, then try again.';
    return m || fallback;
  }

  /* ------------------------------------------------------------------ */
  /* State                                                               */
  /* ------------------------------------------------------------------ */
  const cfg = { game: '', title: 'this game', catalog: [], corner: 'bottom-right', prompt: true, track: true, launcherUrl: LAUNCHER_URL };
  const listeners = new Set();
  let user = null, profile = null, inited = false, readyResolve;
  const ready = new Promise((r) => { readyResolve = r; });

  function emit() {
    listeners.forEach((fn) => { try { fn(user, profile); } catch (e) { console.error(e); } });
    UI.refresh();
  }

  async function loadProfile(u) {
    try {
      const sb = await client();
      const { data } = await sb.from('profiles').select('display_name,username,tag,avatar_url,floats_id').eq('id', u.id).maybeSingle();
      return data || null;
    } catch (e) { return null; }
  }

  async function setUser(next) {
    const changed = (next && next.id) !== (user && user.id);
    if (changed && user) Tracker.switchUser();
    user = next || null;
    if (!user) { profile = null; if (changed) emit(); return; }
    if (changed || !profile) {
      profile = await loadProfile(user);
      emit();
      Achievements._onSignIn();
      if (changed) Legal.ensure();
    }
  }

  /** Pages that never called init (the launcher, legal pages): pick up the signed-in player quietly. */
  async function adoptSession() {
    if (inited) return;
    try {
      const sb = await client();
      const { data } = await sb.auth.getSession();
      const u = (data && data.session && data.session.user) || null;
      if ((u && u.id) !== (user && user.id) || (u && !profile)) { user = u; profile = u ? await loadProfile(u) : null; }
    } catch (e) { /* keep what we had */ }
  }

  async function signOut() {
    try { const sb = await client(); await sb.auth.signOut(); } catch (e) { /* ignore */ }
    await setUser(null);
    toast('Signed out. Your progress stays on this device.');
  }

  function displayName() {
    if (profile && profile.display_name) return profile.display_name;
    return user ? (user.email || 'Player').split('@')[0] : 'Guest';
  }
  function handle() { return profile ? '@' + profile.username + '#' + profile.tag : (user && user.email) || ''; }

  /* ------------------------------------------------------------------ */
  /* Consent: play statistics only with the player's OK on this device.  */
  /* Global Privacy Control (navigator.globalPrivacyControl) counts as   */
  /* "no". The choice is shared by the launcher and every game (same     */
  /* origin) and can be changed any time in Privacy & data.              */
  /* ------------------------------------------------------------------ */
  const CONSENT_KEY = 'floats.consent';
  const Consent = {
    gpc() { try { return navigator.globalPrivacyControl === true; } catch (e) { return false; } },
    get() { const c = store.get(CONSENT_KEY, null); return c && typeof c.analytics === 'boolean' ? c : null; },
    decided() { return this.gpc() || !!this.get(); },
    analytics() { if (this.gpc()) return false; const c = this.get(); return !!(c && c.analytics); },
    set(on) {
      const was = this.analytics();
      store.set(CONSENT_KEY, { analytics: !!on, v: 1, at: new Date().toISOString() });
      this.apply(was);
    },
    apply(was) {
      const now = this.analytics();
      UI.hideConsent();
      if (now && !was) Tracker.resume();
      if (!now && was) Tracker.withdraw();
      try { window.dispatchEvent(new CustomEvent('floats:consent', { detail: { analytics: now } })); } catch (e) { /* ignore */ }
      if (UI.pendingNudge) UI.showNudge();
      UI.refresh();
    }
  };
  // Another tab (the launcher or a game) changed the choice.
  window.addEventListener('storage', (e) => {
    if (e.key !== CONSENT_KEY) return;
    let was = false;
    try { const o = JSON.parse(e.oldValue || 'null'); was = !Consent.gpc() && !!(o && o.analytics); } catch (x) { /* ignore */ }
    Consent.apply(was);
  });

  /* ------------------------------------------------------------------ */
  /* Terms: a signed-in player must have agreed to the current version.  */
  /* ------------------------------------------------------------------ */
  const Legal = {
    checking: null,
    okKey(uid) { return 'floats.terms.' + uid; },
    /** Resolves true when the signed-in player has agreed (or nobody is signed in). */
    ensure() {
      if (this.checking) return this.checking;
      this.checking = (async () => {
        let sb, uid;
        try {
          sb = await client();
          const { data } = await sb.auth.getSession();
          uid = data && data.session && data.session.user && data.session.user.id;
        } catch (e) { return true; }
        if (!uid) return true;
        if (store.get(this.okKey(uid), '') === TERMS_VERSION) return true;
        try {
          const { data, error } = await sb.rpc('my_terms');
          if (error) return true;                 // never lock players out over a network or server problem
          if (data && data.version === TERMS_VERSION) { store.set(this.okKey(uid), TERMS_VERSION); return true; }
        } catch (e) { return true; }
        await adoptSession();
        return new Promise((resolve) => UI.open('terms', 'terms', (r) => resolve(r === 'agreed')));
      })().finally(() => { this.checking = null; });
      return this.checking;
    },
    async accept(ageGroup) {
      const sb = await client();
      const { error } = await sb.rpc('accept_terms', { p_version: TERMS_VERSION, p_age_group: ageGroup });
      if (error) throw error;
      const { data } = await sb.auth.getSession();
      const uid = data && data.session && data.session.user && data.session.user.id;
      if (uid) store.set(this.okKey(uid), TERMS_VERSION);
    }
  };

  /* ------------------------------------------------------------------ */
  /* Play-time tracking: one session per visit, guests included.         */
  /* Counts only time the page is on screen and someone is using it.     */
  /* ------------------------------------------------------------------ */
  const Tracker = {
    game: '', id: null, active: 0, sent: 0, tok: null, opening: null,
    lastInput: 0, lastTick: 0, hiddenAt: 0,
    IDLE_MS: 3 * 60 * 1000,        // no input for this long: stop counting
    BREAK_MS: 30 * 60 * 1000,      // away this long: the next visit is a new session
    visitor() {
      let v = store.get('floats.visitor', null);
      if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(v)) {
        try { v = 'v' + Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join(''); }
        catch (e) { v = 'v' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12); }
        store.set('floats.visitor', v);
      }
      return v;
    },
    info() {
      const ua = navigator.userAgent || '';
      const touchMac = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
      const device = /iPad|Tablet/i.test(ua) || touchMac || (/Android/.test(ua) && !/Mobile/.test(ua)) ? 'tablet'
        : /Mobi|iPhone|iPod|Android/i.test(ua) ? 'phone' : 'desktop';
      const browser = navigator.brave ? 'Brave' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Edg[A-Z]*\//.test(ua) ? 'Edge'
        : /OPR\/|Opera/.test(ua) ? 'Opera' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /CriOS|Chrome\//.test(ua) ? 'Chrome'
        : /Safari/.test(ua) ? 'Safari' : 'Other';
      const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad|iPod/.test(ua) || touchMac ? 'iOS' : /Windows/.test(ua) ? 'Windows'
        : /CrOS/.test(ua) ? 'ChromeOS' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
      let timezone = '', referrer = '';
      try { timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* ignore */ }
      try {
        if (document.referrer) {
          const r = new URL(document.referrer);
          referrer = r.host === location.host ? 'floats:' + (r.pathname.split('/')[1] || '') : r.host.replace(/^www\./, '');
        }
      } catch (e) { /* ignore */ }
      return { device, browser, os, timezone, language: navigator.language || '', referrer, page: location.pathname };
    },
    async refreshToken() {
      try {
        const sb = window.__floatsSupabase;
        if (!sb) return this.tok;
        const { data } = await sb.auth.getSession();
        this.tok = data && data.session ? data.session.access_token : null;
      } catch (e) { /* keep the last one */ }
      return this.tok;
    },
    send(name, body, keepalive) {
      const headers = { 'Content-Type': 'application/json', apikey: SUPABASE_KEY };
      if (this.tok) headers.Authorization = 'Bearer ' + this.tok;
      return fetch(SUPABASE_URL + '/rest/v1/rpc/' + name, { method: 'POST', headers, body: JSON.stringify(body), keepalive: !!keepalive })
        .then((r) => (r.ok ? r.json() : null)).catch(() => null);
    },
    running: false,
    start(game) {
      if (this.game || !game || !/^https?:$/.test(location.protocol) || typeof fetch !== 'function') return;
      this.game = String(game).toLowerCase();
      if (!Consent.analytics()) { if (!Consent.decided()) UI.showConsent(); return; }
      this.run();
    },
    /** The player allowed play statistics after the page loaded. */
    resume() {
      if (!this.game) return;
      if (!this.running) this.run(); else if (!this.id) this.open();
    },
    /** The player turned play statistics off: stop, and delete what was recorded for this device. */
    withdraw() {
      this.id = null;
      const v = store.get('floats.visitor', null);
      if (typeof v === 'string') {
        this.refreshToken().then(() => this.send('forget_device', { p_visitor: v }, true));
      }
      try { localStorage.removeItem('floats.visitor'); } catch (e) { /* ignore */ }
    },
    run() {
      this.running = true;
      this.lastInput = this.lastTick = Date.now();
      const poke = () => {
        this.lastInput = Date.now();
        if (!this.id && !this.opening && document.visibilityState === 'visible') this.open();
      };
      ['pointerdown', 'pointermove', 'keydown', 'touchstart', 'wheel', 'scroll'].forEach((ev) =>
        window.addEventListener(ev, poke, { passive: true, capture: true }));
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') { this.tick(); this.hiddenAt = Date.now(); this.flush(); return; }
        const away = this.hiddenAt ? Date.now() - this.hiddenAt : 0;
        this.lastTick = this.lastInput = Date.now();
        if (away > this.BREAK_MS) this.id = null;
        if (!this.id) this.open();
      });
      window.addEventListener('pagehide', () => { this.tick(); this.flush(); });
      setInterval(() => this.tick(), 15000);
      this.open();
    },
    async open() {
      if (!Consent.analytics()) return null;
      if (this.opening) return this.opening;
      this.opening = (async () => {
        if (inited) await Promise.race([ready, new Promise((r) => setTimeout(r, 4000))]);
        await this.refreshToken();
        const id = await this.send('track_session_start', { p_game: this.game, p_visitor: this.visitor(), p_info: this.info() });
        this.id = typeof id === 'string' && Consent.analytics() ? id : null;
        this.active = 0; this.sent = 0; this.lastTick = Date.now();
      })().finally(() => { this.opening = null; });
      return this.opening;
    },
    tick() {
      const now = Date.now();
      const dt = Math.min(now - this.lastTick, 30000);
      this.lastTick = now;
      if (document.visibilityState === 'visible' && now - this.lastInput < this.IDLE_MS) this.active += dt / 1000;
      if (!this.id) return;
      if (now - this.lastInput > this.BREAK_MS) { this.flush(); this.id = null; return; }
      if (Math.floor(this.active) - this.sent >= 45) { this.refreshToken().then(() => this.flush()); }
    },
    flush() {
      if (!this.id || !Consent.analytics()) return;
      const id = this.id, secs = Math.floor(this.active);
      this.sent = secs;
      this.send('track_session_ping', { p_id: id, p_visitor: this.visitor(), p_active: secs }, true).then((ok) => {
        if (ok === false && this.id === id) this.id = null; // expired: the next activity opens a new one
      });
    },
    /** Someone else signed in (or signed out) on this page: close this session, start theirs. */
    switchUser() {
      if (!this.running || !Consent.analytics()) return;
      this.tick(); this.flush(); this.id = null;
      this.refreshToken().then(() => this.open());
    }
  };

  /* ------------------------------------------------------------------ */
  /* Achievements                                                        */
  /* ------------------------------------------------------------------ */
  const Achievements = {
    _timer: 0,
    key() { return 'floats.achievements.' + cfg.game; },
    state() { return store.get(this.key(), {}) || {}; },
    save(s) { store.set(this.key(), s); },

    /** Catalog merged with this device's progress. */
    list() {
      const s = this.state();
      return cfg.catalog.map((a) => {
        const r = s[a.id] || {};
        const target = Math.max(1, a.target || 1);
        return Object.assign({}, a, { target, progress: Math.min(target, r.p || 0), unlocked: !!r.u, unlockedAt: r.u || null });
      });
    },

    /**
     * Report current progress, e.g. { first_blood: wins, veteran: wins }.
     * Progress never goes backwards; reaching the target unlocks the
     * achievement once, with a toast, and the cloud gets told when signed in.
     */
    update(values, opts) {
      if (!cfg.game || !values) return [];
      const s = this.state();
      const fresh = [];
      let dirty = false;
      cfg.catalog.forEach((a) => {
        if (!(a.id in values)) return;
        const v = Number(values[a.id]);
        if (!Number.isFinite(v)) return;
        const target = Math.max(1, a.target || 1);
        const r = s[a.id] || { p: 0, u: null };
        const p = Math.min(target, Math.max(r.p || 0, Math.floor(v)));
        if (p !== r.p) { r.p = p; dirty = true; }
        if (!r.u && p >= target) { r.u = new Date().toISOString(); fresh.push(a); dirty = true; }
        s[a.id] = r;
      });
      if (!dirty) return [];
      this.save(s);
      if (fresh.length && !(opts && opts.silent)) {
        if (fresh.length <= 2) fresh.forEach((a) => UI.achievementToast(a));
        else UI.achievementToast({ title: fresh.length + ' achievements unlocked', description: fresh.map((a) => a.title).join(' · ') });
      }
      this.schedule();
      UI.refresh();
      return fresh;
    },

    schedule() {
      if (!user) return;
      clearTimeout(this._timer);
      this._timer = setTimeout(() => this.push(), 1500);
    },

    async push() {
      if (!user || !cfg.game) return;
      const s = this.state();
      const items = Object.keys(s).filter((id) => s[id] && (s[id].p > 0 || s[id].u))
        .map((id) => ({ id, progress: s[id].p || 0, unlocked_at: s[id].u || null }));
      if (!items.length) return;
      try {
        const sb = await client();
        const { error } = await sb.rpc('report_achievements', { p_game: cfg.game, p_items: items });
        if (error) console.warn('[Floats] achievements not synced:', error.message);
      } catch (e) { /* offline: retried on the next change */ }
    },

    /** Pull this account's unlocks (from other devices) silently, then report ours. */
    async _onSignIn() {
      if (!user || !cfg.game) return;
      try {
        const sb = await client();
        const { data, error } = await sb.from('player_achievements').select('achievement_id,progress,unlocked_at').eq('game', cfg.game);
        if (error) throw error;
        // Progress on this device belongs to whoever last signed in here (or to a
        // guest). Never credit one account with another account's unlocks.
        const ownerKey = this.key() + '.owner';
        const owner = store.get(ownerKey, null);
        const s = owner && owner !== user.id ? {} : this.state();
        store.set(ownerKey, user.id);
        (data || []).forEach((row) => {
          const r = s[row.achievement_id] || { p: 0, u: null };
          r.p = Math.max(r.p || 0, row.progress || 0);
          if (row.unlocked_at && (!r.u || row.unlocked_at < r.u)) r.u = row.unlocked_at;
          s[row.achievement_id] = r;
        });
        this.save(s);
        UI.refresh();
      } catch (e) { /* ignore */ }
      this.push();
    }
  };

  /* ------------------------------------------------------------------ */
  /* Cloud saves: one row per player per game (public.game_saves)        */
  /* ------------------------------------------------------------------ */
  const Cloud = {
    async load() {
      if (!user) return null;
      const sb = await client();
      const { data, error } = await sb.from('game_saves').select('save_data,meta,updated_at').eq('user_id', user.id).eq('game', cfg.game).maybeSingle();
      if (error) throw error;
      return data || null;
    },
    async save(data, meta) {
      if (!user) return false;
      const sb = await client();
      const { error } = await sb.from('game_saves').upsert({
        user_id: user.id, game: cfg.game, save_data: data, meta: meta || {}, updated_at: new Date().toISOString()
      }, { onConflict: 'user_id,game' });
      if (error) throw error;
      return true;
    }
  };

  /* ------------------------------------------------------------------ */
  /* UI                                                                  */
  /* ------------------------------------------------------------------ */
  const ICONS = {
    mark: '<path d="M24 3C15 3 9 10 9 19c0 8 6 12 11 16-2 2-5 6-7 11 5-1 9-3 11-5 2 2 6 4 11 5-2-5-5-9-7-11 5-4 11-8 11-16 0-9-6-16-15-16z" fill="currentColor" stroke="none"/><ellipse cx="18.5" cy="18" rx="2.6" ry="3.8" fill="#07060a" stroke="none"/><ellipse cx="29.5" cy="18" rx="2.6" ry="3.8" fill="#07060a" stroke="none"/><ellipse cx="24" cy="26.5" rx="1.8" ry="2.5" fill="#07060a" stroke="none"/>',
    trophy: '<path d="M8 4h8v5a4 4 0 0 1-8 0zM8 6H4v2a3 3 0 0 0 4 3M16 6h4v2a3 3 0 0 1-4 3M12 13v4M8 21h8M9 17h6"/>',
    lock: '<rect x="5" y="11" width="14" height="10"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    cloud: '<path d="M7 18h10a4 4 0 0 0 .5-8A6 6 0 0 0 6 9a4.5 4.5 0 0 0 1 9z"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    ext: '<path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/>',
    shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M9 12l2 2 4-4"/>',
    down: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>'
  };
  function icon(n, vb) { return '<svg viewBox="' + (vb || (n === 'mark' ? '0 0 48 48' : '0 0 24 24')) + '" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICONS[n] || ICONS.trophy) + '</svg>'; }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])); }

  const CSS = `
:host{all:initial}
*{box-sizing:border-box;margin:0;font-family:'Barlow',system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;-webkit-user-select:text;user-select:text}
button{font:inherit;color:inherit;cursor:pointer;background:none;border:0;-webkit-user-select:none;user-select:none}
svg{display:block;width:100%;height:100%}
.root{--bg:#07060a;--p1:#0e0c14;--p2:#15121e;--p3:#1d182b;--line:#262033;--line2:#3a2f50;--txt:#ece8f6;--mut:#8d84a3;--pur:#8a3ffc;--pur2:#a66bff;--ok:#5be3a3;--err:#ff5d7a;color:var(--txt);font-size:14px;line-height:1.45}
.cond{font-family:'Barlow Condensed','Arial Narrow',Impact,sans-serif;font-weight:700;text-transform:uppercase;letter-spacing:.12em}
.cut{clip-path:polygon(0 0,calc(100% - 9px) 0,100% 9px,100% 100%,9px 100%,0 calc(100% - 9px))}

/* corner button */
.corner{position:fixed;z-index:2147483000;bottom:calc(14px + env(safe-area-inset-bottom,0px));display:flex;align-items:center;gap:9px;padding:7px 14px 7px 7px;background:rgba(14,12,20,.92);border:1px solid var(--line2);border-left:3px solid var(--pur);color:var(--txt);box-shadow:0 8px 28px rgba(0,0,0,.55);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);transition:transform .15s,border-color .15s;max-width:min(260px,calc(100vw - 28px))}
.corner:hover{border-color:var(--pur2);transform:translateY(-2px)}
.corner.right{right:calc(14px + env(safe-area-inset-right,0px))}
.corner.left{left:calc(14px + env(safe-area-inset-left,0px))}
.corner .av{width:30px;height:30px;flex:none;background:linear-gradient(160deg,var(--pur2),var(--pur));color:#fff;display:grid;place-items:center;overflow:hidden}
.corner .av img{width:100%;height:100%;object-fit:cover}
.corner .av svg{width:22px;height:22px}
.corner .tx{display:flex;flex-direction:column;min-width:0;text-align:left}
.corner .tx b{font:700 13px/1.1 'Barlow Condensed','Arial Narrow',sans-serif;letter-spacing:.14em;text-transform:uppercase;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.corner .tx span{font-size:11px;color:var(--mut);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.corner .dot{width:7px;height:7px;border-radius:50%;background:var(--ok);flex:none;box-shadow:0 0 0 3px rgba(91,227,163,.18)}

/* nudge popup */
.nudge{position:fixed;z-index:2147483001;bottom:calc(66px + env(safe-area-inset-bottom,0px));width:min(330px,calc(100vw - 28px));background:var(--p1);border:1px solid var(--line2);border-top:3px solid var(--pur);padding:16px 16px 14px;box-shadow:0 18px 50px rgba(0,0,0,.6);animation:up .28s ease}
.nudge.right{right:calc(14px + env(safe-area-inset-right,0px))}
.nudge.left{left:calc(14px + env(safe-area-inset-left,0px))}
.nudge h4{font:700 17px/1.15 'Barlow Condensed','Arial Narrow',sans-serif;letter-spacing:.08em;text-transform:uppercase;margin:0 26px 6px 0}
.nudge p{color:var(--mut);font-size:13px;margin-bottom:14px}
.nudge .x{position:absolute;top:10px;right:10px;width:22px;height:22px;color:var(--mut)}
.nudge .row{display:flex;gap:8px;align-items:center}
.nudge .never{margin-top:10px;font-size:11px;color:var(--mut);text-decoration:underline}

/* modal */
.scrim{position:fixed;inset:0;z-index:2147483002;background:rgba(4,3,8,.72);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;padding:16px;overflow-y:auto;animation:fade .2s ease}
.card{position:relative;width:100%;max-width:410px;max-height:calc(100vh - 32px);max-height:calc(100dvh - 32px);overflow-y:auto;background:var(--p1);border:1px solid var(--line2);border-top:3px solid var(--pur);box-shadow:0 30px 80px rgba(0,0,0,.7);animation:up .25s ease}
.card .hd{display:flex;align-items:center;gap:10px;padding:14px 18px;border-bottom:1px solid var(--line)}
.card .hd .mk{width:26px;height:26px;color:var(--pur2)}
.card .hd .wm{font:700 18px/1 'Barlow Condensed','Arial Narrow',sans-serif;letter-spacing:.3em}
.card .hd .wm small{font:600 10px 'Barlow',sans-serif;letter-spacing:.18em;color:var(--pur2);border:1px solid var(--line2);padding:2px 6px;margin-left:8px;vertical-align:3px}
.card .hd .sp{flex:1}
.ibtn{width:30px;height:30px;display:grid;place-items:center;color:var(--mut)}
.ibtn:hover{color:var(--txt)}
.ibtn svg{width:18px;height:18px}
.bd{padding:20px 20px 22px}
.bd h2{font:700 24px/1.1 'Barlow Condensed','Arial Narrow',sans-serif;text-transform:uppercase;letter-spacing:.05em;margin-bottom:6px}
.lead{color:var(--mut);margin-bottom:18px}
.tabs{display:flex;border-bottom:1px solid var(--line);margin-bottom:18px}
.tabs button{flex:1;padding:10px 0;font:700 13px 'Barlow Condensed','Arial Narrow',sans-serif;letter-spacing:.16em;text-transform:uppercase;color:var(--mut);border-bottom:2px solid transparent;margin-bottom:-1px}
.tabs button.on{color:#fff;border-color:var(--pur)}
label{display:block;font:600 10.5px/1 'Barlow',sans-serif;letter-spacing:.16em;text-transform:uppercase;color:var(--mut);margin:0 0 7px}
.f{margin-bottom:14px}
input{width:100%;height:44px;background:#0a0810;border:1px solid var(--line);border-bottom:2px solid var(--line2);color:var(--txt);padding:0 12px;font:15px 'Barlow',system-ui,sans-serif;outline:0;border-radius:0;-webkit-appearance:none;appearance:none}
input:focus{border-color:var(--pur);background:#110d1b}
input.code{letter-spacing:.35em;text-align:center;font:700 24px ui-monospace,Menlo,monospace}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:44px;padding:0 20px;background:var(--pur);color:#fff;font:700 14px 'Barlow Condensed','Arial Narrow',sans-serif;letter-spacing:.16em;text-transform:uppercase;clip-path:polygon(0 0,calc(100% - 9px) 0,100% 9px,100% 100%,9px 100%,0 calc(100% - 9px));transition:background .15s}
.btn:hover:not(:disabled){background:var(--pur2)}
.btn:disabled{opacity:.55;cursor:default}
.btn.alt{background:var(--p3);color:var(--txt)}
.btn.alt:hover:not(:disabled){background:#2a2240}
.btn.ghost{background:transparent;border:1px solid var(--line2);clip-path:none}
.btn.ghost:hover:not(:disabled){border-color:var(--pur2);background:var(--p2)}
.btn.sm{height:34px;padding:0 14px;font-size:12px}
.btn.block{width:100%}
.btn svg{width:16px;height:16px}
.or{display:flex;align-items:center;gap:10px;color:var(--mut);font-size:11px;letter-spacing:.2em;margin:14px 0}
.or::before,.or::after{content:"";flex:1;height:1px;background:var(--line)}
.link{color:var(--pur2);font-size:13px;text-decoration:underline;text-underline-offset:3px}
.muted{color:var(--mut);font-size:12.5px}
.err{color:var(--err);font-size:13px;margin:-4px 0 12px}
.ok{color:var(--ok);font-size:13px;margin:-4px 0 12px}
.center{text-align:center}
.stack{display:grid;gap:10px}
.perks{display:grid;gap:8px;margin:2px 0 20px;padding:12px 14px;background:var(--p2);border-left:3px solid var(--pur)}
.perks div{display:flex;gap:10px;align-items:flex-start;font-size:13px}
.perks i{width:16px;height:16px;flex:none;margin-top:2px;color:var(--pur2)}
.me{display:flex;align-items:center;gap:12px;margin-bottom:16px}
.me .av{width:54px;height:54px;flex:none;border:2px solid var(--pur);background:linear-gradient(160deg,var(--pur2),var(--pur));color:#fff;display:grid;place-items:center;overflow:hidden}
.me .av img{width:100%;height:100%;object-fit:cover}
.me .av svg{width:34px;height:34px}
.me b{display:block;font-size:17px}
.me span{color:var(--pur2);font:12px ui-monospace,Menlo,monospace}
.status{display:flex;gap:10px;align-items:center;padding:10px 12px;background:var(--p2);border:1px solid var(--line);font-size:13px;margin-bottom:16px}
.status i{width:18px;height:18px;flex:none;color:var(--ok)}
.sec{display:flex;align-items:baseline;justify-content:space-between;margin:4px 0 10px}
.sec b{font:700 14px 'Barlow Condensed','Arial Narrow',sans-serif;letter-spacing:.16em;text-transform:uppercase}
.sec span{color:var(--mut);font-size:12px}
.bar{height:5px;background:var(--p3);overflow:hidden}
.bar i{display:block;height:100%;background:linear-gradient(90deg,var(--pur),var(--pur2))}
.ach{display:grid;gap:8px;margin:12px 0 18px}
.a{display:flex;gap:11px;align-items:center;padding:9px 10px;background:var(--p2);border:1px solid var(--line)}
.a.got{border-color:rgba(138,63,252,.55);background:linear-gradient(90deg,rgba(138,63,252,.16),var(--p2))}
.a .ai{width:34px;height:34px;flex:none;display:grid;place-items:center;background:var(--p3);color:var(--mut)}
.a.got .ai{background:linear-gradient(160deg,var(--pur2),var(--pur));color:#fff}
.a .ai svg{width:18px;height:18px}
.a .at{flex:1;min-width:0}
.a .at b{display:block;font-size:13.5px}
.a .at span{display:block;color:var(--mut);font-size:12px;line-height:1.35}
.a .at .bar{margin-top:6px}
.a .pc{font:600 11px ui-monospace,Menlo,monospace;color:var(--mut);flex:none}
.foot{display:flex;gap:8px;flex-wrap:wrap}
.foot .btn{flex:1}

/* consent banner */
.consent{position:fixed;z-index:2147483001;left:50%;transform:translateX(-50%);bottom:calc(14px + env(safe-area-inset-bottom,0px));width:min(620px,calc(100vw - 24px));background:var(--p1);border:1px solid var(--line2);border-top:3px solid var(--pur);padding:14px 16px;box-shadow:0 18px 50px rgba(0,0,0,.65);display:flex;gap:14px;align-items:center;animation:fade .25s ease}
.consent .ci{width:30px;height:30px;flex:none;color:var(--pur2)}
.consent p{flex:1;font-size:12.5px;color:var(--mut);line-height:1.45}
.consent p b{display:block;color:var(--txt);font-size:13.5px;margin-bottom:2px}
.consent a,.legal a{color:var(--pur2);text-decoration:underline;text-underline-offset:2px}
.consent .row{display:flex;gap:8px;flex:none}
@media (max-width:620px){.consent{flex-wrap:wrap}.consent .ci{display:none}.consent .row{width:100%}.consent .row .btn{flex:1}}

/* forms: age + agreement */
select{width:100%;height:44px;background:#0a0810;border:1px solid var(--line);border-bottom:2px solid var(--line2);color:var(--txt);padding:0 12px;font:15px 'Barlow',system-ui,sans-serif;outline:0;border-radius:0}
select:focus{border-color:var(--pur)}
.chk{display:flex;gap:10px;align-items:flex-start;font:13px/1.45 'Barlow',system-ui,sans-serif;letter-spacing:0;text-transform:none;color:var(--txt);margin:2px 0 14px;cursor:pointer}
.chk input{width:18px;height:18px;flex:none;margin-top:1px;padding:0;-webkit-appearance:auto;appearance:auto;accent-color:var(--pur)}
.chk a{color:var(--pur2);text-decoration:underline;text-underline-offset:2px}
.legal{margin-top:16px;padding-top:12px;border-top:1px solid var(--line);font-size:11.5px;color:var(--mut);text-align:center}

/* privacy & data */
.opt{display:flex;gap:14px;align-items:center;justify-content:space-between;padding:12px 14px;background:var(--p2);border:1px solid var(--line);margin-bottom:10px}
.opt b{display:block;font-size:14px}
.opt span{display:block;color:var(--mut);font-size:12px;line-height:1.4}
.sw{width:46px;height:26px;flex:none;border-radius:13px;background:var(--p3);border:1px solid var(--line2);position:relative;transition:background .15s}
.sw::after{content:"";position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:var(--mut);transition:transform .15s,background .15s}
.sw[aria-checked=true]{background:var(--pur)}
.sw[aria-checked=true]::after{transform:translateX(20px);background:#fff}
.sw:disabled{opacity:.5;cursor:default}
.btn.danger{background:#b3243f}
.btn.danger:hover:not(:disabled){background:#d22d4c}
.btn.ghost.danger{background:transparent;border-color:rgba(255,93,122,.45);color:var(--err)}
.btn.ghost.danger:hover:not(:disabled){background:rgba(255,93,122,.08)}
.btn i{display:block;width:16px;height:16px}
.foot .link{flex-basis:100%;text-align:center;margin-top:6px}

/* toasts */
.toasts{position:fixed;z-index:2147483003;top:calc(12px + env(safe-area-inset-top,0px));left:50%;transform:translateX(-50%);display:grid;gap:8px;width:min(360px,calc(100vw - 24px));pointer-events:none}
.toast{display:flex;gap:12px;align-items:center;padding:11px 14px;background:rgba(14,12,20,.96);border:1px solid var(--line2);border-left:3px solid var(--pur2);box-shadow:0 14px 40px rgba(0,0,0,.6);animation:drop .32s cubic-bezier(.2,1.3,.5,1)}
.toast.out{opacity:0;transform:translateY(-8px);transition:opacity .3s,transform .3s}
.toast .ti{width:38px;height:38px;flex:none;display:grid;place-items:center;background:linear-gradient(160deg,var(--pur2),var(--pur));color:#fff}
.toast .ti svg{width:20px;height:20px}
.toast small{display:block;font:700 10px/1.2 'Barlow',sans-serif;letter-spacing:.2em;color:var(--pur2);text-transform:uppercase}
.toast b{display:block;font-size:14.5px;line-height:1.25}
.toast span{display:block;color:var(--mut);font-size:12px;line-height:1.3}
.toast.plain{font-size:13px;font-weight:600}
@keyframes up{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
@keyframes fade{from{opacity:0}to{opacity:1}}
@keyframes drop{from{opacity:0;transform:translateY(-14px) scale(.97)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
@media (max-width:560px) and (orientation:portrait){.nudge{top:calc(12px + env(safe-area-inset-top,0px));bottom:auto;animation-name:drop}}
@media (max-height:480px){.corner{padding:5px 10px 5px 5px}.corner .av{width:24px;height:24px}.corner .tx span{display:none}.nudge{bottom:calc(50px + env(safe-area-inset-bottom,0px))}}
`;

  const UI = {
    host: null, shadow: null, root: null, cornerOn: false,
    modal: null,           // { view, intent, resolve, data }
    nudgeEl: null,

    mount() {
      if (this.host) return;
      this.host = document.createElement('floats-overlay');
      this.host.style.cssText = 'position:fixed;inset:auto;z-index:2147483000';
      this.shadow = this.host.attachShadow({ mode: 'open' });
      const style = document.createElement('style'); style.textContent = CSS;
      this.root = document.createElement('div'); this.root.className = 'root';
      this.shadow.append(style, this.root);
      // Games listen for keys on window; typing in our forms must not move a fighter.
      ['keydown', 'keyup', 'keypress'].forEach((t) => this.host.addEventListener(t, (e) => {
        if (t === 'keydown' && e.key === 'Escape') this.closeTop();
        e.stopPropagation();
      }));
      (document.body || document.documentElement).appendChild(this.host);
      this.toasts = document.createElement('div'); this.toasts.className = 'toasts'; this.toasts.setAttribute('aria-live', 'polite');
      this.cornerEl = document.createElement('button'); this.cornerEl.type = 'button';
      this.cornerEl.addEventListener('click', () => { this.hideNudge(); openAccount(); });
      this.root.append(this.toasts);
    },

    side() { return cfg.corner === 'bottom-left' ? 'left' : 'right'; },

    refresh() {
      if (!this.root) return;
      // Corner button
      if (this.cornerOn) {
        const c = this.cornerEl;
        c.className = 'corner cut ' + this.side();
        c.setAttribute('aria-label', user ? 'Floats ID: ' + displayName() : 'Sign in with Floats ID');
        const av = user && profile && profile.avatar_url ? '<img alt="" src="' + esc(profile.avatar_url) + '">' : icon('mark');
        const got = Achievements.list(); const n = got.filter((a) => a.unlocked).length;
        c.innerHTML = '<span class="av">' + av + '</span><span class="tx">' + (user
          ? '<b>' + esc(displayName()) + '</b><span>' + (got.length ? n + '/' + got.length + ' achievements' : 'Cloud save on') + '</span>'
          : '<b>Floats ID</b><span>Sign in to save to the cloud</span>') + '</span>' + (user ? '<span class="dot" aria-hidden="true"></span>' : '');
        if (!c.isConnected) this.root.append(c);
      } else if (this.cornerEl && this.cornerEl.isConnected) this.cornerEl.remove();
      if (user) this.hideNudge();
      if (this.modal && (this.modal.view === 'account' || ((this.modal.view === 'signin' || this.modal.view === 'signup' || this.modal.view === 'ask') && user))) {
        if (user && this.modal.intent === 'ask') { this.finish('signed-in'); return; }
        if (user && this.modal.view !== 'account') this.modal.view = 'account';
        this.render();
      }
    },

    /* --- nudge: "Sign in to your Floats account" ------------------ */
    showNudge() {
      if (user || this.nudgeEl || this.modal) return;
      // Only over screens that show the corner button, and not over the privacy banner.
      if (!this.cornerOn || this.consentEl) { this.pendingNudge = true; return; }
      this.pendingNudge = false;
      if (store.sget('floats.nudge.dismissed.' + cfg.game) || store.get('floats.nudge.never.' + cfg.game, false)) return;
      const n = document.createElement('div');
      n.className = 'nudge ' + this.side();
      n.setAttribute('role', 'dialog'); n.setAttribute('aria-label', 'Sign in to Floats ID');
      n.innerHTML = '<button class="x ibtn" aria-label="Close">' + icon('close') + '</button>' +
        '<h4>Sign in to your Floats account</h4>' +
        '<p>Save ' + esc(cfg.title) + ' to the cloud, play on any device and track your achievements in the Floats launcher.</p>' +
        '<div class="row"><button class="btn sm" data-go>Sign in</button><button class="btn sm ghost" data-later>Not now</button></div>' +
        '<button class="never" data-never>Don\'t ask again</button>';
      const close = () => { store.sset('floats.nudge.dismissed.' + cfg.game, '1'); this.hideNudge(); };
      n.querySelector('.x').onclick = close;
      n.querySelector('[data-later]').onclick = close;
      n.querySelector('[data-never]').onclick = () => { store.set('floats.nudge.never.' + cfg.game, true); this.hideNudge(); };
      n.querySelector('[data-go]').onclick = () => { this.hideNudge(); openAccount(); };
      this.nudgeEl = n; this.root.append(n);
    },
    hideNudge() { if (this.nudgeEl) { this.nudgeEl.remove(); this.nudgeEl = null; } },

    /* --- consent banner: shown until the player chooses ---------- */
    showConsent() {
      if (Consent.decided() || this.consentEl) return;
      if (!document.body) { document.addEventListener('DOMContentLoaded', () => this.showConsent(), { once: true }); return; }
      this.mount();
      this.hideNudge();
      const c = document.createElement('div');
      c.className = 'consent'; c.setAttribute('role', 'region'); c.setAttribute('aria-label', 'Privacy choices');
      c.innerHTML = '<span class="ci">' + icon('shield') + '</span>' +
        '<p><b>Your privacy on Floats</b>Floats keeps a few things in this browser so you stay signed in and your games are saved. ' +
        'With your OK we also count visits and play time (device type, browser, time zone; never your exact location) to make the games better. ' +
        '<a href="' + esc(LEGAL.privacy) + '" target="_blank" rel="noopener">Privacy Policy</a></p>' +
        '<div class="row"><button class="btn sm" data-yes>Allow stats</button><button class="btn sm alt" data-no>No thanks</button></div>';
      c.querySelector('[data-yes]').onclick = () => Consent.set(true);
      c.querySelector('[data-no]').onclick = () => Consent.set(false);
      this.consentEl = c; this.root.append(c);
    },
    hideConsent() { if (this.consentEl) { this.consentEl.remove(); this.consentEl = null; } },

    /* --- modal ---------------------------------------------------- */
    open(view, intent, resolve, data) {
      this.mount();
      this.hideNudge();
      if (this.modal && this.modal.resolve && this.modal.resolve !== resolve) this.modal.resolve('cancel');
      this.modal = { view, intent: intent || 'account', resolve: resolve || null, data: data || {}, msg: null };
      this.render();
    },
    finish(result) {
      const m = this.modal; this.modal = null;
      if (this.scrim) { this.scrim.remove(); this.scrim = null; }
      if (m && m.resolve) m.resolve(result);
    },
    closeTop() {
      if (this.modal && this.modal.view === 'terms') return;
      if (this.modal) {
        if (this.modal.intent === 'ask' && this.modal.view !== 'ask' && !user) { this.go('ask'); return; }
        this.finish(user ? 'signed-in' : 'cancel');
      } else this.hideNudge();
    },
    go(view, msg) { if (!this.modal) return; this.modal.view = view; this.modal.msg = msg || null; this.render(); },

    render() {
      const m = this.modal; if (!m) return;
      if (!this.scrim) {
        this.scrim = document.createElement('div'); this.scrim.className = 'scrim';
        this.scrim.addEventListener('mousedown', (e) => { if (e.target === this.scrim) this.closeTop(); });
        this.root.append(this.scrim);
      }
      const back = m.intent === 'ask' && m.view !== 'ask' && !user;
      const hd = '<div class="hd">' + (back ? '<button class="ibtn" data-back aria-label="Back">' + icon('back') + '</button>' : '') +
        '<span class="mk">' + icon('mark') + '</span><span class="wm">FLOATS<small>ID</small></span><span class="sp"></span>' +
        (m.view === 'terms' ? '' : '<button class="ibtn" data-close aria-label="Close">' + icon('close') + '</button>') + '</div>';
      const body = this['v_' + m.view] ? this['v_' + m.view](m) : '';
      this.scrim.innerHTML = '<div class="card cut" role="dialog" aria-modal="true" aria-label="Floats ID">' + hd + '<div class="bd">' + body + '</div></div>';
      const q = (s) => this.scrim.querySelector(s);
      if (q('[data-close]')) q('[data-close]').onclick = () => this.finish(user ? 'signed-in' : 'cancel');
      if (q('[data-back]')) q('[data-back]').onclick = () => this.go('ask');
      this.scrim.querySelectorAll('[data-view]').forEach((b) => { b.onclick = () => this.go(b.dataset.view); });
      this.scrim.querySelectorAll('[data-launcher]').forEach((b) => { b.onclick = () => window.open(cfg.launcherUrl, '_blank', 'noopener'); });
      if (this['w_' + m.view]) this['w_' + m.view](q, m);
      const first = this.scrim.querySelector('input');
      if (first && !('ontouchstart' in window)) setTimeout(() => first.focus(), 30);
    },

    legalLine() {
      return '<p class="legal"><a href="' + esc(LEGAL.privacy) + '" target="_blank" rel="noopener">Privacy</a> · ' +
        '<a href="' + esc(LEGAL.terms) + '" target="_blank" rel="noopener">Terms</a> · <button class="link" style="font-size:11.5px" data-view="privacy">Privacy choices</button></p>';
    },
    ageFields(d) {
      const o = (v, t) => '<option value="' + v + '"' + (d.age === v ? ' selected' : '') + '>' + t + '</option>';
      return '<div class="f"><label for="fa">Your age</label><select id="fa" required>' + o('', 'Choose…') + o('adult', '18 or older') + o('teen', '13 to 17') + o('child', 'Under 13') + '</select></div>' +
        '<label class="chk"><input type="checkbox" id="ft"' + (d.agree ? ' checked' : '') + '><span>I agree to the <a href="' + esc(LEGAL.terms) + '" target="_blank" rel="noopener">Terms of Service</a> and have read the ' +
        '<a href="' + esc(LEGAL.privacy) + '" target="_blank" rel="noopener">Privacy Policy</a>.<span data-teen' + (d.age === 'teen' ? '' : ' hidden') + '> I\'m under 18 and my parent or guardian agrees too.</span></span></label>';
    },
    wireAge(q, d) {
      q('#fa').onchange = () => { d.age = q('#fa').value; q('[data-teen]').hidden = d.age !== 'teen'; };
      q('#ft').onchange = () => { d.agree = q('#ft').checked; };
    },
    /** The age group for the database, or an error message. */
    checkAge(q) {
      const age = q('#fa').value;
      if (!age) return { error: 'Tell us your age group.' };
      if (age === 'child') return { error: 'Floats IDs are for players 13 and older. You can keep playing as a guest; no account needed.' };
      if (!q('#ft').checked) return { error: age === 'teen' ? 'Please read the Terms and Privacy Policy with your parent or guardian, then tick the box.' : 'Please agree to the Terms of Service to continue.' };
      return { group: age === 'adult' ? 'adult' : 'teen_with_guardian' };
    },

    msgHtml(m) { return m.msg ? '<p class="' + (m.msg.ok ? 'ok' : 'err') + '">' + esc(m.msg.text) + '</p>' : ''; },
    perks() {
      return '<div class="perks">' +
        '<div><i>' + icon('cloud') + '</i><span>Your progress is saved to the cloud and follows you to any device.</span></div>' +
        '<div><i>' + icon('trophy') + '</i><span>Unlock achievements and see what to do next in the Floats launcher.</span></div>' +
        '<div><i>' + icon('user') + '</i><span>One Floats ID for every Floats game.</span></div></div>';
    },

    // "Sign in or continue as guest?"
    v_ask(m) {
      const d = m.data;
      return '<h2>' + esc(d.title || 'Play with your Floats ID?') + '</h2><p class="lead">' + esc(d.message || ('Sign in to keep ' + cfg.title + ' saved in the cloud, or play as a guest and keep your save on this device only.')) + '</p>' +
        this.perks() +
        '<div class="stack"><button class="btn block" data-view="signin">Sign in with Floats ID</button>' +
        '<button class="btn alt block" data-view="signup">Create a Floats ID</button>' +
        '<button class="btn ghost block" data-guest>' + esc(d.guestLabel || 'Continue as guest') + '</button></div>' +
        '<p class="muted center" style="margin-top:14px">Guest progress can be moved to your account later.</p>' + this.legalLine();
    },
    w_ask(q) { q('[data-guest]').onclick = () => this.finish('guest'); },

    tabs(on) { return '<div class="tabs"><button class="' + (on === 'signin' ? 'on' : '') + '" data-view="signin">Sign in</button><button class="' + (on === 'signup' ? 'on' : '') + '" data-view="signup">Create ID</button></div>'; },

    v_signin(m) {
      return '<h2>Welcome back</h2><p class="lead">Sign in to save ' + esc(cfg.title) + ' to the cloud.</p>' + this.tabs('signin') + this.msgHtml(m) +
        '<form data-form novalidate><div class="f"><label for="fe">Email</label><input id="fe" type="email" autocomplete="email" required placeholder="player@floats.gg" value="' + esc(m.data.email || '') + '"></div>' +
        '<div class="f"><label for="fp">Password</label><input id="fp" type="password" autocomplete="current-password" required placeholder="••••••••"></div>' +
        '<p class="err" data-err hidden></p><button class="btn block" type="submit">Sign in</button></form>' +
        '<div data-google-wrap hidden><div class="or">OR</div><button class="btn ghost block" data-google>Continue with Google</button></div>' +
        '<p class="center" style="margin-top:16px"><button class="link" data-launcher>Forgot password? Reset it in Floats ID</button></p>' +
        (m.intent === 'ask' ? '' : '<p class="center" style="margin-top:10px"><button class="link" data-guest>Keep playing as a guest</button></p>') + this.legalLine();
    },
    w_signin(q, m) {
      const err = q('[data-err]');
      const fail = (t) => { err.textContent = t; err.hidden = false; };
      q('[data-google]').onclick = () => this.google();
      googleEnabled().then((on) => { const w = q('[data-google-wrap]'); if (w) w.hidden = !on; });
      if (q('[data-guest]')) q('[data-guest]').onclick = () => this.finish('cancel');
      q('[data-form]').onsubmit = async (e) => {
        e.preventDefault();
        const email = q('#fe').value.trim().toLowerCase(), password = q('#fp').value;
        m.data.email = email;
        if (!email || !password) return fail('Enter your email and password.');
        const btn = q('button[type=submit]'); btn.disabled = true; btn.textContent = 'Signing in…';
        try {
          const sb = await client();
          const { data, error } = await sb.auth.signInWithPassword({ email, password });
          if (error) throw error;
          await setUser(data.user);
          toast('Signed in as ' + displayName());
        } catch (ex) {
          btn.disabled = false; btn.textContent = 'Sign in';
          fail(/invalid login/i.test(ex.message || '') ? 'That email and password don\'t match a Floats ID.' : (ex.message || 'Sign in failed.'));
        }
      };
    },

    v_signup(m) {
      return '<h2>Claim your ID</h2><p class="lead">One Floats ID for ' + esc(cfg.title) + ' and every Floats game to come.</p>' + this.tabs('signup') + this.msgHtml(m) +
        '<form data-form novalidate><div class="f"><label for="fn">Display name</label><input id="fn" maxlength="24" autocomplete="nickname" required placeholder="Your player name" value="' + esc(m.data.name || '') + '"></div>' +
        '<div class="f"><label for="fe">Email</label><input id="fe" type="email" autocomplete="email" required placeholder="player@floats.gg" value="' + esc(m.data.email || '') + '"></div>' +
        '<div class="f"><label for="fp">Password</label><input id="fp" type="password" autocomplete="new-password" required minlength="8" placeholder="At least 8 characters"></div>' +
        this.ageFields(m.data) +
        '<p class="err" data-err hidden></p><button class="btn block" type="submit">Create my Floats ID</button></form>' +
        '<div data-google-wrap hidden><div class="or">OR</div><button class="btn ghost block" data-google>Continue with Google</button></div>' + this.legalLine();
    },
    w_signup(q, m) {
      const err = q('[data-err]');
      const fail = (t) => { err.textContent = t; err.hidden = false; };
      q('[data-google]').onclick = () => { const a = this.checkAge(q); if (a.error) fail(a.error); else this.google(); };
      googleEnabled().then((on) => { const w = q('[data-google-wrap]'); if (w) w.hidden = !on; });
      this.wireAge(q, m.data);
      q('[data-form]').onsubmit = async (e) => {
        e.preventDefault();
        const name = q('#fn').value.trim(), email = q('#fe').value.trim().toLowerCase(), password = q('#fp').value;
        m.data.name = name; m.data.email = email;
        if (name.length < 2) return fail('Display name must be at least 2 characters.');
        if (!/^\S+@\S+\.\S+$/.test(email)) return fail('Enter a valid email address.');
        if (password.length < 8) return fail('Use a password with at least 8 characters.');
        const age = this.checkAge(q);
        if (age.error) return fail(age.error);
        const btn = q('button[type=submit]'); btn.disabled = true; btn.textContent = 'Creating…';
        try {
          const sb = await client();
          const username = name.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 16);
          const tag = String(Math.floor(1000 + Math.random() * 9000));
          const { data, error } = await sb.auth.signUp({ email, password, options: { data: { display_name: name, full_name: name, username, tag, terms_version: TERMS_VERSION, age_group: age.group } } });
          if (error) throw error;
          if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
            this.go('signin', { text: 'That email already has a Floats ID. Sign in instead.' });
            return;
          }
          if (data.session) { await setUser(data.user); toast('Floats ID created. Welcome, ' + displayName() + '!'); return; }
          this.go('verify');
        } catch (ex) {
          btn.disabled = false; btn.textContent = 'Create my Floats ID';
          fail(friendlyAuthError(ex, 'Could not create your Floats ID.'));
        }
      };
    },

    v_verify(m) {
      return '<h2>Check your inbox</h2><p class="lead">We sent a code to <b>' + esc(m.data.email) + '</b>. Enter it to finish creating your Floats ID.</p>' + this.msgHtml(m) +
        '<form data-form novalidate><div class="f"><label for="fc">Verification code</label><input id="fc" class="code" inputmode="numeric" autocomplete="one-time-code" maxlength="8" placeholder="000000"></div>' +
        '<p class="err" data-err hidden></p><button class="btn block" type="submit">Verify and sign in</button></form>' +
        '<p class="center" style="margin-top:14px"><button class="link" data-resend>Resend code</button> &nbsp;·&nbsp; <button class="link" data-view="signup">Change email</button></p>';
    },
    w_verify(q, m) {
      const err = q('[data-err]');
      const fail = (t) => { err.textContent = t; err.hidden = false; };
      q('[data-resend]').onclick = async () => {
        try { const sb = await client(); const { error } = await sb.auth.resend({ type: 'signup', email: m.data.email }); if (error) throw error; this.go('verify', { ok: true, text: 'A new code is on its way.' }); }
        catch (ex) { fail(ex.message || 'Could not resend the code.'); }
      };
      q('[data-form]').onsubmit = async (e) => {
        e.preventDefault();
        const token = q('#fc').value.replace(/\D/g, '');
        if (token.length < 6) return fail('Enter the full code from your email.');
        const btn = q('button[type=submit]'); btn.disabled = true;
        try {
          const sb = await client();
          const { data, error } = await sb.auth.verifyOtp({ email: m.data.email, token, type: 'email' });
          if (error) throw error;
          if (!data.session) throw new Error('Email verified. Please sign in.');
          await setUser(data.user);
          toast('Floats ID created. Welcome, ' + displayName() + '!');
        } catch (ex) {
          btn.disabled = false;
          fail(/expired|invalid/i.test(ex.message || '') ? 'That code is wrong or has expired. Check it, or resend.' : ex.message);
        }
      };
    },

    v_account(m) {
      if (!user) return this.v_signin(m);
      const list = Achievements.list();
      const got = list.filter((a) => a.unlocked).length;
      const next = list.filter((a) => !a.unlocked).sort((a, b) => (b.progress / b.target) - (a.progress / a.target)).slice(0, 3);
      const av = profile && profile.avatar_url ? '<img alt="" src="' + esc(profile.avatar_url) + '">' : icon('mark');
      const item = (a) => {
        const pct = Math.round(a.progress / a.target * 100);
        return '<div class="a' + (a.unlocked ? ' got' : '') + '"><span class="ai">' + icon(a.unlocked ? 'trophy' : 'lock') + '</span><span class="at"><b>' + esc(a.title) + '</b><span>' + esc(a.description) + '</span>' +
          (!a.unlocked && a.target > 1 ? '<div class="bar"><i style="width:' + pct + '%"></i></div>' : '') + '</span>' +
          (!a.unlocked && a.target > 1 ? '<span class="pc">' + a.progress.toLocaleString() + '/' + a.target.toLocaleString() + '</span>' : '') + '</div>';
      };
      return '<div class="me"><span class="av">' + av + '</span><div><b>' + esc(displayName()) + '</b><span>' + esc(handle()) + '</span></div></div>' +
        '<div class="status"><i>' + icon('cloud') + '</i><span>' + esc(cfg.status || (cfg.title + ' saves to your Floats ID.')) + '</span></div>' +
        (list.length ? '<div class="sec"><b>Achievements</b><span>' + got + ' of ' + list.length + ' unlocked</span></div><div class="bar"><i style="width:' + Math.round(got / list.length * 100) + '%"></i></div>' +
          (next.length ? '<div class="ach"><div class="muted" style="margin-bottom:-2px">Up next</div>' + next.map(item).join('') + '</div>' : '<p class="ok" style="margin:12px 0 18px">Every achievement unlocked. Legendary.</p>') +
          (m.data.all ? '<div class="ach">' + list.map(item).join('') + '</div>' : '<p style="margin:-6px 0 18px"><button class="link" data-all>See all ' + list.length + ' achievements</button></p>') : '') +
        '<div class="foot"><button class="btn" data-launcher>Open launcher</button><button class="btn ghost" data-signout>Sign out</button>' +
        '<button class="link" data-view="privacy">Privacy &amp; data</button></div>';
    },
    w_account(q, m) {
      if (!user) { this.w_signin(q, m); return; }
      if (q('[data-all]')) q('[data-all]').onclick = () => { m.data.all = true; this.render(); };
      q('[data-signout]').onclick = async () => { await signOut(); this.finish('cancel'); };
    },

    /* --- privacy & data ------------------------------------------- */
    v_privacy(m) {
      const on = Consent.analytics(), gpc = Consent.gpc();
      return '<h2>Privacy &amp; data</h2><p class="lead">What Floats keeps about you, and your choices.</p>' + this.msgHtml(m) +
        '<div class="opt"><div><b>Play statistics</b><span>' + (gpc
          ? 'Off: your browser sends a Global Privacy Control signal, so Floats doesn\'t count your visits.'
          : 'Count visits and play time on this device to help improve the games. Turning it off deletes what was recorded for this device.') +
        '</span></div><button class="sw" role="switch" aria-label="Play statistics" aria-checked="' + on + '" data-stats' + (gpc ? ' disabled' : '') + '></button></div>' +
        '<div class="opt"><div><b>Sign-in and saves</b><span>Always on. Floats keeps you signed in and stores game progress in this browser so the games work.</span></div></div>' +
        (user
          ? '<div class="sec" style="margin-top:16px"><b>Your Floats ID</b><span>' + esc(handle()) + '</span></div>' +
            '<div class="stack"><button class="btn alt block" data-export><i>' + icon('down') + '</i>Download my data</button>' +
            '<button class="btn ghost danger block" data-view="delete"><i>' + icon('trash') + '</i>Delete my Floats ID</button></div>'
          : '<p class="muted" style="margin-top:12px">Playing as a guest: your progress stays in this browser. Clearing your browser\'s site data removes it.</p>') +
        '<p class="muted" style="margin-top:14px">Questions, or want something corrected? ' + '<a class="link" href="' + esc(LEGAL.contact) + '" target="_blank" rel="noopener">contact Floats</a>' + '.</p>' +
        '<p class="legal"><a href="' + esc(LEGAL.privacy) + '" target="_blank" rel="noopener">Privacy Policy</a> · <a href="' + esc(LEGAL.terms) + '" target="_blank" rel="noopener">Terms of Service</a></p>';
    },
    w_privacy(q) {
      const sw = q('[data-stats]');
      if (sw) sw.onclick = () => {
        const next = !Consent.analytics();
        Consent.set(next);
        this.go('privacy', { ok: true, text: next ? 'Play statistics are on for this device.' : 'Play statistics are off, and what was recorded for this device is being deleted.' });
      };
      const ex = q('[data-export]');
      if (ex) ex.onclick = async () => {
        ex.disabled = true;
        try {
          const sb = await client();
          const { data, error } = await sb.rpc('export_my_data');
          if (error) throw error;
          const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = 'floats-id-' + (profile ? profile.username + '-' + profile.tag : 'data') + '.json';
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(a.href), 4000);
          this.go('privacy', { ok: true, text: 'Your data was downloaded as a JSON file.' });
        } catch (e2) {
          this.go('privacy', { text: 'Could not download your data right now. Try again, or contact Floats (see the Privacy Policy).' });
        }
      };
    },

    v_delete(m) {
      if (!user) return this.v_privacy(m);
      return '<h2>Delete your Floats ID</h2><p class="lead">This permanently deletes <b>' + esc(handle()) + '</b>: your account, profile, cloud saves, achievements and play history. It can\'t be undone.</p>' +
        '<p class="muted" style="margin:-6px 0 16px">Progress saved in this browser stays on this device until you clear it. You can download your data first in Privacy &amp; data.</p>' +
        '<form data-form novalidate><div class="f"><label for="fd">Type DELETE to confirm</label><input id="fd" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="DELETE"></div>' +
        '<p class="err" data-err hidden></p><button class="btn danger block" type="submit">Delete forever</button></form>' +
        '<p class="center" style="margin-top:14px"><button class="link" data-view="privacy">Keep my Floats ID</button></p>';
    },
    w_delete(q) {
      if (!user) { this.w_privacy(q); return; }
      const err = q('[data-err]');
      const fail = (t) => { err.textContent = t; err.hidden = false; };
      q('[data-form]').onsubmit = async (e) => {
        e.preventDefault();
        if (q('#fd').value.trim().toUpperCase() !== 'DELETE') return fail('Type DELETE to confirm.');
        const btn = q('button[type=submit]'); btn.disabled = true; btn.textContent = 'Deleting…';
        try {
          const sb = await client();
          const { error } = await sb.rpc('delete_my_account', { p_confirm: 'DELETE' });
          if (error) throw error;
          const uid = user && user.id;
          try { localStorage.removeItem('floats.terms.' + uid); localStorage.removeItem('floats.visitor'); } catch (x) { /* ignore */ }
          try { await sb.auth.signOut({ scope: 'local' }); } catch (x) { /* the account is gone already */ }
          await setUser(null);
          if (this.modal) { this.modal.view = 'deleted'; this.render(); }
          try { window.dispatchEvent(new CustomEvent('floats:deleted')); } catch (x) { /* ignore */ }
        } catch (ex) {
          btn.disabled = false; btn.textContent = 'Delete forever';
          const why = String((ex && (ex.message || ex.code)) || '');
          fail(/could not find|does not exist|PGRST202|404/i.test(why)
            ? 'Deleting from here isn\'t switched on yet. Contact Floats from your account\'s email address (see the Privacy Policy) and your Floats ID will be deleted within 30 days.'
            : 'Could not delete your Floats ID right now. Try again, or contact Floats (see the Privacy Policy).');
        }
      };
    },
    v_deleted() {
      return '<h2>Floats ID deleted</h2><p class="lead">Your account and everything stored with it on Floats\' servers is gone. Thanks for playing.</p>' +
        '<button class="btn block" data-done>Done</button>';
    },
    w_deleted(q) { q('[data-done]').onclick = () => this.finish('cancel'); },

    /* --- terms: players who signed up before they existed ---------- */
    v_terms(m) {
      return '<h2>Terms &amp; privacy</h2><p class="lead">Floats now has Terms of Service and a Privacy Policy. Please read them and agree to keep using your Floats ID' +
        (user ? ' <b>' + esc(handle()) + '</b>' : '') + '.</p>' +
        '<form data-form novalidate>' + this.ageFields(m.data) + '<p class="err" data-err hidden></p><button class="btn block" type="submit">Agree and continue</button></form>' +
        '<p class="center" style="margin-top:14px"><button class="link" data-out>Sign out instead</button></p>';
    },
    w_terms(q, m) {
      const err = q('[data-err]');
      const fail = (t) => { err.textContent = t; err.hidden = false; };
      this.wireAge(q, m.data);
      q('[data-out]').onclick = async () => {
        try { const sb = await client(); await sb.auth.signOut(); } catch (x) { /* ignore */ }
        await setUser(null);
        this.finish('signed-out');
      };
      q('[data-form]').onsubmit = async (e) => {
        e.preventDefault();
        const a = this.checkAge(q);
        if (a.error) {
          if (q('#fa').value === 'child') return fail('Floats IDs are for players 13 and older. Please sign out; you can keep playing as a guest. To have this account deleted, contact Floats (see the Privacy Policy).');
          return fail(a.error);
        }
        const btn = q('button[type=submit]'); btn.disabled = true;
        try { await Legal.accept(a.group); this.finish('agreed'); toast('Thanks! You\'re all set.'); }
        catch (ex) { btn.disabled = false; fail('Could not save that right now. Try again in a moment.'); }
      };
    },

    async google() {
      if (!(await googleEnabled())) { toast('Google sign-in is not available yet. Use your email instead.'); return; }
      try {
        const sb = await client();
        const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.href.split('#')[0] } });
        if (error) throw error;
      } catch (ex) { toast(ex.message || 'Google sign-in failed.'); }
    },

    achievementToast(a) {
      this.mount();
      const t = document.createElement('div'); t.className = 'toast cut';
      t.innerHTML = '<span class="ti">' + icon('trophy') + '</span><div><small>Achievement unlocked</small><b>' + esc(a.title) + '</b><span>' + esc(a.description || '') + '</span></div>';
      this.pushToast(t, 5000);
    },
    pushToast(t, ms) {
      this.toasts.append(t);
      while (this.toasts.children.length > 3) this.toasts.firstChild.remove();
      setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 320); }, ms);
    }
  };

  function toast(text) {
    UI.mount();
    const t = document.createElement('div'); t.className = 'toast plain cut';
    t.innerHTML = '<span class="ti">' + icon('mark') + '</span><div>' + esc(text) + '</div>';
    UI.pushToast(t, 3200);
  }

  /* ------------------------------------------------------------------ */
  /* Public API                                                          */
  /* ------------------------------------------------------------------ */
  function openAccount() {
    return new Promise((resolve) => UI.open(user ? 'account' : 'signin', 'account', resolve));
  }

  /** Ask before play: resolves 'signed-in', 'guest' or 'cancel'. Resolves at once when already signed in. */
  async function ask(opts) {
    await Promise.race([ready, new Promise((r) => setTimeout(r, 2500))]);
    if (user) return 'signed-in';
    return new Promise((resolve) => UI.open('ask', 'ask', resolve, Object.assign({}, opts || {})));
  }

  function init(opts) {
    Object.assign(cfg, opts || {});
    cfg.catalog = (cfg.catalog || []).map((a) => Object.assign({ target: 1, description: '' }, a));
    const boot = () => {
      UI.mount();
      if (cfg.corner) UI.cornerOn = true;
      UI.refresh();
      if (inited) return;
      inited = true;
      if (cfg.track && cfg.game) Tracker.start(cfg.game);
      client().then(async (sb) => {
        sb.auth.onAuthStateChange((_event, session) => {
          // Never await Supabase calls inside this callback (it can deadlock the client).
          setTimeout(() => { setUser(session && session.user); }, 0);
        });
        const { data } = await sb.auth.getSession();
        await setUser(data.session && data.session.user);
      }).catch((e) => console.warn('[Floats]', e.message)).finally(() => {
        readyResolve();
        if (cfg.prompt && !user) setTimeout(() => { UI.showNudge(); }, typeof cfg.prompt === 'number' ? cfg.prompt : 1400);
      });
    };
    if (document.body) boot(); else document.addEventListener('DOMContentLoaded', boot, { once: true });
    return window.Floats;
  }

  window.Floats = {
    version: '1.2.0',
    LAUNCHER_URL,
    init,
    ready,
    client,
    get user() { return user; },
    get profile() { return profile; },
    get signedIn() { return !!user; },
    displayName,
    onAuth(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    openAccount,
    ask,
    signOut,
    showCorner(on) {
      UI.cornerOn = !!on && !!cfg.corner;
      if (!on) { if (UI.nudgeEl) UI.pendingNudge = true; UI.hideNudge(); }
      UI.refresh();
      if (UI.cornerOn && UI.pendingNudge) UI.showNudge();
    },
    nudge() { UI.showNudge(); },
    setStatus(text) { cfg.status = text; UI.refresh(); },
    toast,
    achievements: {
      update: (v, o) => Achievements.update(v, o),
      list: () => Achievements.list(),
      sync: () => Achievements.push()
    },
    cloud: Cloud,
    track: { start: (game) => Tracker.start(game) },
    privacy: {
      open: async (view) => {
        await adoptSession();
        return new Promise((resolve) => UI.open(view === 'delete' && user ? 'delete' : 'privacy', 'privacy', resolve));
      },
      get analytics() { return Consent.analytics(); },
      get decided() { return Consent.decided(); },
      setAnalytics: (on) => Consent.set(!!on),
      banner: () => UI.showConsent()
    },
    legal: Object.assign({ version: TERMS_VERSION, ensure: () => Legal.ensure() }, LEGAL)
  };
})();

(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);

  // ---------- state (memory only: a page reload always returns to the login screen) ----------
  let token = null;
  let account = null;
  let currentScreen = 'login';

  const SCREENS = ['login', 'register', 'menu', 'account', 'leaderboard', 'computer', 'pvp', 'inventory', 'store'];
  const AUTH_SCREENS = ['login', 'register'];

  // ---------- server calls ----------
  async function api(path, { method = 'GET', body } = {}) {
    let res;
    try {
      res = await fetch(path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        cache: 'no-store',
      });
    } catch {
      throw { network: true, message: 'Cannot reach the server. Check your connection and try again.' };
    }
    let data = {};
    try { data = await res.json(); } catch { /* empty body */ }
    if (!res.ok) throw { status: res.status, message: data.error || 'Something went wrong.' };
    return data;
  }

  // If the server says our session is gone while we are inside the app, return to login.
  function handleApiError(err) {
    if (err.status === 401 && !AUTH_SCREENS.includes(currentScreen)) {
      alert('Your session has ended. Please log in again.');
      endSession();
      return;
    }
    alert(err.message || 'Something went wrong.');
  }

  // ---------- screen switching ----------
  function show(name, opts = {}) {
    if (currentScreen === 'computer' && name !== 'computer' && window.UnoGame) window.UnoGame.exit();
    if (currentScreen === 'pvp' && name !== 'pvp' && window.UnoPvp) window.UnoPvp.leaveLobby();
    SCREENS.forEach((s) => { $(`#screen-${s}`).hidden = s !== name; });
    currentScreen = name;
    // Menu/Logout bar exists everywhere except Login and Create Account
    $('#topbar').hidden = AUTH_SCREENS.includes(name);
    window.scrollTo(0, 0);

    if (name === 'account') loadAccount();
    if (name === 'leaderboard') loadLeaderboard();
    if (name === 'register') loadCardBacks();
    if (name === 'computer' && !opts.skipEnter && window.UnoGame) window.UnoGame.enter(); // a Live battle starts its own game
    if (name === 'pvp' && window.UnoPvp) window.UnoPvp.openLobby();
    if (name === 'store' && window.UnoShop) window.UnoShop.openStore();
    if (name === 'inventory' && window.UnoShop) window.UnoShop.openInventory();
    const heading = $(`#screen-${name} h1`);
    if (heading) { heading.setAttribute('tabindex', '-1'); heading.focus({ preventScroll: true }); }
  }

  // ---------- remember username (browser-only, survives reloads) ----------
  const LS_REMEMBER = 'uno_remember';
  const LS_USER = 'uno_username';

  function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
  function safeSet(k, v) { try { localStorage.setItem(k, v); } catch { /* storage blocked */ } }
  function safeDel(k) { try { localStorage.removeItem(k); } catch { /* storage blocked */ } }

  function rememberOn() { return safeGet(LS_REMEMBER) === 'true'; }

  // Saves checkbox state always; saves the username only while the box is ticked.
  function persistRemember() {
    const on = $('#remember').checked;
    safeSet(LS_REMEMBER, String(on));
    if (on) safeSet(LS_USER, $('#login-username').value);
    else safeDel(LS_USER);
  }

  // Fills the login form from storage. Password is ALWAYS empty.
  function resetLoginForm() {
    const on = rememberOn();
    $('#remember').checked = on;
    $('#login-username').value = on ? safeGet(LS_USER) || '' : '';
    $('#login-password').value = '';
  }

  function showLogin() {
    resetLoginForm();
    show('login');
    ($('#login-username').value ? $('#login-password') : $('#login-username')).focus();
  }

  // ---------- equipped cosmetics ----------
  // Table background, card face style and avatar are applied from account.equipped.
  function applyCosmetics() {
    const eq = account && account.equipped ? account.equipped : {};
    document.body.dataset.face = eq.cardFace || '';
    $('#table').dataset.table = eq.tableBackground || '';
    $('#topbar-avatar').textContent = (account && account.avatarGlyph) || '';
  }

  // merge fresh account data from the server (after buying, equipping, using items)
  function updateAccount(partial) {
    if (!account) return;
    Object.assign(account, partial);
    applyCosmetics();
  }

  // ---------- card backs ----------
  function cardBackEl(id) {
    const d = document.createElement('div');
    d.className = 'cardback';
    d.dataset.back = id;
    return d;
  }

  const BACK_NAMES = {
    'classic-red': 'Classic Red', 'ocean-blue': 'Ocean Blue', 'forest-green': 'Forest Green',
    'sunny-yellow': 'Sunny Yellow', 'midnight-stars': 'Midnight Stars',
    'candy-stripes': 'Candy Stripes', 'gold-royale': 'Gold Royale',
  };

  async function loadCardBacks() {
    const box = $('#back-options');
    if (box.childElementCount) return; // already loaded
    try {
      const { cardBacks } = await api('/api/card-backs');
      cardBacks.forEach((cb, i) => {
        const label = document.createElement('label');
        label.className = 'back-opt';
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'cardBack';
        input.value = cb.id;
        if (i === 0) input.checked = true; // a design is always selected
        label.append(input, cardBackEl(cb.id), document.createTextNode(cb.name));
        box.append(label);
      });
    } catch (err) {
      alert(err.message);
    }
  }

  // ---------- leaving a game ----------
  // A running game registers a guard here. It asks "really forfeit?" and, if yes,
  // records the forfeit. Menu, Logout and every other way out go through it.
  let leaveGuard = null;
  async function canLeave() {
    return leaveGuard ? await leaveGuard() : true;
  }

  // ---------- login / logout / create ----------
  async function doLogin(e) {
    e.preventDefault();
    const username = $('#login-username').value.trim();
    const password = $('#login-password').value;
    persistRemember(); // stored whenever Log in is clicked, success or not

    if (!username || !password) { alert('Please enter both a username and a password.'); return; }

    const btn = $('#btn-login');
    btn.disabled = true;
    try {
      const data = await api('/api/login', { method: 'POST', body: { username, password } });
      startSession(data);
    } catch (err) {
      alert(err.status === 401 ? 'Incorrect username or password.' : err.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function doRegister(e) {
    e.preventDefault();
    const username = $('#reg-username').value.trim();
    const password = $('#reg-password').value;
    const picked = document.querySelector('input[name="cardBack"]:checked');

    if (!username || !password || !picked) {
      alert('Please enter a username, a password, and choose a card back.');
      return;
    }
    const btn = $('#btn-create');
    btn.disabled = true;
    try {
      const data = await api('/api/register', { method: 'POST', body: { username, password, cardBack: picked.value } });
      $('#reg-username').value = '';
      $('#reg-password').value = '';
      startSession(data);
    } catch (err) {
      alert(err.message);
    } finally {
      btn.disabled = false;
    }
  }

  function startSession(data) {
    token = data.token;
    account = data.account;
    $('#login-password').value = '';
    $('#topbar-user').textContent = account.username;
    applyCosmetics();
    show('menu');
  }

  // Clears everything private from memory and the page
  function endSession() {
    if (window.UnoGame) window.UnoGame.exit();
    if (window.UnoPvp) window.UnoPvp.close();
    token = null;
    account = null;
    applyCosmetics(); // back to the plain look for the login screen
    if (window.UnoShop) window.UnoShop.clear();
    $('#topbar-user').textContent = '';
    ['acct-username', 'acct-wins', 'acct-modes', 'acct-losses', 'acct-rank', 'acct-currency', 'acct-back-name']
      .forEach((id) => { $(`#${id}`).textContent = ''; });
    $('#acct-back').replaceChildren();
    $('#lb-body').replaceChildren();
    $('#lb-mode').textContent = '';
    $('#lb-status').textContent = '';
    showLogin();
  }

  async function doLogout() {
    const btn = $('#btn-logout');
    btn.disabled = true;
    try {
      await api('/api/logout', { method: 'POST' }); // server saves account data first
      endSession();
    } catch (err) {
      if (err.status === 401) { endSession(); return; } // session already gone: nothing left to save
      alert('Logout did not complete because your account data could not be saved.\n' +
            'You are still logged in. Check your connection and try again.');
    } finally {
      btn.disabled = false;
    }
  }

  // ---------- account details ----------
  async function loadAccount() {
    ['acct-wins', 'acct-modes', 'acct-losses', 'acct-rank', 'acct-currency'].forEach((id) => { $(`#${id}`).textContent = '\u2026'; });
    try {
      const { account: a } = await api('/api/me');
      account = a;
      $('#acct-username').textContent = (a.avatarGlyph ? `${a.avatarGlyph} ` : '') + a.username;
      applyCosmetics();
      $('#acct-wins').textContent = a.wins;
      $('#acct-modes').textContent = `${a.cpuWins} vs computer, ${a.pvpWins} live`;
      $('#acct-losses').textContent = a.losses;
      $('#acct-rank').textContent = a.rank ? `#${a.rank} of ${a.totalPlayers}` : 'Unranked';
      $('#acct-currency').textContent = `${a.currency} coins`;
      $('#acct-back').replaceChildren(cardBackEl(a.equipped.cardBack));
      $('#acct-back-name').textContent = BACK_NAMES[a.equipped.cardBack] || a.equipped.cardBack;
    } catch (err) {
      handleApiError(err);
    }
  }

  // ---------- leaderboard ----------
  async function loadLeaderboard() {
    const status = $('#lb-status');
    status.textContent = 'Loading\u2026';
    try {
      const data = await api('/api/leaderboard');
      $('#lb-mode').textContent = `Ranked by: ${data.mode}`;
      const body = $('#lb-body');
      body.replaceChildren();
      data.leaderboard.forEach((row) => {
        const tr = document.createElement('tr');
        if (account && row.username.toLowerCase() === account.username.toLowerCase()) tr.className = 'me';
        [row.rank, row.username, row.wins].forEach((v) => {
          const td = document.createElement('td');
          td.textContent = v;
          tr.append(td);
        });
        body.append(tr);
      });
      status.textContent = data.leaderboard.length ? '' : 'No players yet.';
    } catch (err) {
      status.textContent = '';
      handleApiError(err);
    }
  }

  // ---------- wiring ----------
  function init() {
    // Login
    $('#login-form').addEventListener('submit', doLogin);
    $('#btn-to-register').addEventListener('click', () => show('register'));
    $('#remember').addEventListener('change', persistRemember);
    $('#login-username').addEventListener('input', () => { if ($('#remember').checked) persistRemember(); });

    // Create account
    $('#register-form').addEventListener('submit', doRegister);
    $('#btn-to-login').addEventListener('click', showLogin);

    // Universal bar
    $('#btn-menu').addEventListener('click', async () => { if (await canLeave()) show('menu'); });
    $('#btn-logout').addEventListener('click', async () => { if (await canLeave()) doLogout(); });

    // Any element with data-go navigates (menu tiles, "back to menu" buttons)
    document.addEventListener('click', async (e) => {
      const el = e.target.closest('[data-go]');
      if (el && token && (await canLeave())) show(el.dataset.go);
    });
    $('#btn-lb-refresh').addEventListener('click', loadLeaderboard);

    // what game.js needs from the app shell
    window.UnoApp = {
      api,
      handleApiError,
      show,
      getAccount: () => account,
      getToken: () => token,
      updateAccount,
      setLeaveGuard: (fn) => { leaveGuard = fn; },
    };

    showLogin(); // startup always lands on login
  }

  init();
})();

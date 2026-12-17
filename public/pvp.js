(() => {
  'use strict';
  // Live battle connection. This file owns the WebSocket and the lobby screen;
  // game.js draws the table and calls back into here to send moves.
  //
  // Losing the connection is NOT a forfeit: we keep trying to reconnect, and the
  // server holds the game for a short while. Leaving on purpose is handled in
  // game.js (it sends "leave").

  const $ = (s) => document.querySelector(s);
  const App = window.UnoApp;

  const HB_MS = 3000; // how often we say "still here"
  const DEAD_MS = 8000; // silence from the server for this long = connection lost
  const RETRY_MS = 2000;

  let ws = null;
  let wanted = false; // the lobby or a game is open, so we want a connection
  let ready = false; // logged in over the socket
  let lost = false; // connection currently lost
  let queued = false;
  let inGame = false;
  let lastMsg = 0;
  let hbTimer = null;
  let watchTimer = null;
  let retryTimer = null;

  const game = () => window.UnoGame;

  // ---------------------------------------------------------------- socket
  function url() {
    return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  }

  function send(msg) {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }

  function open() {
    if (ws || !wanted) return;
    clearTimeout(retryTimer);
    let sock;
    try {
      sock = new WebSocket(url());
    } catch {
      scheduleRetry();
      return;
    }
    ws = sock;
    lastMsg = Date.now();
    sock.onopen = () => {
      if (ws !== sock) return;
      lastMsg = Date.now();
      sock.send(JSON.stringify({ type: 'auth', token: App.getToken() }));
    };
    sock.onmessage = (e) => {
      if (ws !== sock) return;
      lastMsg = Date.now();
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      onMessage(m);
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      connectionLost();
    };
    sock.onerror = () => {};
  }

  function dropSocket() {
    const s = ws;
    ws = null;
    ready = false;
    if (s) { try { s.close(); } catch { /* already closed */ } }
  }

  function scheduleRetry() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { if (wanted && !ws) open(); }, RETRY_MS);
  }

  function startTimers() {
    stopTimers();
    hbTimer = setInterval(() => { if (ready) send({ type: 'hb' }); }, HB_MS);
    watchTimer = setInterval(() => {
      if (ws && Date.now() - lastMsg > DEAD_MS) { dropSocket(); connectionLost(); }
    }, 2000);
  }
  function stopTimers() {
    clearInterval(hbTimer);
    clearInterval(watchTimer);
    clearTimeout(retryTimer);
  }

  // The connection dropped (wifi off, server restart...). Not a forfeit: keep trying.
  function connectionLost() {
    if (!wanted) return;
    ready = false;
    queued = false;
    lost = true;
    if (inGame) game().pvpConnection(false);
    showLobby();
    scheduleRetry();
  }

  window.addEventListener('offline', () => {
    if (!wanted) return;
    dropSocket();
    connectionLost();
  });
  window.addEventListener('online', () => {
    if (wanted && !ws) { clearTimeout(retryTimer); open(); }
  });

  // ---------------------------------------------------------------- messages from the server
  function onMessage(m) {
    switch (m.type) {
      case 'hb':
        break;
      case 'authed':
        lost = false;
        ready = true;
        queued = m.state === 'queued';
        if (inGame) {
          // we expected a game but the server has none (it was cancelled, or the server restarted)
          inGame = false;
          game().pvpOver({ result: { void: true, won: false, lost: false, coins: 0,
            message: 'That game is no longer available. No win or loss was recorded.' } });
        }
        showLobby();
        break;
      case 'queued':
        queued = true;
        showLobby();
        break;
      case 'idle':
        queued = false;
        showLobby();
        break;
      case 'start':
        lost = false;
        ready = true;
        queued = false;
        if (inGame && game().pvpActive()) {
          game().pvpResume(m); // we were already at the table: just catch up
        } else {
          inGame = true;
          App.show('computer', { skipEnter: true });
          game().enterPvp(m);
        }
        break;
      case 'update':
        game().pvpUpdate(m);
        break;
      case 'opponent':
        game().pvpOpponent(m);
        break;
      case 'over':
        inGame = false;
        game().pvpOver(m);
        break;
      case 'replaced':
        wanted = false;
        stopTimers();
        dropSocket();
        alert('Your account was opened on another device, so this connection was closed.');
        if (inGame) game().pvpOver({ result: { void: true, message: 'Your account was opened on another device.' } });
        else App.show('menu');
        inGame = false;
        break;
      case 'error':
        if (m.fatal) {
          wanted = false;
          stopTimers();
          dropSocket();
          alert(m.error);
          App.show('menu');
        } else if (inGame) {
          game().pvpError(m.error);
        } else {
          $('#pvp-status').textContent = m.error;
          alert(m.error);
          showLobby();
        }
        break;
      default:
        break;
    }
  }

  // ---------------------------------------------------------------- lobby screen
  function showLobby() {
    const status = $('#pvp-status');
    const q = $('#btn-queue');
    const u = $('#btn-unqueue');
    if (lost) {
      status.textContent = 'Connection lost. Trying to reconnect\u2026';
      q.hidden = false; q.disabled = true; u.hidden = true;
    } else if (!ready) {
      status.textContent = 'Connecting\u2026';
      q.hidden = false; q.disabled = true; u.hidden = true;
    } else if (queued) {
      status.textContent = 'Searching for an opponent\u2026 you will be matched with the next player who joins.';
      q.hidden = true; u.hidden = false;
    } else {
      status.textContent = 'Ready when you are. Find a match to play another player.';
      q.hidden = false; q.disabled = false; u.hidden = true;
    }
  }

  function openLobby() {
    wanted = true;
    ready = false;
    lost = false;
    queued = false;
    inGame = false;
    showLobby();
    startTimers();
    open();
  }

  // Called when the player leaves the lobby screen. If a match just started, keep going.
  function leaveLobby() {
    if (inGame) return;
    close();
  }

  // Closes the connection on purpose (back to the menu, logout)
  function close() {
    if (queued) send({ type: 'unqueue' });
    wanted = false;
    ready = false;
    lost = false;
    queued = false;
    inGame = false;
    stopTimers();
    dropSocket();
  }

  function init() {
    $('#btn-queue').addEventListener('click', () => {
      if (!ready) return;
      $('#btn-queue').disabled = true;
      send({ type: 'queue' });
    });
    $('#btn-unqueue').addEventListener('click', () => send({ type: 'unqueue' }));
  }

  window.UnoPvp = {
    openLobby,
    leaveLobby,
    close,
    send,
    isConnected: () => !!ws && ws.readyState === 1 && ready && !lost,
  };
  init();
})();

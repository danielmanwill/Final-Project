(() => {
  'use strict';
  // Computer Battle screen. The SERVER runs the game; this file draws it,
  // sends your clicks, and animates the "events" the server reports back.

  const $ = (s) => document.querySelector(s);
  const App = window.UnoApp;

  const SYMBOL = { skip: '\u2298', reverse: '\u21C4', draw2: '+2', wild: '\u2605', wild4: '+4' };
  const COLOR_ORDER = { red: 0, yellow: 1, green: 2, blue: 3, wild: 4 };
  const BOT_DELAY = 1500; // pause before the computer moves: your window to press Uno
  const CARD_W = 76;
  const CARD_H = 112;

  let gen = 0; // bumped on enter/exit so stale async work stops
  let active = false;
  let view = null; // latest view from the server (the truth)
  let display = null; // what is drawn right now (differs from view mid-animation)
  let busy = false; // true while waiting on the server or animating
  let botTimer = null;
  let flashTimer = null;
  let queue = Promise.resolve(); // actions run strictly one at a time, in order
  let pendingWildId = null;

  // which kind of game this table is showing
  let mode = 'computer'; // 'computer' | 'pvp'
  let myIdx = 0; // my seat (the server tells us in a Live battle)
  let oppIdx = 1;
  let oppName = 'Computer';
  let oppGlyph = '';
  let ended = false; // the game is finished (result shown)
  let paused = false; // Live battle: the opponent lost connection
  let connLost = false; // Live battle: OUR connection is down
  let leaving = false; // Live battle: we told the server we are leaving and wait for its answer
  let leaveResolve = null;
  let countdownTimer = null;
  const oppWho = () => (mode === 'pvp' ? oppName : 'The computer');
  const frozen = () => paused || connLost;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // single-use store items, counts come from the account
  const itemCount = (k) => {
    const a = App.getAccount();
    return (a && a.inventory && a.inventory.items[k]) || 0;
  };
  function setItems(items) {
    const a = App.getAccount();
    if (a && a.inventory && items) a.inventory.items = items;
  }

  // ---------------------------------------------------------------- cards
  const symbolOf = (c) => SYMBOL[c.value] || c.value;
  function cardName(c) {
    const names = { skip: 'skip', reverse: 'reverse', draw2: 'draw two', wild: 'wild', wild4: 'wild draw four' };
    const v = names[c.value] || c.value;
    return c.color === 'wild' ? v : `${c.color} ${v}`;
  }

  function faceEl(card, tag = 'button') {
    const el = document.createElement(tag);
    if (tag === 'button') el.type = 'button';
    el.className = `card c-${card.color}`;
    el.dataset.id = card.id;
    const t = symbolOf(card);
    el.innerHTML = `<i class="corner tl">${t}</i><b class="mid">${t}</b><i class="corner br">${t}</i>`;
    el.setAttribute('aria-label', cardName(card));
    return el;
  }

  // face-down card in the player's chosen card back design
  function backEl() {
    const d = document.createElement('div');
    d.className = 'cardback';
    const acct = App.getAccount();
    d.dataset.back = acct && acct.equipped ? acct.equipped.cardBack : 'classic-red';
    return d;
  }

  function sortedHand() {
    return display.myHand.slice().sort(
      (a, b) =>
        COLOR_ORDER[a.color] - COLOR_ORDER[b.color] ||
        String(a.value).localeCompare(String(b.value), undefined, { numeric: true })
    );
  }

  // ---------------------------------------------------------------- drawing the table
  const canAct = () => !busy && !frozen() && view && !view.over && view.current === myIdx;

  function renderHands() {
    const playable = new Set(canAct() ? view.playable : []);
    const mine = $('#my-hand');
    mine.replaceChildren();
    for (const c of sortedHand()) {
      const el = faceEl(c);
      if (playable.has(c.id)) el.classList.add('playable');
      else el.disabled = true;
      mine.append(el);
    }
    $('#my-count').textContent = display.myHand.length;

    const opp = $('#opp-hand');
    opp.replaceChildren();
    for (let i = 0; i < display.oppCount; i++) opp.append(backEl());
    $('#opp-count').textContent = display.oppCount;
    $('#opp-uno').hidden = display.oppCount !== 1;
  }

  function renderCenter() {
    $('#draw-count').textContent = display.drawCount;
    const dp = $('#draw-pile');
    const can = canAct() && view.canDraw;
    dp.classList.toggle('can-draw', !!can);
    dp.disabled = !can;

    const disc = $('#discard-pile');
    disc.replaceChildren();
    if (display.top) disc.append(faceEl(display.top, 'div'));

    $('#color-dot').dataset.color = display.color || '';
    $('#color-dot').title = display.color ? `Current colour: ${display.color}` : '';
    $('#direction').textContent = display.direction === 1 ? '\u21BB' : '\u21BA';
  }

  function renderControls() {
    const off = busy || frozen();
    $('#btn-uno').disabled = off || !view || !view.canCallUno;
    $('#btn-catch').disabled = off || !view || view.catchable === null;
    $('#btn-keep').disabled = off || !view || !view.canKeep;
    $('#btn-peek').textContent = `Peek (${itemCount('peek')})`;
    $('#btn-redraw').textContent = `Redraw (${itemCount('redraw')})`;
    $('#btn-peek').disabled = off || !view || view.over || itemCount('peek') < 1;
    $('#btn-redraw').disabled = off || !view || !view.canRedraw || itemCount('redraw') < 1;
  }

  function statusFor(v) {
    if (!v || v.over || ended) return '';
    let t;
    if (v.current !== myIdx) {
      t = mode === 'pvp' ? `Waiting for ${oppName}\u2026` : 'Computer is thinking\u2026';
    } else if (v.canKeep) {
      t = 'You drew a card you can play. Play it, or keep it.';
    } else if (v.canDraw) {
      t = 'You have nothing to play. Click the draw pile.';
    } else {
      t = 'Your turn: play a glowing card.';
      if (v.hand.length === 2 && !v.players[myIdx].saidUno) t += ' Press Uno! first.';
    }
    if (v.catchable !== null) t += ` ${oppWho()} has one card and did not say Uno. Catch them!`;
    return t;
  }

  function setStatus(text) { $('#game-status').textContent = text; }

  function renderAll() {
    if (!display) return;
    renderHands();
    renderCenter();
    renderControls();
    $('#table').classList.toggle('frozen', frozen());
  }

  function flash(msg, ms = 1500) {
    const el = $('#game-flash');
    el.textContent = msg;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { el.textContent = ''; }, ms);
  }

  function banner(big, small) {
    const b = $('#uno-banner');
    b.innerHTML = '';
    b.append(document.createTextNode(big));
    if (small) { const s = document.createElement('small'); s.textContent = small; b.append(s); }
    b.hidden = false;
    b.classList.remove('pop');
    void b.offsetWidth; // restart the animation
    b.classList.add('pop');
    setTimeout(() => { b.hidden = true; b.classList.remove('pop'); }, 1150);
  }

  const fromView = (v) => ({
    myHand: v.hand.slice(),
    oppCount: v.players[1 - v.you].handCount,
    drawCount: v.drawCount,
    top: v.top,
    color: v.currentColor,
    direction: v.direction,
  });

  // ---------------------------------------------------------------- animations
  // A card-sized box centred on an element
  function slot(el) {
    const r = el.getBoundingClientRect();
    return { left: r.left + r.width / 2 - CARD_W / 2, top: r.top + r.height / 2 - CARD_H / 2 };
  }

  // Slides a card element across the screen from one spot to another
  function fly(el, from, to, ms = 400) {
    el.classList.add('flying');
    el.style.width = `${CARD_W}px`;
    el.style.height = `${CARD_H}px`;
    el.style.left = `${from.left}px`;
    el.style.top = `${from.top}px`;
    document.body.appendChild(el);
    const dx = to.left - from.left;
    const dy = to.top - from.top;
    const tilt = dx >= 0 ? 8 : -8;
    const anim = el.animate(
      [{ transform: 'translate(0,0) rotate(0deg)' }, { transform: `translate(${dx}px,${dy}px) rotate(${tilt}deg)` }],
      { duration: ms, easing: 'ease-in-out', fill: 'forwards' }
    );
    return anim.finished.catch(() => {}).then(() => el.remove());
  }

  // 1) a card slides from your hand to the discard pile
  async function playMine(card) {
    const el = $('#my-hand').querySelector(`[data-id="${card.id}"]`);
    const from = slot(el || $('#my-hand'));
    if (el) el.style.visibility = 'hidden';
    await fly(faceEl(card, 'div'), from, slot($('#discard-pile')), 420);
    if (!display) return;
    display.myHand = display.myHand.filter((c) => c.id !== card.id);
    display.top = card;
    if (card.color !== 'wild') display.color = card.color;
    renderHands();
    renderCenter();
  }

  // same slide, from the computer's hand
  async function playOpp(card) {
    const last = $('#opp-hand').lastElementChild;
    const from = slot(last || $('#opp-hand'));
    if (last) last.style.visibility = 'hidden';
    await fly(faceEl(card, 'div'), from, slot($('#discard-pile')), 420);
    if (!display) return;
    display.oppCount = Math.max(0, display.oppCount - 1);
    display.top = card;
    if (card.color !== 'wild') display.color = card.color;
    renderHands();
    renderCenter();
  }

  // 2) cards slide from the draw pile into a hand
  async function animateDraw(e) {
    const mine = e.player === myIdx;
    for (let i = 0; i < e.count; i++) {
      await fly(backEl(), slot($('#draw-pile')), slot(mine ? $('#my-hand') : $('#opp-hand')), 340);
      if (!display) return;
      display.drawCount = Math.max(0, display.drawCount - 1);
      if (mine) display.myHand.push(e.cards[i]);
      else display.oppCount++;
      renderHands();
      renderCenter();
    }
  }

  // 3) the deck visibly shuffles (also used when the discard pile is reshuffled)
  async function shuffleAnim() {
    const p = $('#draw-pile');
    p.classList.add('shuffle');
    await sleep(900);
    p.classList.remove('shuffle');
  }

  // 3b) shuffle, then deal seven cards to each player, then flip the first card
  async function dealAnimation(res, g) {
    const extra = new Set(); // cards drawn because of a Draw Two start card are not part of the deal
    for (const e of res.events) if (e.type === 'draw' && e.player === myIdx && e.cards) e.cards.forEach((c) => extra.add(c.id));
    const dealt = res.view.hand.filter((c) => !extra.has(c.id));

    display = { myHand: [], oppCount: 0, drawCount: 108, top: null, color: null, direction: 1 };
    renderAll();
    setStatus('Shuffling and dealing\u2026');
    await shuffleAnim();
    if (!display) return false;

    const flights = [];
    for (let i = 0; i < 7; i++) {
      if (g !== gen) return false;
      const from = slot($('#draw-pile'));
      flights.push(
        fly(backEl(), from, slot($('#my-hand')), 380).then(() => {
          if (!display) return;
          display.myHand.push(dealt[i]);
          display.drawCount--;
          renderHands(); renderCenter();
        })
      );
      flights.push(
        fly(backEl(), from, slot($('#opp-hand')), 380).then(() => {
          if (!display) return;
          display.oppCount++;
          display.drawCount--;
          renderHands(); renderCenter();
        })
      );
      await sleep(130);
    }
    await Promise.all(flights);
    if (g !== gen) return false;

    const start = res.events.find((e) => e.type === 'start');
    await fly(backEl(), slot($('#draw-pile')), slot($('#discard-pile')), 420);
    if (!display) return false;
    display.drawCount--;
    display.top = start.card;
    display.color = start.card.color === 'wild' ? null : start.card.color;
    renderCenter();
    return animateEvents(res.events.filter((e) => e.type !== 'deal' && e.type !== 'start'), g);
  }

  // Plays the server's list of events one after another
  async function animateEvents(events, g) {
    for (const e of events) {
      if (g !== gen) return false;
      switch (e.type) {
        case 'play':
          await (e.player === myIdx ? playMine(e.card) : playOpp(e.card));
          break;
        case 'draw':
          await animateDraw(e);
          break;
        case 'color':
          display.color = e.color;
          renderCenter();
          if (e.player === oppIdx) flash(`${oppWho()} chose ${e.color}.`);
          break;
        case 'reverse': {
          display.direction = e.direction;
          renderCenter();
          const d = $('#direction');
          d.classList.remove('flip');
          void d.offsetWidth;
          d.classList.add('flip');
          flash('Reverse!');
          await sleep(650);
          break;
        }
        case 'skip':
          flash(e.player === myIdx ? 'You lose your turn!' : `${oppWho()} loses a turn!`);
          await sleep(550);
          break;
        case 'uno':
          banner('UNO!', e.player === myIdx ? 'You' : oppWho());
          await sleep(700);
          break;
        case 'caught':
          banner('Caught!', `${e.player === myIdx ? 'You' : oppWho()} forgot to say Uno: +2 cards`);
          await sleep(900);
          break;
        case 'reshuffle':
          flash('Draw pile is empty: reshuffling the discards.');
          await shuffleAnim();
          if (!display) return false;
          display.drawCount = e.count;
          renderCenter();
          break;
        case 'redraw':
          if (e.player === myIdx && e.cards) {
            flash('You swapped your hand for new cards!');
            await shuffleAnim();
            if (!display) return false;
            display.myHand = e.cards.slice();
            renderHands();
          }
          break;
        case 'nodraw':
          flash('No cards left to draw.');
          break;
        case 'keep':
          if (e.player === myIdx) flash('You kept the card.');
          break;
        default:
          break; // 'turn', 'win', 'stalemate' need no animation
      }
    }
    return true;
  }

  // ---------------------------------------------------------------- talking to the server
  function enqueue(fn) {
    const g = gen;
    queue = queue
      .then(() => (g === gen ? fn(g) : null))
      .catch(async (err) => {
        if (g !== gen) return;
        busy = false;
        renderAll();
        if (err && err.status === 404) {
          alert('That game is no longer running.');
          App.show('menu');
          return;
        }
        App.handleApiError(err || {});
        if (mode === 'computer') await resync(g);
      });
    return queue;
  }

  // After an error: ask the server where the game really stands
  async function resync(g) {
    try {
      const res = await App.api('/api/computer/start', { method: 'POST' });
      if (g !== gen) return;
      view = res.view;
      display = fromView(view);
      busy = false;
      renderAll();
      setStatus(statusFor(view));
      if (res.result) showResult(res.result);
      else scheduleBot();
    } catch { /* still offline: the player can try again */ }
  }

  // Applies a server reply: animate what happened, then snap to the true state
  async function applyResponse(res, g, dealing) {
    busy = true;
    renderControls();
    const finished = dealing ? await dealAnimation(res, g) : await animateEvents(res.events, g);
    if (g !== gen || finished === false) return;
    view = res.view;
    display = fromView(view);
    busy = false;
    renderAll();
    setStatus(statusFor(view));
    if (res.result) {
      await sleep(600);
      if (g === gen) showResult(res.result);
      return;
    }
    if (mode === 'computer') scheduleBot();
  }

  // Human actions
  function act(body, url = '/api/computer/action') {
    if (mode === 'pvp') { // a Live battle: the move goes over the WebSocket, the answer comes back as an update
      busy = true;
      renderAll();
      if (!window.UnoPvp.send({ type: 'action', ...body })) {
        busy = false;
        renderAll();
        flash('Not connected right now.');
      }
      return Promise.resolve();
    }
    busy = true; // lock input immediately so a double click cannot send two moves
    renderAll();
    return enqueue(async (g) => {
      const res = await App.api(url, { method: 'POST', body });
      if (res.items) setItems(res.items);
      await applyResponse(res, g, false);
    });
  }

  // Peek: look at the computer's hand (uses up one Peek item)
  function peek() {
    return enqueue(async () => {
      const res = await App.api('/api/computer/item', { method: 'POST', body: { item: 'peek' } });
      setItems(res.items);
      const box = $('#peek-cards');
      box.replaceChildren();
      res.peek
        .slice()
        .sort((a, b) => COLOR_ORDER[a.color] - COLOR_ORDER[b.color] || String(a.value).localeCompare(String(b.value), undefined, { numeric: true }))
        .forEach((c) => box.append(faceEl(c, 'div')));
      $('#peek-overlay').hidden = false;
      $('#btn-peek-close').focus();
      renderControls();
    });
  }

  // The computer's turn
  function scheduleBot() {
    if (mode !== 'computer' || botTimer || !view || view.over || view.current !== 1) return;
    botTimer = setTimeout(() => {
      botTimer = null;
      enqueue(doBot);
    }, BOT_DELAY);
  }

  async function doBot(g) {
    if (!view || view.over || view.current !== 1) return;
    busy = true;
    renderAll();
    let res;
    try {
      res = await App.api('/api/computer/bot', { method: 'POST' });
    } catch (err) {
      busy = false;
      renderAll();
      if (err.network) { // connection blip: quietly try again
        flash('Connection problem. Retrying\u2026', 2800);
        botTimer = setTimeout(() => { botTimer = null; enqueue(doBot); }, 3000);
        return;
      }
      throw err;
    }
    await applyResponse(res, g, false);
  }

  // ---------------------------------------------------------------- result + leaving
  function showResult(r) {
    ended = true;
    const title = $('#result-title');
    const text = $('#result-text');
    if (r.void) {
      title.textContent = 'Game cancelled';
      text.textContent = r.message || 'No win or loss was recorded.';
    } else if (r.won) {
      title.textContent = 'You win!';
      text.textContent = `${r.message ? `${r.message} ` : ''}+${r.coins} coins. You now have ${r.currency} coins.`;
    } else if (r.lost) {
      title.textContent = mode === 'pvp' ? 'You lost this round' : 'The computer wins this round';
      text.textContent = mode === 'pvp' ? `${r.message || ''} Your loss has been recorded.` : 'Your loss has been recorded. Try again!';
    } else {
      title.textContent = "It's a draw";
      text.textContent = r.message || 'Nobody could move, so no win or loss was recorded.';
    }
    $('#result').hidden = false;
    $('#btn-again').focus();
  }

  // Menu / Logout / any other way out of a running game goes through here
  async function leaveGuard() {
    if (!active || ended) return true;

    if (mode === 'pvp') {
      // Our connection is down: that is a disruption, not a forfeit. Leaving is free and the
      // server cancels the game for both players with no win or loss.
      if (connLost || !window.UnoPvp.isConnected()) return true;
      // The opponent is disconnected: the game is already disrupted, so leaving is free too.
      if (!paused && !confirm('Leaving a live battle counts as a forfeit and a loss. Leave the game?')) return false;
      leaving = true; // so the answer is not shown as a result screen
      const answered = new Promise((resolve) => { leaveResolve = resolve; });
      if (!window.UnoPvp.send({ type: 'leave' })) { leaving = false; leaveResolve = null; return true; }
      await Promise.race([answered, sleep(4000)]);
      leaveResolve = null;
      return true;
    }

    if (!view || view.over) return true;
    if (!confirm('Leaving now counts as a forfeit and a loss. Leave the game?')) return false;
    try {
      await App.api('/api/computer/forfeit', { method: 'POST' });
    } catch {
      alert('Your forfeit could not be saved, so you are still in the game. Check your connection and try again.');
      return false;
    }
    return true;
  }

  // ---------------------------------------------------------------- enter / exit
  function clearTable() {
    clearTimeout(botTimer);
    botTimer = null;
    clearTimeout(flashTimer);
    ['#my-hand', '#opp-hand', '#discard-pile'].forEach((s) => $(s).replaceChildren());
    $('#draw-count').textContent = '0';
    $('#my-count').textContent = '0';
    $('#opp-count').textContent = '0';
    $('#opp-uno').hidden = true;
    $('#game-flash').textContent = '';
    $('#game-status').textContent = '';
    $('#color-dot').dataset.color = '';
    $('#color-picker').hidden = true;
    $('#peek-overlay').hidden = true;
    $('#result').hidden = true;
    $('#uno-banner').hidden = true;
    stopCountdown();
    hideNotice();
    $('#table').classList.remove('frozen');
    $('#draw-pile').classList.remove('can-draw', 'shuffle');
    document.querySelectorAll('.flying').forEach((e) => e.remove());
    ['#btn-uno', '#btn-catch', '#btn-keep', '#btn-peek', '#btn-redraw'].forEach((s) => { $(s).disabled = true; });
  }

  // labels that differ between Computer Battle and Live battle
  function configureLabels() {
    const pvp = mode === 'pvp';
    $('#screen-computer h1').textContent = pvp ? 'Live battle' : 'Computer battle';
    $('#opp-name').textContent = pvp ? oppName : 'Computer';
    $('#opp-avatar').textContent = pvp ? oppGlyph : '';
    $('#btn-catch').textContent = pvp ? `Catch ${oppName}` : 'Catch the computer';
    $('#btn-peek').hidden = pvp; // store items are for Computer Battle only
    $('#btn-redraw').hidden = pvp;
    $('#btn-again').textContent = pvp ? 'Find another match' : 'Play again';
  }

  async function enter() {
    const g = ++gen;
    mode = 'computer'; myIdx = 0; oppIdx = 1; oppName = 'Computer'; oppGlyph = '';
    ended = false; paused = false; connLost = false; leaving = false; leaveResolve = null;
    configureLabels();
    active = true;
    view = null;
    display = null;
    busy = true;
    pendingWildId = null;
    queue = Promise.resolve();
    clearTable();
    App.setLeaveGuard(leaveGuard);
    // the draw pile shows the card back this account chose at signup
    const back = backEl().dataset.back;
    document.querySelectorAll('#draw-pile .layer').forEach((l) => { l.dataset.back = back; });
    const me = App.getAccount();
    $('#my-avatar').textContent = (me && me.avatarGlyph) || '';
    setStatus('Setting up the table\u2026');
    let res;
    try {
      res = await App.api('/api/computer/start', { method: 'POST' });
    } catch (err) {
      if (g !== gen) return;
      busy = false;
      App.handleApiError(err);
      App.show('menu');
      return;
    }
    if (g !== gen) return;
    view = res.view; // the game exists on the server now, so leaving from here on is a forfeit
    await applyResponse(res, g, !res.resumed); // a brand-new game is shuffled and dealt on screen
  }

  function exit() {
    gen++;
    if (mode === 'pvp' && window.UnoPvp) window.UnoPvp.close();
    mode = 'computer'; ended = false; paused = false; connLost = false; leaving = false; leaveResolve = null;
    active = false;
    view = null;
    display = null;
    busy = false;
    queue = Promise.resolve();
    App.setLeaveGuard(null);
    clearTable();
  }

  // ---------------------------------------------------------------- input
  function openPicker() {
    $('#color-picker').hidden = false;
    $('#color-picker .pick').focus();
  }
  function closePicker() {
    $('#color-picker').hidden = true;
    pendingWildId = null;
  }

  function init() {
    // click a card
    $('#my-hand').addEventListener('click', (e) => {
      const el = e.target.closest('.card.playable');
      if (!el || !canAct()) return;
      const id = Number(el.dataset.id);
      const card = view.hand.find((c) => c.id === id);
      if (!card) return;
      if (card.color === 'wild') {
        pendingWildId = id;
        openPicker();
      } else {
        act({ action: 'play', cardId: id });
      }
    });

    // click the draw pile
    $('#draw-pile').addEventListener('click', () => {
      if (canAct() && view.canDraw) act({ action: 'draw' });
    });

    // buttons
    $('#btn-uno').addEventListener('click', () => { if (!busy && !frozen() && view && view.canCallUno) act({ action: 'uno' }); });
    $('#btn-catch').addEventListener('click', () => { if (!busy && !frozen() && view && view.catchable !== null) act({ action: 'catch' }); });
    $('#btn-keep').addEventListener('click', () => { if (canAct() && view.canKeep) act({ action: 'keep' }); });

    $('#btn-peek').addEventListener('click', () => { if (!busy && view && !view.over && itemCount('peek') > 0) peek(); });
    $('#btn-redraw').addEventListener('click', () => {
      if (canAct() && view.canRedraw && itemCount('redraw') > 0) act({ item: 'redraw' }, '/api/computer/item');
    });
    $('#btn-peek-close').addEventListener('click', () => { $('#peek-overlay').hidden = true; });

    // wild colour picker
    $('#color-picker').addEventListener('click', (e) => {
      const pick = e.target.closest('.pick');
      if (!pick || pendingWildId === null) return;
      const id = pendingWildId;
      closePicker();
      act({ action: 'play', cardId: id, color: pick.dataset.color });
    });
    $('#btn-pick-cancel').addEventListener('click', closePicker);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('#color-picker').hidden) closePicker();
      if (e.key === 'Escape' && !$('#peek-overlay').hidden) $('#peek-overlay').hidden = true;
    });

    // result overlay
    $('#btn-again').addEventListener('click', () => { if (mode === 'pvp') App.show('pvp'); else enter(); });
    $('#btn-result-menu').addEventListener('click', () => App.show('menu'));
  }

  // ---------------------------------------------------------------- Live battle (PvP)
  function showNotice(text) {
    const n = $('#game-notice');
    n.textContent = text;
    n.hidden = false;
  }
  function hideNotice() { $('#game-notice').hidden = true; }
  function stopCountdown() { clearInterval(countdownTimer); countdownTimer = null; }

  // The opponent lost connection: the game is paused while we wait for them
  function startCountdown(msLeft) {
    stopCountdown();
    const until = Date.now() + (msLeft || 0);
    const tick = () => {
      const secs = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      showNotice(`${oppName} lost connection, so the game is paused. Waiting for them to come back: ${secs}s. ` +
        'If they do not, the game is cancelled and nobody gets a win or a loss. You can also leave to the main menu without penalty.');
    };
    tick();
    countdownTimer = setInterval(tick, 500);
  }

  function enterPvp(m) {
    const g = ++gen;
    mode = 'pvp'; myIdx = m.you; oppIdx = 1 - m.you;
    oppName = m.opponent.username; oppGlyph = m.opponent.avatarGlyph || '';
    ended = false; paused = false; connLost = false; leaving = false; leaveResolve = null;
    active = true;
    view = m.view; // the game exists on the server already
    display = null;
    busy = true;
    pendingWildId = null;
    queue = Promise.resolve();
    clearTable();
    configureLabels();
    App.setLeaveGuard(leaveGuard);
    const back = backEl().dataset.back;
    document.querySelectorAll('#draw-pile .layer').forEach((l) => { l.dataset.back = back; });
    const me = App.getAccount();
    $('#my-avatar').textContent = (me && me.avatarGlyph) || '';
    if (m.paused) { paused = true; startCountdown(m.msLeft); }
    applyResponse(m, g, !m.resumed); // a new match is shuffled and dealt on screen
  }

  const pvpActive = () => active && mode === 'pvp';

  // We reconnected: catch up with the real game state
  function pvpResume(m) {
    if (!pvpActive()) return;
    enqueue(async () => {
      view = m.view;
      display = fromView(view);
      connLost = false;
      paused = !!m.paused;
      busy = false;
      hideNotice();
      stopCountdown();
      if (paused) startCountdown(m.msLeft);
      renderAll();
      setStatus(statusFor(view));
      flash('Reconnected!');
    });
  }

  function pvpUpdate(m) {
    if (!pvpActive()) return;
    enqueue((g) => applyResponse(m, g, false));
  }

  function pvpOpponent(m) {
    if (!pvpActive()) return;
    if (m.status === 'disconnected') {
      paused = true;
      startCountdown(m.msLeft);
    } else {
      paused = false;
      stopCountdown();
      hideNotice();
      flash(`${oppName} is back!`);
    }
    renderAll();
    setStatus(statusFor(view));
  }

  // our own connection dropped (true = back, handled by pvpResume)
  function pvpConnection(isUp) {
    if (!pvpActive() || isUp) return;
    connLost = true;
    busy = false;
    stopCountdown();
    showNotice('Connection lost. Trying to reconnect\u2026 Your game is paused. If you cannot reconnect in time the game is cancelled ' +
      'with no win or loss. You can leave to the main menu without penalty.');
    renderAll();
  }

  // the server says the game is over without a final move (forfeit or cancel)
  function pvpOver(m) {
    if (!pvpActive()) return;
    enqueue(async () => {
      paused = false;
      connLost = false;
      stopCountdown();
      hideNotice();
      if (leaving) { // we asked to leave: no result screen, just let the guard finish
        if (leaveResolve) { const r = leaveResolve; leaveResolve = null; r(); }
        return;
      }
      busy = false;
      renderAll();
      showResult(m.result);
    });
  }

  function pvpError(message) {
    if (!pvpActive()) return;
    busy = false;
    renderAll();
    flash(message, 3500);
    setStatus(statusFor(view));
  }

  window.UnoGame = { enter, exit, enterPvp, pvpActive, pvpResume, pvpUpdate, pvpOpponent, pvpConnection, pvpOver, pvpError };
  init();
})();

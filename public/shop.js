(() => {
  'use strict';
  // Store + Inventory. The server owns the catalog, prices and balances;
  // this file only displays them and sends Buy / Equip requests.

  const $ = (s) => document.querySelector(s);
  const App = window.UnoApp;

  const ORDER = ['cardBack', 'tableBackground', 'cardFace', 'avatar', 'consumable'];
  let shop = null; // { catalog, typeLabels, account: { currency, inventory, equipped } }

  async function load() {
    shop = await App.api('/api/shop');
    App.updateAccount(shop.account);
  }

  // ---------------------------------------------------------------- helpers
  const items = (type) => shop.catalog.filter((i) => i.type === type);

  function ownedCount(item) {
    return shop.account.inventory.items[item.key] || 0;
  }

  function owns(item) {
    const inv = shop.account.inventory;
    if (item.type === 'consumable') return ownedCount(item) > 0;
    return (item.type === 'cardBack' ? inv.cardBacks : inv.unlockables).includes(item.id);
  }

  const isOn = (item) => shop.account.equipped[item.type] === item.id;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function sampleCard(color, value) {
    const c = el('div', `card c-${color}`);
    c.innerHTML = `<i class="corner tl">${value}</i><b class="mid">${value}</b><i class="corner br">${value}</i>`;
    return c;
  }

  // A small picture of the item
  function preview(item) {
    const box = el('div', 'shop-preview');
    switch (item.type) {
      case 'cardBack': {
        const b = el('div', 'cardback');
        b.dataset.back = item.id;
        box.append(b);
        break;
      }
      case 'tableBackground': {
        const s = el('div', 'swatch');
        s.dataset.table = item.id;
        box.append(s);
        break;
      }
      case 'cardFace': {
        const w = el('div', 'face-sample');
        w.dataset.face = item.id;
        w.append(sampleCard('red', '7'), sampleCard('blue', '+2'), sampleCard('green', '5'));
        box.append(w);
        break;
      }
      default:
        box.append(el('span', 'avatar-big', item.glyph || '?'));
    }
    return box;
  }

  function section(type) {
    const sec = el('section', 'shop-section');
    sec.append(el('h2', '', shop.typeLabels[type]));
    return sec;
  }

  // ---------------------------------------------------------------- Store
  function renderStore() {
    $('#store-balance').textContent = shop.account.currency;
    const list = $('#store-list');
    list.replaceChildren();

    for (const type of ORDER) {
      const sec = section(type);
      const grid = el('div', 'shop-grid');
      for (const item of items(type)) {
        const card = el('div', 'shop-item');
        card.append(preview(item), el('div', 'shop-name', item.name), el('div', 'shop-price', `${item.price} coins`));

        const note = el('p', 'shop-note');
        if (item.type === 'consumable') note.textContent = `${item.desc} You have ${ownedCount(item)}.`;
        card.append(note);

        const btn = el('button', 'btn btn-primary');
        btn.type = 'button';
        if (item.type !== 'consumable' && owns(item)) {
          btn.textContent = 'Owned';
          btn.disabled = true;
        } else {
          btn.textContent = 'Buy';
          btn.addEventListener('click', () => buy(item, btn));
        }
        btn.setAttribute('aria-label', `${btn.textContent} ${item.name}`);
        card.append(btn);
        grid.append(card);
      }
      sec.append(grid);
      list.append(sec);
    }
  }

  async function buy(item, btn) {
    btn.disabled = true;
    try {
      const r = await App.api('/api/buy', { method: 'POST', body: { id: item.id } });
      shop.account = r.account;
      App.updateAccount(r.account);
      renderStore(); // balance and ownership update immediately
      $('#store-status').textContent = `You bought ${item.name}!`;
    } catch (err) {
      if (err.status === 400) {
        alert(err.message); // not enough coins, or already owned
        try { await load(); renderStore(); } catch { /* keep what is shown */ }
      } else {
        App.handleApiError(err);
      }
      btn.disabled = false;
    }
  }

  async function openStore() {
    $('#store-status').textContent = 'Loading\u2026';
    try {
      await load();
      renderStore();
      $('#store-status').textContent = '';
    } catch (err) {
      $('#store-status').textContent = '';
      App.handleApiError(err);
    }
  }

  // ---------------------------------------------------------------- Inventory
  function renderInventory() {
    const list = $('#inv-list');
    list.replaceChildren();

    for (const type of ORDER) {
      const sec = section(type);
      // consumables are always listed (even at 0) so you can see your counts
      const mine = items(type).filter((i) => type === 'consumable' || owns(i));
      if (!mine.length) {
        sec.append(el('p', 'shop-empty', 'Nothing yet. Visit the store to buy some.'));
        list.append(sec);
        continue;
      }
      const grid = el('div', 'shop-grid');
      for (const item of mine) {
        const card = el('div', 'shop-item');
        const on = type !== 'consumable' && isOn(item);
        if (on) card.classList.add('is-on');
        card.append(preview(item), el('div', 'shop-name', item.name));

        if (type === 'consumable') {
          card.append(el('p', 'shop-note', `You have ${ownedCount(item)}. ${item.desc}`));
        } else {
          const badge = el('span', 'badge-on', 'On');
          badge.hidden = !on;
          card.append(badge);

          const btn = el('button', `btn ${on ? 'btn-secondary' : 'btn-primary'}`);
          btn.type = 'button';
          if (type === 'cardBack') {
            // exactly one card back is always in use: pick another one to switch
            btn.textContent = on ? 'In use' : 'Use this back';
            btn.disabled = on;
          } else {
            btn.textContent = on ? 'Turn off' : 'Equip';
          }
          btn.setAttribute('aria-label', `${btn.textContent}: ${item.name}`);
          btn.addEventListener('click', () => equip(item, on, btn));
          card.append(btn);
        }
        grid.append(card);
      }
      sec.append(grid);
      list.append(sec);
    }
  }

  async function equip(item, currentlyOn, btn) {
    btn.disabled = true;
    try {
      const r = await App.api('/api/equip', { method: 'POST', body: { slot: item.type, id: currentlyOn ? null : item.id } });
      shop.account = { ...shop.account, ...r.account };
      App.updateAccount(r.account); // applies the change to the game look straight away
      renderInventory();
      $('#inv-status').textContent = currentlyOn ? `${item.name} turned off.` : `${item.name} is now on.`;
    } catch (err) {
      if (err.status === 400) alert(err.message);
      else App.handleApiError(err);
      btn.disabled = false;
    }
  }

  async function openInventory() {
    $('#inv-status').textContent = 'Loading\u2026';
    try {
      await load();
      renderInventory();
      $('#inv-status').textContent = '';
    } catch (err) {
      $('#inv-status').textContent = '';
      App.handleApiError(err);
    }
  }

  function clear() {
    shop = null;
    ['#store-list', '#inv-list'].forEach((s) => $(s).replaceChildren());
    ['#store-status', '#inv-status'].forEach((s) => { $(s).textContent = ''; });
    $('#store-balance').textContent = '0';
  }

  window.UnoShop = { openStore, openInventory, clear };
})();

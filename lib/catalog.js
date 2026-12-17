'use strict';
// Everything that exists in the game: the store sells exactly these items.
//
// Where an owned item is stored on the account:
//   cardBack                                    -> inventory.cardBacks   (list of ids)
//   tableBackground / cardFace / avatar         -> inventory.unlockables (list of ids)
//   consumable                                  -> inventory.items[key]  (a count, can buy many)
// Which cosmetic is switched on is stored in account.equipped[slot].

// Coins awarded for every win. The cheapest item costs 30, and a 100-coin
// item is reachable within three wins (3 x 50 = 150).
const WIN_REWARD = 50;

const CARD_BACKS = [
  // Starter designs: one of these is chosen (for free) at account creation
  { id: 'classic-red', name: 'Classic Red', starter: true, price: 50 },
  { id: 'ocean-blue', name: 'Ocean Blue', starter: true, price: 50 },
  { id: 'forest-green', name: 'Forest Green', starter: true, price: 50 },
  { id: 'sunny-yellow', name: 'Sunny Yellow', starter: true, price: 50 },
  { id: 'midnight-stars', name: 'Midnight Stars', starter: false, price: 100 },
  { id: 'candy-stripes', name: 'Candy Stripes', starter: false, price: 100 },
  { id: 'gold-royale', name: 'Gold Royale', starter: false, price: 250 },
];

const ITEMS = [
  ...CARD_BACKS.map((c) => ({ id: c.id, type: 'cardBack', name: c.name, price: c.price })),

  { id: 'table-felt', type: 'tableBackground', name: 'Green Felt Table', price: 100 },
  { id: 'table-sunset', type: 'tableBackground', name: 'Sunset Table', price: 120 },
  { id: 'table-wood', type: 'tableBackground', name: 'Wooden Table', price: 150 },

  { id: 'face-neon', type: 'cardFace', name: 'Neon Cards', price: 150 },
  { id: 'face-pastel', type: 'cardFace', name: 'Pastel Cards', price: 120 },

  { id: 'avatar-fox', type: 'avatar', name: 'Fox', price: 60, glyph: '\u{1F98A}' },
  { id: 'avatar-owl', type: 'avatar', name: 'Owl', price: 60, glyph: '\u{1F989}' },
  { id: 'avatar-cat', type: 'avatar', name: 'Cat', price: 60, glyph: '\u{1F431}' },
  { id: 'avatar-robot', type: 'avatar', name: 'Robot', price: 60, glyph: '\u{1F916}' },

  { id: 'item-peek', type: 'consumable', key: 'peek', name: 'Peek', price: 30, glyph: '\u{1F441}\uFE0F',
    desc: 'One use: look at the computer\u2019s hand during a game.' },
  { id: 'item-redraw', type: 'consumable', key: 'redraw', name: 'Redraw token', price: 40, glyph: '\u{1F501}',
    desc: 'One use: swap your whole hand for new cards at the start of your turn.' },
];

const TYPE_LABELS = {
  cardBack: 'Card backs',
  tableBackground: 'Table backgrounds',
  cardFace: 'Card face styles',
  avatar: 'Avatars',
  consumable: 'Gameplay items',
};

const EQUIP_SLOTS = ['cardBack', 'tableBackground', 'cardFace', 'avatar']; // a slot name equals its item type

const getItem = (id) => ITEMS.find((i) => i.id === id) || null;
const cardBackById = (id) => CARD_BACKS.find((c) => c.id === id);
const isStarterCardBack = (id) => !!cardBackById(id)?.starter;

// ---- owning ----
const listFor = (acct, item) => (item.type === 'cardBack' ? acct.inventory.cardBacks : acct.inventory.unlockables);

function owns(acct, item) {
  if (item.type === 'consumable') return (acct.inventory.items[item.key] || 0) > 0;
  return listFor(acct, item).includes(item.id);
}

function grant(acct, item) {
  if (item.type === 'consumable') {
    acct.inventory.items[item.key] = (acct.inventory.items[item.key] || 0) + 1;
  } else if (!owns(acct, item)) {
    listFor(acct, item).push(item.id);
  }
}

const avatarGlyph = (acct) => getItem(acct.equipped && acct.equipped.avatar)?.glyph || null;

module.exports = {
  WIN_REWARD, CARD_BACKS, ITEMS, TYPE_LABELS, EQUIP_SLOTS,
  getItem, cardBackById, isStarterCardBack, owns, grant, avatarGlyph,
};

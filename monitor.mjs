// ByteShop listing monitor. Runs once, compares with state.json, posts changes to Discord.
import { readFile, rename, writeFile } from 'node:fs/promises';

const SHOP_URL = 'https://www.eldorado.gg/users/byteshop/shop/Account';
const API_URL =
  'https://www.eldorado.gg/api/flexibleOffers?userId=1f893868-006e-44ca-a491-3b7c54da2e59&category=Account&pageSize=39';
const STATE_FILE = new URL('./state.json', import.meta.url);
const WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;
const NTFY_TOPIC = process.env.NTFY_TOPIC; // optional: phone alerts through the ntfy app

const FETCH_TIMEOUT_MS = 20_000;
const EXPIRY_FALLBACK_MS = 21 * 24 * 60 * 60 * 1000;
// Discord allows 40 components and 4000 characters per message. A card uses up to 6 components.
const MAX_CARDS = 6;
const MAX_MESSAGE_CHARS = 3500;
const IMAGE_BASE = 'https://assetsdelivery.eldorado.gg/v7/_offers-v2_/';
const MAX_PAGES = 50;

const HEADERS = {
  Accept: 'application/json',
  Referer: SHOP_URL,
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
};

const KINDS = {
  added: (game) => `🟢 New ${game} Account Added`,
  expired: (game) => `🔴 ${game} Account Expired`,
  removed_or_sold: (game) => `🟡 ${game} Account Sold or Removed`,
};

// Short game names for the headers, matched against gameSeoAlias.
const GAME_CODES = [
  ['rainbow-six', 'R6'],
  ['ea-fc', 'FC'],
  ['fifa', 'FC'],
  ['call-of-duty', 'COD'],
  ['valorant', 'VAL'],
  ['apex', 'APEX'],
];

// A game that is not listed gets its own name in capitals.
const gameCode = (alias) =>
  GAME_CODES.find(([key]) => alias.includes(key))?.[1] ??
  alias.replace(/-accounts?$/, '').replaceAll('-', ' ').toUpperCase();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- Eldorado ----------

async function fetchPage(pageIndex) {
  const res = await fetch(`${API_URL}&pageIndex=${pageIndex}`, {
    headers: HEADERS,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} on page ${pageIndex}`);

  const type = res.headers.get('content-type') ?? '';
  if (!type.includes('json')) throw new Error(`Not JSON on page ${pageIndex} (${type || 'no content type'})`);

  const body = await res.json();
  if (!Array.isArray(body?.results) || !Number.isInteger(body.totalPages) || !Number.isInteger(body.recordCount)) {
    throw new Error(`Unexpected response shape on page ${pageIndex}`);
  }
  return body;
}

// Returns every offer keyed by id. Throws rather than returning a partial list,
// because a missing offer would be reported as sold.
async function fetchOffers() {
  const first = await fetchPage(1);
  if (first.totalPages > MAX_PAGES) throw new Error(`Suspicious totalPages: ${first.totalPages}`);

  const results = [...first.results];
  for (let page = 2; page <= first.totalPages; page++) {
    results.push(...(await fetchPage(page)).results);
  }

  const offers = new Map();
  for (const item of results) {
    const offer = item?.offer ?? item;
    if (!offer?.id) throw new Error('Offer without an id');
    offers.set(offer.id, snapshot(offer));
  }
  if (offers.size < first.recordCount) {
    throw new Error(`Incomplete list: got ${offers.size} of ${first.recordCount}`);
  }
  return offers;
}

// Only the fields the alerts need. Nothing that changes on every run,
// so state.json is committed only when a listing really changes.
function snapshot(offer) {
  const environment = offer.tradeEnvironmentValues ?? [];
  const devices = environment.filter((v) => v.name === 'Device');
  return {
    offerTitle: offer.offerTitle ?? 'Untitled',
    amount: offer.pricePerUnit?.amount ?? null,
    currency: offer.pricePerUnit?.currency ?? '',
    gameSeoAlias: offer.gameSeoAlias ?? '',
    device: (devices.length ? devices : environment).map((v) => v.value).join(', '),
    hasOriginalEmail: Boolean(offer.hasOriginalEmail),
    expireDate: offer.expireDate ?? null,
    image: offer.mainOfferImage?.largeImage ?? null,
  };
}

// ---------- State ----------

async function loadState() {
  let text = '';
  try {
    text = await readFile(STATE_FILE, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!text.trim()) return { offers: {}, isFirstRun: true };

  // A broken file throws here, so it is never silently replaced with a new baseline.
  const data = JSON.parse(text);
  return { offers: data.offers ?? {}, isFirstRun: !data.offers };
}

async function saveState(offers) {
  const sorted = Object.fromEntries(Object.entries(offers).sort(([a], [b]) => a.localeCompare(b)));
  const temp = new URL('./state.json.tmp', import.meta.url);
  await writeFile(temp, `${JSON.stringify({ offers: sorted }, null, 2)}\n`);
  await rename(temp, STATE_FILE);
}

// ---------- Diff ----------

function isExpired(record, now) {
  if (record.expireDate) return now >= Date.parse(record.expireDate);
  return now - Date.parse(record.firstSeenAt) >= EXPIRY_FALLBACK_MS;
}

// Returns the changes to announce. Each one carries the record to save once it is sent.
function diff(stored, current, now) {
  const nowIso = new Date(now).toISOString();
  const events = [];

  for (const [id, offer] of current) {
    if (stored[id]?.status === 'active') continue;
    events.push({ id, kind: 'added', record: { ...offer, status: 'active', firstSeenAt: nowIso } });
  }

  for (const [id, record] of Object.entries(stored)) {
    if (record.status !== 'active' || current.has(id)) continue;
    const kind = isExpired(record, now) ? 'expired' : 'removed_or_sold';
    events.push({ id, kind, record: { ...record, status: kind } });
  }

  return events;
}

// Keeps price and expiry date fresh for listings that are still up.
function refreshActive(stored, current) {
  for (const [id, offer] of current) {
    if (stored[id]?.status === 'active') stored[id] = { ...stored[id], ...offer };
  }
}

// ---------- Discord ----------

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

// Shows the title exactly as written on Eldorado, without Discord reading it as formatting.
const plain = (text) => text.replace(/[\\*_~`|>[\]]/g, '\\$&');

const gameName = (alias) =>
  alias
    .replace(/-accounts?$/, '')
    .split('-')
    .map((word) => (word === 'ea' || word === 'fc' ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ');

// One card per change. A container without an accent colour has no side bar.
function toCard({ id, kind, record }) {
  const text = (content) => ({ type: 10, content });
  const price = record.amount == null ? 'Price unknown' : `$${record.amount.toFixed(2)} ${record.currency}`;
  // A sold or expired listing no longer has a page, so those link to the shop.
  const [label, url] =
    kind === 'added'
      ? ['View on Eldorado', `https://www.eldorado.gg/${record.gameSeoAlias}/oa/${id}`]
      : ['Open ByteShop', SHOP_URL];

  return {
    type: 17,
    components: [
      text(`${KINDS[kind](gameCode(record.gameSeoAlias))}\n### ${plain(clip(record.offerTitle, 300))}`),
      ...(record.image ? [{ type: 12, items: [{ media: { url: IMAGE_BASE + record.image } }] }] : []),
      text(`## ${price}\n${gameName(record.gameSeoAlias)}`),
      { type: 1, components: [{ type: 2, style: 5, label, url }] },
    ],
  };
}

const cardSize = (card) => card.components.reduce((sum, part) => sum + (part.content?.length ?? 0), 0);

function toBatches(events) {
  const batches = [];
  let batch = { events: [], cards: [], size: 0 };

  for (const event of events) {
    const card = toCard(event);
    const size = cardSize(card);
    if (batch.cards.length === MAX_CARDS || (batch.cards.length && batch.size + size > MAX_MESSAGE_CHARS)) {
      batches.push(batch);
      batch = { events: [], cards: [], size: 0 };
    }
    batch.events.push(event);
    batch.cards.push(card);
    batch.size += size;
  }
  if (batch.cards.length) batches.push(batch);
  return batches;
}

async function postToDiscord(cards) {
  const url = new URL(WEBHOOK_URL);
  url.searchParams.set('with_components', 'true'); // without this Discord ignores the cards

  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // 32768 is the IS_COMPONENTS_V2 flag.
      body: JSON.stringify({ flags: 32768, components: cards, allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (res.ok) return;
    if (res.status !== 429) throw new Error(`Discord returned HTTP ${res.status}`);

    const body = await res.json().catch(() => ({}));
    const seconds = Number(res.headers.get('retry-after') ?? body.retry_after ?? 5);
    await sleep(Math.ceil((Number.isFinite(seconds) ? seconds : 5) * 1000) + 250);
  }
  throw new Error('Discord kept rate limiting after 5 tries');
}

// ---------- Phone (ntfy) ----------

// Discord holds back phone pushes while its desktop app is active, ntfy does not.
// A failure here is only a warning, so it never repeats the Discord alert.
async function pushToPhone({ id, kind, record }) {
  const price = record.amount == null ? 'Price unknown' : `$${record.amount.toFixed(2)} ${record.currency}`;
  try {
    const res = await fetch('https://ntfy.sh/', {
      method: 'POST',
      body: JSON.stringify({
        topic: NTFY_TOPIC,
        title: KINDS[kind](gameCode(record.gameSeoAlias)),
        message: `${price}\n${clip(record.offerTitle, 300)}`,
        click: kind === 'added' ? `https://www.eldorado.gg/${record.gameSeoAlias}/oa/${id}` : SHOP_URL,
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) console.log(`::warning::Phone alert failed: HTTP ${res.status}`);
  } catch (error) {
    console.log(`::warning::Phone alert failed: ${error.name}`);
  }
}

// ---------- Main ----------

async function main() {
  if (!WEBHOOK_URL) throw new Error('DISCORD_WEBHOOK_URL is not set');

  const { offers: stored, isFirstRun } = await loadState();

  let current;
  try {
    current = await fetchOffers();
  } catch (error) {
    // Exit successfully and leave state.json alone. The next run tries again.
    console.log(`::warning::Eldorado fetch failed, nothing changed: ${error.message}`);
    return;
  }

  const now = Date.now();
  const events = diff(stored, current, now);

  if (isFirstRun) {
    for (const event of events) stored[event.id] = event.record;
    await saveState(stored);
    console.log(`Baseline saved: ${events.length} active offers, no alerts sent.`);
    return;
  }

  refreshActive(stored, current);

  // A change is saved only after its alert was delivered, so a Discord
  // outage delays alerts and does not lose them.
  let sent = 0;
  try {
    for (const batch of toBatches(events)) {
      await postToDiscord(batch.cards);
      for (const event of batch.events) stored[event.id] = event.record;
      sent += batch.events.length;
      if (NTFY_TOPIC) for (const event of batch.events) await pushToPhone(event);
    }
  } finally {
    await saveState(stored);
    console.log(`${current.size} active offers, ${sent} of ${events.length} alerts sent.`);
  }
}

main().catch((error) => {
  // Error names only for network errors: their messages could contain the webhook URL.
  const detail = error instanceof TypeError || error.name === 'TimeoutError' ? error.name : error.message;
  console.error(`::error::${detail}`);
  process.exitCode = 1;
});

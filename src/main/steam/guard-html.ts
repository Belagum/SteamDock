import type {
  ConfirmationDetailsView,
  ConfirmationItemView,
  ConfirmationKind,
} from '@shared/types';

import { m } from '../i18n';

const ALLOWED_STEAM_IMG_HOSTS = /^(?:[a-z0-9-]+\.)+steamstatic\.com$|^steamcdn-a\.akamaihd\.net$/i;

/** Validates that a thumbnail/avatar URL belongs strictly to HTTPS Steam CDN hosts. */
export const sanitizeSteamImageUrl = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:') return null;
    if (!ALLOWED_STEAM_IMG_HOSTS.test(url.hostname)) return null;
    return url.toString();
  } catch {
    return null;
  }
};

/** Maps Steam's numeric `EConfirmationType` to a normalized category. */
export const mapConfirmationKind = (type: number): ConfirmationKind => {
  switch (type) {
    case 2:
      return 'trade';
    case 3:
      return 'market';
    case 5:
      return 'recovery';
    case 6:
      return 'phone';
    case 9:
      return 'api_key';
    case 11:
      return 'family';
    case 1:
    case 4:
    case 7:
    case 8:
    case 10:
      return 'account';
    default:
      return 'other';
  }
};

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  trade: '™',
  reg: '®',
  copy: '©',
  bull: '•',
};

export const decodeHtmlEntities = (input: string): string =>
  input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, code: string) => {
    if (code.startsWith('#x') || code.startsWith('#X')) {
      const cp = Number.parseInt(code.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (code.startsWith('#')) {
      const cp = Number.parseInt(code.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? match;
  });


interface HtmlElement {
  tag: string;
  attrs: Map<string, string>;
  classes: Set<string>;
  children: HtmlNode[];
  parent: HtmlElement | null;
}

type HtmlNode = HtmlElement | string;

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);
const RAW_TAGS = new Set(['script', 'style', 'textarea', 'title']);
const LINE_BREAK_TAGS = new Set(['br', 'p', 'div', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr']);

const parseHtml = (html: string) => {
  const root: HtmlElement = { tag: '', attrs: new Map(), classes: new Set(), children: [], parent: null };
  const elements: HtmlElement[] = [];
  const stack = [root];
  const tagStart = /<(\/?)([a-z][a-z0-9:-]*)(?=[\s/>])/iy;
  const attribute = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<> ]+)))?/y;
  let index = 0;
  let malformed = false;

  while (index < html.length) {
    const parent = stack[stack.length - 1]!;
    if (html.startsWith('<!--', index)) {
      const end = html.indexOf('-->', index + 4);
      if (end < 0) { malformed = true; break; }
      index = end + 3;
      continue;
    }
    if (html.startsWith('<!', index) || html.startsWith('<?', index)) {
      const end = html.indexOf('>', index + 2);
      if (end < 0) { malformed = true; break; }
      index = end + 1;
      continue;
    }
    tagStart.lastIndex = index;
    const start = tagStart.exec(html);
    if (!start) {
      const next = html.indexOf('<', index + 1);
      const end = next < 0 ? html.length : next;
      parent.children.push(decodeHtmlEntities(html.slice(index, end)));
      index = end;
      continue;
    }

    const closing = start[1] === '/';
    const tag = start[2]!.toLowerCase();
    const attrs = new Map<string, string>();
    index = tagStart.lastIndex;
    while (index < html.length && html[index] !== '>' && !html.startsWith('/>', index)) {
      if (/\s/.test(html[index]!)) {
        index++;
        continue;
      }
      attribute.lastIndex = index;
      const match = attribute.exec(html);
      if (!match) {
        malformed = true;
        index++;
        continue;
      }
      const name = match[1]!.toLowerCase();
      if (!attrs.has(name)) attrs.set(name, decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? ''));
      index = attribute.lastIndex;
    }
    if (index >= html.length) { malformed = true; break; }
    const selfClosing = html.startsWith('/>', index);
    index += selfClosing ? 2 : 1;

    if (closing) {
      if (VOID_TAGS.has(tag)) continue;
      let openIndex = stack.length - 1;
      while (openIndex > 0 && stack[openIndex]!.tag !== tag) openIndex--;
      if (openIndex >= 1) {
        if (openIndex !== stack.length - 1) malformed = true;
        stack.length = openIndex;
      } else {
        malformed = true;
      }
      continue;
    }

    if (RAW_TAGS.has(tag)) {
      const end = new RegExp('</' + tag + '\\s*>', 'ig');
      end.lastIndex = index;
      if (!end.exec(html)) { malformed = true; break; }
      index = end.lastIndex;
      continue;
    }

    const classes = new Set((attrs.get('class') ?? '').split(/[\t\n\f\r ]+/).filter(Boolean));
    const element = { tag, attrs, classes, children: [], parent };
    parent.children.push(element);
    elements.push(element);
    if (!VOID_TAGS.has(tag) && !selfClosing) stack.push(element);
  }

  return { root, elements, malformed: malformed || stack.length > 1 };
};

const descendants = function* (element: HtmlElement): Generator<HtmlElement> {
  const pending = [...element.children].reverse();
  while (pending.length) {
    const node = pending.pop()!;
    if (typeof node === 'string') continue;
    yield node;
    for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]!);
  }
};

const textContent = (element: HtmlElement): string => {
  const out: string[] = [];
  const pending: HtmlNode[] = [element];
  while (pending.length) {
    const node = pending.pop()!;
    if (typeof node === 'string') {
      out.push(node);
      continue;
    }
    const separator = LINE_BREAK_TAGS.has(node.tag) ? '\n' : ' ';
    out.push(separator);
    pending.push(separator);
    for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]!);
  }
  return out.join('').split('\n').map((line) => line.replace(/[\t\r ]+/g, ' ').trim())
    .filter(Boolean).join('\n');
};

export const stripHtmlToText = (html: string): string => textContent(parseHtml(html).root);

const isItem = (el: HtmlElement) => el.classes.has('trade_item') || el.classes.has('econ_item');
const attr = (el: HtmlElement | undefined, name: string) => el?.attrs.get(name)?.trim() || null;
const firstImage = (el: HtmlElement | undefined) => el
  ? [...descendants(el)].find((node) => node.tag === 'img')
  : undefined;
const readText = (el: HtmlElement | undefined) => el ? textContent(el) : '';
const HEX_COLOR_RE = /#[0-9a-fA-F]{6}\b/;

const isNestedIn = (el: HtmlElement, stop: HtmlElement, predicate: (ancestor: HtmlElement) => boolean): boolean => {
  for (let parent = el.parent; parent && parent !== stop; parent = parent.parent) {
    if (predicate(parent)) return true;
  }
  return false;
};

const readTradeItems = (section: HtmlElement): { items: ConfirmationItemView[]; incomplete: boolean } => {
  const nodes = [...descendants(section)];
  const items = nodes.filter((el) => isItem(el) && !isNestedIn(el, section, isItem)).map((el) => {
    const image = firstImage(el);
    const amount = readText([...descendants(el)].find((child) => child.classes.has('item_amount')));
    return {
      name: attr(el, 'data-name') || attr(el, 'title') || attr(image, 'alt') ||
        textContent(el).replace(/\s+/g, ' ') || 'Steam Item',
      icon: sanitizeSteamImageUrl(attr(image, 'src')),
      rarityColor: attr(el, 'style')?.match(HEX_COLOR_RE)?.[0] ?? null,
      ...(amount ? { amount } : {}),
    };
  });

  // Preserve recognizable item images in unfamiliar markup and flag the result as partial.
  const unwrappedImages = nodes.filter((el) =>
    el.tag === 'img' && !isNestedIn(el, section, isItem) && !/avatar/i.test(attr(el, 'src') ?? ''));
  for (const image of unwrappedImages) {
    const icon = sanitizeSteamImageUrl(attr(image, 'src'));
    if (icon) items.push({ name: attr(image, 'title') || attr(image, 'alt') || 'Steam Item', icon, rarityColor: null });
  }
  return { items, incomplete: unwrappedImages.length > 0 };
};

export const parseConfirmationDetailsHtml = (
  html: string,
  confirmationId: string,
): ConfirmationDetailsView => {
  const { root, elements, malformed } = parseHtml(html);
  const byClass = (name: string) => elements.find((el) => el.classes.has(name));
  const trade = byClass('tradeoffer') ?? byClass('trade_offer') ?? byClass('tradeoffer_items') ?? byClass('mobileconf_trade_area');
  const lines = textContent(root).split('\n').filter(Boolean);

  if (trade) {
    const scope = trade.classes.has('tradeoffer_items') ? root : trade;
    const nodes = [...descendants(scope)];
    const sections = nodes.filter((el) => el.classes.has('tradeoffer_items'));
    const primary = sections.filter((el) => el.classes.has('primary') && !el.classes.has('secondary'));
    const secondary = sections.filter((el) => el.classes.has('secondary') && !el.classes.has('primary'));
    const give = primary.map(readTradeItems);
    const receive = secondary.map(readTradeItems);
    const inRecognizedSection = (el: HtmlElement) => primary.includes(el) || secondary.includes(el);
    const incomplete = malformed || primary.length !== 1 || secondary.length !== 1 ||
      sections.some((el) => !inRecognizedSection(el)) ||
      nodes.some((el) => isItem(el) && !isNestedIn(el, scope, inRecognizedSection)) ||
      [...give, ...receive].some((section) => section.incomplete);

    const header = byClass('tradeoffer_header') ?? byClass('mobileconf_trade_area');
    const partnerName = readText(byClass('tradeoffer_partner') ?? byClass('persona')) ||
      readText(header).split('\n')[0];
    const avatar = firstImage(byClass('tradeoffer_avatar') ?? byClass('playerAvatar'));
    const tradeMessage = readText(byClass('quote'));
    const tradeWarning = readText(byClass('tradeoffer_footer_warning') ?? byClass('mobileconf_warning'));
    return {
      id: confirmationId,
      kind: 'trade',
      ...(partnerName ? { partnerName } : {}),
      partnerAvatar: sanitizeSteamImageUrl(attr(avatar, 'src')),
      ...(tradeMessage ? { tradeMessage } : {}),
      ...(tradeWarning ? { tradeWarning } : {}),
      ...(incomplete ? { parseWarning: m(
        'Структура обмена изменилась. Список предметов может быть неполным.',
        'Unexpected trade layout. The item list may be incomplete.',
      ) } : {}),
      giveItems: give.flatMap((section) => section.items),
      receiveItems: receive.flatMap((section) => section.items),
      lines: lines.slice(0, 16),
    };
  }

  const prices = byClass('mobileconf_listing_prices');
  const listing = byClass('listing_item_details') ?? byClass('market_listing');
  if (prices || listing) {
    const listingField = (name: string) => readText(elements.find((el) => attr(el, 'id') === name) ?? byClass(name));
    const itemName = listingField('listing_item_name');
    const itemGame = listingField('listing_item_game');
    const [youReceive, buyerPays] = readText(prices).split('\n');
    return {
      id: confirmationId,
      kind: 'market',
      ...(itemName ? { itemName } : {}),
      ...(itemGame ? { itemGame } : {}),
      itemIcon: sanitizeSteamImageUrl(attr(firstImage(listing ?? root), 'src')),
      ...(youReceive ? { youReceive } : {}),
      ...(buyerPays ? { buyerPays } : {}),
      giveItems: [],
      receiveItems: [],
      lines: lines.slice(0, 16),
    };
  }

  return { id: confirmationId, kind: 'generic', giveItems: [], receiveItems: [], lines: lines.slice(0, 20) };
};

import type {
  ConfirmationDetailsView,
  ConfirmationItemView,
  ConfirmationKind,
} from '@shared/types';

const ALLOWED_STEAM_IMG_HOSTS = /(^|\.)steamstatic\.com$|^steamcdn-a\.akamaihd\.net$/i;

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

export const stripHtmlToText = (html: string): string =>
  decodeHtmlEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\r]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();

const extractAttr = (tag: string, name: string): string | null => {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = tag.match(re);
  return m ? decodeHtmlEntities(m[1] ?? m[2] ?? '').trim() || null : null;
};

const HEX_COLOR_RE = /#[0-9a-fA-F]{6}\b/;

const extractItemsFromBlock = (blockHtml: string): ConfirmationItemView[] => {
  const items: ConfirmationItemView[] = [];
  // Match individual trade_item / econ_item containers
  const itemRe =
    /<div\b[^>]*class="[^"]*\btrade_item\b[^"]*"[^>]*>([\s\S]*?)<\/div>(?=\s*(?:<div\b[^>]*class="[^"]*\btrade_item\b|<\/div>|$))/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRe.exec(blockHtml)) !== null) {
    const fullTag = match[0].slice(0, match[0].indexOf('>') + 1);
    const inner = match[1] ?? '';
    const style = extractAttr(fullTag, 'style') ?? '';
    const colorMatch = style.match(HEX_COLOR_RE);
    const imgMatch = inner.match(/<img\b[^>]*>/i);
    const imgSrc = imgMatch ? sanitizeSteamImageUrl(extractAttr(imgMatch[0], 'src')) : null;
    const altName = imgMatch ? extractAttr(imgMatch[0], 'alt') : null;
    const titleAttr = extractAttr(fullTag, 'data-name') ?? extractAttr(fullTag, 'title');
    const innerText = stripHtmlToText(inner).replace(/\s+/g, ' ').trim();
    const name = titleAttr || altName || innerText || 'Steam Item';

    const amountMatch = inner.match(/class="[^"]*item_amount[^"]*"[^>]*>([^<]+)</i);
    items.push({
      name,
      icon: imgSrc,
      rarityColor: colorMatch ? colorMatch[0] : null,
      ...(amountMatch?.[1]?.trim() ? { amount: decodeHtmlEntities(amountMatch[1].trim()) } : {}),
    });
  }

  // Fallback: pick item images if Steam uses nested tags inside trade_item
  if (items.length === 0) {
    const imgRe = /<img\b[^>]*>/gi;
    while ((match = imgRe.exec(blockHtml)) !== null) {
      const src = sanitizeSteamImageUrl(extractAttr(match[0], 'src'));
      if (!src || /avatar/i.test(src)) continue;
      const name =
        extractAttr(match[0], 'title') ??
        extractAttr(match[0], 'alt') ??
        'Steam Item';
      items.push({ name, icon: src, rarityColor: null });
    }
  }
  return items;
};

/**
 * Finds the inner HTML of the first `<div>` whose class contains `className`,
 * tracking nested `<div>` tags so complex trade boxes are sliced accurately.
 */
const extractDivByClass = (html: string, className: string, fromIndex = 0): string | null => {
  const openRe = new RegExp(`<div\\b[^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*>`, 'gi');
  openRe.lastIndex = fromIndex;
  const start = openRe.exec(html);
  if (!start) return null;

  let depth = 1;
  const tagRe = /<\/?div\b[^>]*>/gi;
  tagRe.lastIndex = start.index + start[0].length;
  let token: RegExpExecArray | null;
  while ((token = tagRe.exec(html)) !== null) {
    if (token[0].startsWith('</')) {
      depth--;
      if (depth === 0) {
        return html.slice(start.index + start[0].length, token.index);
      }
    } else if (!token[0].endsWith('/>')) {
      depth++;
    }
  }
  return html.slice(start.index + start[0].length);
};

/**
 * Strictly parses the HTML fragment returned by Steam's `/mobileconf/details/<id>`
 * into plain-text fields and allowlisted CDN image URLs (never rendered as raw HTML).
 */
export const parseConfirmationDetailsHtml = (
  html: string,
  confirmationId: string,
): ConfirmationDetailsView => {
  const safeHtml = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

  const isTrade =
    /\btradeoffer\b/i.test(safeHtml) ||
    /\btrade_offer\b/i.test(safeHtml) ||
    /\btradeoffer_items\b/i.test(safeHtml);

  if (isTrade) {
    const primaryBlock = extractDivByClass(safeHtml, 'primary');
    const secondaryBlock = extractDivByClass(safeHtml, 'secondary');
    const giveItems = primaryBlock ? extractItemsFromBlock(primaryBlock) : [];
    const receiveItems = secondaryBlock ? extractItemsFromBlock(secondaryBlock) : [];

    const headerBlock =
      extractDivByClass(safeHtml, 'tradeoffer_header') ??
      extractDivByClass(safeHtml, 'mobileconf_trade_area');
    const partnerNameMatch =
      safeHtml.match(/class="[^"]*tradeoffer_partner[^"]*"[^>]*>([\s\S]*?)<\/(?:div|span|a)>/i) ??
      safeHtml.match(/class="[^"]*persona[^"]*"[^>]*>([\s\S]*?)<\/(?:div|span|a)>/i);
    const partnerName = partnerNameMatch
      ? stripHtmlToText(partnerNameMatch[1]!)
      : headerBlock
        ? stripHtmlToText(headerBlock).split('\n')[0]
        : undefined;

    const avatarBlock =
      extractDivByClass(safeHtml, 'tradeoffer_avatar') ??
      extractDivByClass(safeHtml, 'playerAvatar');
    const avatarImg = avatarBlock?.match(/<img\b[^>]*>/i);
    const partnerAvatar = avatarImg
      ? sanitizeSteamImageUrl(extractAttr(avatarImg[0], 'src'))
      : null;

    const quoteBlock = extractDivByClass(safeHtml, 'quote');
    const tradeMessage = quoteBlock ? stripHtmlToText(quoteBlock) || undefined : undefined;

    const warnBlock =
      extractDivByClass(safeHtml, 'tradeoffer_footer_warning') ??
      extractDivByClass(safeHtml, 'mobileconf_warning');
    const tradeWarning = warnBlock ? stripHtmlToText(warnBlock) || undefined : undefined;

    const lines = stripHtmlToText(safeHtml)
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 16);

    return {
      id: confirmationId,
      kind: 'trade',
      ...(partnerName ? { partnerName } : {}),
      partnerAvatar,
      ...(tradeMessage ? { tradeMessage } : {}),
      ...(tradeWarning ? { tradeWarning } : {}),
      giveItems,
      receiveItems,
      lines,
    };
  }

  const isMarket =
    /\bmobileconf_listing_prices\b/i.test(safeHtml) ||
    /\bmarket_listing\b/i.test(safeHtml) ||
    /\blisting_item_details\b/i.test(safeHtml);

  if (isMarket) {
    const itemNameMatch =
      safeHtml.match(/id="listing_item_name"[^>]*>([\s\S]*?)<\/(?:span|div|h\d)>/i) ??
      safeHtml.match(/class="[^"]*listing_item_name[^"]*"[^>]*>([\s\S]*?)<\/(?:span|div|h\d)>/i);
    const itemGameMatch =
      safeHtml.match(/id="listing_item_game"[^>]*>([\s\S]*?)<\/(?:span|div)>/i) ??
      safeHtml.match(/class="[^"]*listing_item_game[^"]*"[^>]*>([\s\S]*?)<\/(?:span|div)>/i);

    const imgMatch = safeHtml.match(/<img\b[^>]*>/i);
    const itemIcon = imgMatch ? sanitizeSteamImageUrl(extractAttr(imgMatch[0], 'src')) : null;

    const priceBlock = extractDivByClass(safeHtml, 'mobileconf_listing_prices');
    const priceLines = priceBlock
      ? stripHtmlToText(priceBlock)
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    const allLines = stripHtmlToText(safeHtml)
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 16);

    return {
      id: confirmationId,
      kind: 'market',
      ...(itemNameMatch ? { itemName: stripHtmlToText(itemNameMatch[1]!) } : {}),
      ...(itemGameMatch ? { itemGame: stripHtmlToText(itemGameMatch[1]!) } : {}),
      itemIcon,
      ...(priceLines[0] ? { youReceive: priceLines[0] } : {}),
      ...(priceLines[1] ? { buyerPays: priceLines[1] } : {}),
      giveItems: [],
      receiveItems: [],
      lines: allLines,
    };
  }

  const lines = stripHtmlToText(safeHtml)
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 20);

  return {
    id: confirmationId,
    kind: 'generic',
    giveItems: [],
    receiveItems: [],
    lines,
  };
};

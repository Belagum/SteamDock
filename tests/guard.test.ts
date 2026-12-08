import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import test from 'node:test';
import {
  mapConfirmationKind,
  parseConfirmationDetailsHtml,
  sanitizeSteamImageUrl,
} from '../src/main/steam/guard-html';
import {
  decodeBase32ToBuffer,
  deriveDeviceId,
  formatMafileJson,
  generateConfirmationKey,
  generateMobileSessionSignature,
  generateSteamGuardCode,
  generateTokenRevokeSignature,
  getGuardEpochInfo,
  normalizeSecretToBase64,
  parseGuardInput,
  previewGuardInput,
} from '../src/main/steam/mafile';
import { inspectSteamJwt, isCmClientRefreshToken } from '../src/main/steam/token';

const makeFakeJwt = (payload: Record<string, unknown>): string => {
  const header = Buffer.from('{ "typ": "JWT", "alg": "EdDSA" }', 'utf8').toString('base64url');
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = Buffer.from('FAKE_SIGNATURE_BYTES_FOR_UNIT_TEST', 'utf8').toString('base64url');
  return `${header}.${body}.${sig}`;
};

const SECRET_BYTES = Buffer.from('0123456789abcdef0123456789abcdef01234567', 'hex');
const SECRET_B64 = SECRET_BYTES.toString('base64');
const SECRET_HEX = SECRET_BYTES.toString('hex');
const IDENTITY_B64 = Buffer.from('fedcba9876543210fedcba9876543210fedcba98', 'hex').toString('base64');

test('generateSteamGuardCode matches reference Steam TOTP formula & respects offsetSec', () => {
  const fixedNowMs = 1_700_000_010_000;
  const code = generateSteamGuardCode(SECRET_B64, fixedNowMs, 0);
  // Verified with steam-totp 2.1.2 at this timestamp.
  assert.equal(code, 'MPVRV');
  assert.match(code, /^[23456789BCDFGHJKMNPQRTVWXY]{5}$/);

  // Same result when passed as 40-char hex
  assert.equal(generateSteamGuardCode(SECRET_HEX, fixedNowMs, 0), code);

  // Offset by +30s produces identical code as advancing wall clock by +30s
  const nextByClock = generateSteamGuardCode(SECRET_B64, fixedNowMs + 30_000, 0);
  const nextByOffset = generateSteamGuardCode(SECRET_B64, fixedNowMs, 30);
  assert.equal(nextByOffset, nextByClock);
  assert.notEqual(nextByClock, code);
});

test('getGuardEpochInfo computes remaining seconds cleanly with negative/positive offsets', () => {
  const info = getGuardEpochInfo(1_700_000_010_000, 0); // 1700000010 % 30 === 0
  assert.equal(info.remainingSeconds, 30);
  const shifted = getGuardEpochInfo(1_700_000_010_000, 25);
  assert.equal(shifted.remainingSeconds, 5);
});

test('generateConfirmationKey matches steam-totp uint64BE + truncated 32-byte tag', () => {
  const unixSec = 1_710_000_123;
  const tag = 'conf';
  const expectedBuf = Buffer.concat([
    (() => {
      const b = Buffer.alloc(8);
      b.writeBigUInt64BE(BigInt(unixSec), 0);
      return b;
    })(),
    Buffer.from(tag, 'utf8'),
  ]);
  const expected = createHmac('sha1', Buffer.from(IDENTITY_B64, 'base64'))
    .update(expectedBuf)
    .digest('base64');
  assert.equal(generateConfirmationKey(IDENTITY_B64, unixSec, tag), expected);

  // Tags longer than 32 bytes truncate to 32 bytes (matches steam-totp)
  const longTag = 'details123456789012345678901234567890_extra';
  assert.equal(
    generateConfirmationKey(IDENTITY_B64, unixSec, longTag),
    generateConfirmationKey(IDENTITY_B64, unixSec, longTag.slice(0, 32)),
  );
});

test('generateMobileSessionSignature & generateTokenRevokeSignature match Valve byte layouts', () => {
  const version = 1;
  const clientId = '1234567890123456789';
  const steamId = '76561198000001337';
  const expectedMobBuf = Buffer.alloc(18);
  expectedMobBuf.writeUInt16LE(version, 0);
  expectedMobBuf.writeBigUInt64LE(BigInt(clientId), 2);
  expectedMobBuf.writeBigUInt64LE(BigInt(steamId), 10);
  const expectedMob = createHmac('sha256', SECRET_BYTES).update(expectedMobBuf).digest();
  assert.deepEqual(generateMobileSessionSignature(SECRET_B64, version, clientId, steamId), expectedMob);

  const tokenId = '9876543210987654321';
  const expectedTokBuf = Buffer.alloc(8);
  expectedTokBuf.writeBigUInt64LE(BigInt(tokenId), 0);
  const expectedTok = createHmac('sha256', SECRET_BYTES).update(expectedTokBuf).digest();
  assert.deepEqual(generateTokenRevokeSignature(SECRET_B64, tokenId), expectedTok);
});

test('deriveDeviceId is deterministic and formatted as android:uuid', () => {
  const sid = '76561198000001337';
  const did = deriveDeviceId(sid);
  assert.match(did, /^android:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(did, deriveDeviceId(sid));
  const sha = createHash('sha1').update(sid).digest('hex');
  assert.ok(did.startsWith(`android:${sha.slice(0, 8)}-`));
});

test('parseGuardInput & previewGuardInput handle SDA maFile, BOM, envelope, hex, otpauth, invalid', () => {
  const mobileJwt = makeFakeJwt({
    sub: '76561198000001337',
    aud: ['mobile', 'web', 'derive'],
    exp: 1_900_000_000,
  });
  const mafileJson = JSON.stringify({
    shared_secret: SECRET_B64,
    identity_secret: IDENTITY_B64,
    revocation_code: 'R54321',
    serial_number: '1122334455667788',
    token_gid: 'aabbccdd',
    account_name: 'kestrel_cs',
    device_id: 'android:11111111-2222-3333-4444-555555555555',
    server_time: 1_700_000_000,
    status: 1,
    Session: {
      SteamID: '76561198000001337',
      RefreshToken: mobileJwt,
    },
  });

  // With UTF-8 BOM
  const parsed = parseGuardInput('\uFEFF' + mafileJson);
  assert.ok(parsed);
  assert.equal(parsed.format, 'mafile');
  assert.equal(parsed.sharedSecret, SECRET_B64);
  assert.equal(parsed.identitySecret, IDENTITY_B64);
  assert.equal(parsed.revocationCode, 'R54321');
  assert.equal(parsed.accountName, 'kestrel_cs');
  assert.equal(parsed.steamId, '76561198000001337');
  assert.equal(parsed.sessionRefreshToken, mobileJwt);
  assert.equal(parsed.sessionTokenPlatform, 'mobile');

  const preview = previewGuardInput(mafileJson);
  assert.equal(preview.valid, true);
  assert.equal(preview.hasConfirmations, true);
  assert.equal(preview.hasRevocationCode, true);
  assert.equal(preview.hasSessionToken, true);
  assert.equal(preview.sessionTokenPlatform, 'mobile');

  // Nested envelope
  const env = parseGuardInput(JSON.stringify({ maFile: { shared_secret: SECRET_HEX } }));
  assert.ok(env);
  assert.equal(env.sharedSecret, SECRET_B64);

  // Bare base64 & hex
  assert.equal(parseGuardInput(SECRET_B64)?.format, 'shared_secret');
  assert.equal(parseGuardInput(SECRET_HEX)?.sharedSecret, SECRET_B64);
  assert.equal(normalizeSecretToBase64('short'), null);

  // otpauth:// URI (base32 for 20 bytes)
  const b32 = 'AEBAGBAFAYDQQCIKBMGA2DQPCAIREEYU'; // 20 bytes
  const decodedB32 = decodeBase32ToBuffer(b32);
  assert.ok(decodedB32 && decodedB32.length === 20);
  const otp = parseGuardInput(`otpauth://totp/Steam:demo_user?secret=${b32}&issuer=Steam`);
  assert.ok(otp);
  assert.equal(otp.format, 'otpauth');
  assert.equal(otp.accountName, 'demo_user');
  assert.equal(otp.sharedSecret, decodedB32.toString('base64'));

  // Invalid inputs
  assert.equal(parseGuardInput(''), null);
  assert.equal(parseGuardInput('not-a-secret'), null);
  assert.equal(parseGuardInput('{"foo":"bar"}'), null);
  assert.equal(previewGuardInput('garbage').valid, false);
});

test('formatMafileJson excludes RefreshToken by default and round-trips cleanly', () => {
  const mobileJwt = makeFakeJwt({
    sub: '76561198000001337',
    aud: ['mobile', 'derive'],
  });
  const baseGuard = {
    sharedSecret: SECRET_B64,
    identitySecret: IDENTITY_B64,
    deviceId: 'android:11111111-2222-3333-4444-555555555555',
    revocationCode: 'R99999',
    serialNumber: '123456',
    tokenGid: 'deadbeef',
    secret1: null,
    uri: null,
    accountName: 'player_one',
    steamId: '76561198000001337',
    serverTime: 1_700_000_000,
    status: 1,
    mobileRefreshToken: mobileJwt,
  };

  const withoutSession = formatMafileJson(baseGuard, { includeSession: false });
  assert.ok(!withoutSession.includes(mobileJwt));
  const reparsedNoSess = parseGuardInput(withoutSession);
  assert.ok(reparsedNoSess);
  assert.equal(reparsedNoSess.sharedSecret, SECRET_B64);
  assert.equal(reparsedNoSess.identitySecret, IDENTITY_B64);
  assert.equal(reparsedNoSess.sessionRefreshToken, null);

  const withSession = formatMafileJson(baseGuard, { includeSession: true });
  assert.ok(withSession.includes(mobileJwt));
  assert.equal(parseGuardInput(withSession)?.sessionRefreshToken, mobileJwt);
});

test('inspectSteamJwt detects platform audience and refresh vs access token', () => {
  const clientRt = makeFakeJwt({ sub: '76561198000001337', aud: ['client', 'derive'], exp: 1800000000 });
  const mobileRt = makeFakeJwt({ sub: '76561198000001337', aud: ['mobile', 'web', 'derive'] });
  const webRt = makeFakeJwt({ sub: '76561198000001337', aud: ['web', 'derive'] });
  const mobileAt = makeFakeJwt({ sub: '76561198000001337', aud: ['mobile', 'web'] });

  assert.deepEqual(inspectSteamJwt(clientRt)?.platform, 'client');
  assert.equal(inspectSteamJwt(clientRt)?.isRefresh, true);
  assert.equal(inspectSteamJwt(clientRt)?.expMs, 1_800_000_000_000);
  assert.equal(inspectSteamJwt(mobileRt)?.platform, 'mobile');
  assert.equal(inspectSteamJwt(webRt)?.platform, 'web');
  assert.equal(inspectSteamJwt(mobileAt)?.platform, 'mobile');
  assert.equal(inspectSteamJwt(mobileAt)?.isRefresh, false);
});

test('sanitizeSteamImageUrl strictly enforces HTTPS Steam CDN allowlist', () => {
  assert.ok(sanitizeSteamImageUrl('https://community.fastly.steamstatic.com/economy/image/abc'));
  assert.ok(sanitizeSteamImageUrl('https://avatars.steamstatic.com/1234_medium.jpg'));
  assert.ok(sanitizeSteamImageUrl('https://steamcdn-a.akamaihd.net/apps/730/icons/a.png'));
  assert.equal(sanitizeSteamImageUrl('http://avatars.steamstatic.com/1234.jpg'), null);
  assert.equal(sanitizeSteamImageUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeSteamImageUrl('data:image/svg+xml,<svg/>'), null);
  assert.equal(sanitizeSteamImageUrl('https://evil-steamstatic.com/x.png'), null);
  assert.equal(sanitizeSteamImageUrl('https://steamstatic.com/x.png'), null);
  assert.equal(sanitizeSteamImageUrl('https://evil.com/?u=steamstatic.com'), null);
});

test('parseConfirmationDetailsHtml extracts trade, market, and strips scripts/XSS safely', () => {
  const tradeHtml = `
    <script>alert("xss")</script>
    <div class="tradeoffer">
      <div class="tradeoffer_avatar"><img src="https://avatars.steamstatic.com/p.jpg" /></div>
      <div class="tradeoffer_partner">s1mple &amp; co</div>
      <div class="quote">GL &amp; HF!</div>
      <div class="tradeoffer_items primary">
        <div class="trade_item" style="border-color: #EB4B4B" data-name="&#x2605; Karambit | Fade">
          <img src="https://community.fastly.steamstatic.com/economy/image/k1" onerror="alert(1)" />
        </div>
      </div>
      <div class="tradeoffer_items secondary">
        <div class="trade_item" style="border-color: #D32CE6" title="AK-47 | Redline">
          <img src="https://evil.example/tracker.png" />
        </div>
      </div>
    </div>
  `;
  const trade = parseConfirmationDetailsHtml(tradeHtml, '101');
  assert.equal(trade.kind, 'trade');
  assert.equal(trade.partnerName, 's1mple & co');
  assert.equal(trade.partnerAvatar, 'https://avatars.steamstatic.com/p.jpg');
  assert.equal(trade.tradeMessage, 'GL & HF!');
  assert.equal(trade.giveItems.length, 1);
  assert.equal(trade.giveItems[0]!.name, '★ Karambit | Fade');
  assert.equal(trade.giveItems[0]!.rarityColor, '#EB4B4B');
  assert.equal(
    trade.giveItems[0]!.icon,
    'https://community.fastly.steamstatic.com/economy/image/k1',
  );
  assert.equal(trade.receiveItems.length, 1);
  assert.equal(trade.receiveItems[0]!.name, 'AK-47 | Redline');
  assert.equal(trade.receiveItems[0]!.icon, null); // Blocked non-Steam CDN host
  assert.ok(!trade.lines.some((l) => l.includes('alert')));

  const marketHtml = `
    <div class="listing_item_details">
      <img src="https://community.cloudflare.steamstatic.com/economy/image/awp" />
      <span id="listing_item_name">AWP | Atheris (MW)</span>
      <span id="listing_item_game">Counter-Strike 2</span>
      <div class="mobileconf_listing_prices">
        <div>You receive: $12.35</div>
        <div>Buyer pays: $14.20</div>
      </div>
    </div>
  `;
  const market = parseConfirmationDetailsHtml(marketHtml, '202');
  assert.equal(market.kind, 'market');
  assert.equal(market.itemName, 'AWP | Atheris (MW)');
  assert.equal(market.itemGame, 'Counter-Strike 2');
  assert.equal(market.youReceive, 'You receive: $12.35');
  assert.equal(market.buyerPays, 'Buyer pays: $14.20');

  assert.equal(mapConfirmationKind(2), 'trade');
  assert.equal(mapConfirmationKind(3), 'market');
  assert.equal(mapConfirmationKind(9), 'api_key');
  assert.equal(mapConfirmationKind(11), 'family');
});

test('CM accepts only Steam-issued client refresh tokens, including dual-audience tokens', () => {
  const sub = '76561198000001337';
  assert.equal(isCmClientRefreshToken(makeFakeJwt({ sub, iss: 'steam', aud: ['mobile', 'derive'] })), false);
  assert.equal(isCmClientRefreshToken(makeFakeJwt({ sub, iss: 'other', aud: ['client', 'derive'] })), false);
  assert.equal(isCmClientRefreshToken(makeFakeJwt({ sub, iss: 'steam', aud: ['client'] })), false);
  assert.equal(isCmClientRefreshToken(makeFakeJwt({ sub, iss: 'steam', aud: ['mobile', 'client', 'derive'] })), true);
});

test('trade parser scopes exact class tokens, ignores comments, and keeps items before trailing elements', () => {
  const html = [
    '<div class="tradeoffer">',
    '<!-- <div class="tradeoffer_items primary"><div class="trade_item" title="fake"></div></div> -->',
    '<div class="tradeoffer_items unrelated-primary"><div class="trade_item" title="unrelated"></div></div>',
    '<div class="tradeoffer_items primary">',
    '<div class="trade_item" data-name="Knife > 100%" style="border-color:#AABBCC">',
    '<div><img src="https://steamstatic.com/x"><span class="item_amount">2</span></div></div>',
    '<div class="footer">Trailing element</div></div>',
    '<div class="tradeoffer_items secondary"><div class="trade_item" title="Other"></div></div>',
    '</div><div class="trade_item" title="outside"></div>',
  ].join('');
  const parsed = parseConfirmationDetailsHtml(html, '303');
  assert.equal(parsed.kind, 'trade');
  assert.deepEqual(parsed.giveItems, [{ name: 'Knife > 100%', icon: null, rarityColor: '#AABBCC', amount: '2' }]);
  assert.deepEqual(parsed.receiveItems.map((item) => item.name), ['Other']);
  assert.ok(parsed.parseWarning);
  assert.ok(!parsed.lines.some((line) => /fake|outside/.test(line)));
});

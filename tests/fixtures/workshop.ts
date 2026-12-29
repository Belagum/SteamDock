import type SteamUser from 'steam-user';

// Local, deliberately unsigned fixture for the webSession event of a newly logged-on client.
export const webCookies = (steamId: string, subject = steamId) => {
  const payload = Buffer.from(JSON.stringify({ sub: subject, aud: ['client'] })).toString('base64url');
  return [
    `steamLoginSecure=${steamId}%7C%7Ctest.${payload}.unsigned`,
    'sessionid=testSession',
    'clientsessionid=notneeded',
  ];
};

export const emitWebSession = (client: SteamUser, steamId: string) =>
  client.emit('webSession', 'testSession', webCookies(steamId));

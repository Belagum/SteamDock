declare module 'steam-user' {
  import type { EventEmitter } from 'node:events';

  interface SteamIDLike {
    accountid: number;
    getSteamID64(): string;
    toString(): string;
  }

  interface UnifiedRpcHeader {
    proto?: { eresult?: number; error_message?: string };
    eresult?: number;
    error_message?: string;
  }

  interface LogOnDetails {
    accountName?: string;
    password?: string;
    twoFactorCode?: string;
    refreshToken?: string;
    machineName?: string;
    autoRelogin?: boolean;
    dontRememberMachine?: boolean;
  }

  interface SteamUserOptions {
    autoRelogin?: boolean;
    enablePicsCache?: boolean;
    changelistUpdateInterval?: number;
    dataDirectory?: string | null;
  }

  export default class SteamUser extends EventEmitter {
    static EResult: Record<string, number>;
    static EPersonaState: Record<string, number>;

    steamID: SteamIDLike | null;

    constructor(options?: SteamUserOptions);
    logOn(details: LogOnDetails): void;
    logOff(): void;
    webLogOn(): void;
    setPersona(state: number, name?: string): void;
    gamesPlayed(apps: number[], force?: boolean): void;
    sendToGC(
      appid: number,
      msgType: number,
      protoBufHeader: Record<string, unknown> | null,
      payload: Buffer,
      callback?: (appid: number, msgType: number, payload: Buffer) => void,
    ): void;
    _sendUnified(
      methodName: string,
      methodData: Record<string, unknown>,
      callback?: (body: Record<string, unknown>, hdr?: UnifiedRpcHeader) => void,
    ): void;
  }
}

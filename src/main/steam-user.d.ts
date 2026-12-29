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
    logonID?: number;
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
    static EMsg: Record<string, number>;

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
    _send(
      header: { msg: number; proto: { target_job_name: string } },
      data: Buffer,
      callback: (body: Buffer | { toBuffer(): Buffer }, header?: UnifiedRpcHeader) => void,
    ): void;
  }
}

declare module 'steam-user/protobufs/generated/_load.js' {
  interface Message<T> {
    encode(data: T): { finish(): Buffer };
    decode(bytes: Uint8Array): unknown;
    toObject(message: unknown, options: { longs: StringConstructor }): T;
  }

  interface UserFiles {
    total?: number;
    startindex?: number;
    publishedfiledetails?: Array<{ publishedfileid?: string; consumer_appid?: number; result?: number }>;
  }

  const schema: {
    CMsgProtoBufHeader: Message<{
      steamid?: string;
      client_sessionid?: number;
      jobid_source?: string;
      jobid_target?: string;
      target_job_name?: string;
      eresult?: number;
    }>;
    CPublishedFile_GetUserFiles_Request: Message<{
      steamid: string;
      type: string;
      appid?: number;
      page: number;
      numperpage: number;
      sortmethod?: string;
      cache_max_age_seconds: number;
      return_vote_data: boolean;
      return_kv_tags: boolean;
    }>;
    CPublishedFile_GetUserFiles_Response: Message<UserFiles>;
    CPublishedFile_Unsubscribe_Request: Message<{
      publishedfileid: string;
      appid?: number;
      list_type: number;
      notify_client: boolean;
    }>;
    CPublishedFile_Unsubscribe_Response: Message<Record<string, never>>;
  };
  export default schema;
}

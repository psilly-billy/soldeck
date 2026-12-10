export declare const NEXT_PRODUCTION_ENV_FILES: readonly string[];
export declare const DEVELOPMENT_ONLY_ENV_FILES: readonly string[];
export declare const SERVER_COMMANDS: ReadonlySet<string>;
export declare const COMMANDS: ReadonlySet<string>;
export declare function serverArguments(args: readonly string[]):
  | { args: string[]; hostname: string; error?: undefined }
  | { error: string; args?: undefined; hostname?: undefined };

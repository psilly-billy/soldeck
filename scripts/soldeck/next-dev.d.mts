export declare const NEXT_PRODUCTION_ENV_FILES: readonly string[];
export declare const DEVELOPMENT_ONLY_ENV_FILES: readonly string[];
export declare const SERVER_COMMANDS: ReadonlySet<string>;
export declare const COMMANDS: ReadonlySet<string>;
export declare function serverArguments(args: readonly string[]):
  | { args: string[]; hostname: string; error?: undefined }
  | { error: string; args?: undefined; hostname?: undefined };
/** The values of the repo-root .env, or none when `SOLDECK_ROOT_ENV=off`. */
export declare function rootEnvValues(rootDir: string, processEnv?: Record<string, string | undefined>): Record<string, string>;

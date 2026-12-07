export type EnvValues = Record<string, string>;

export declare const NEXT_DEV_ENV_FILES: readonly string[];
export declare function parseEnvText(text: string): EnvValues;
export declare function readEnvFile(path: string): EnvValues;
export declare function rootEnvOverlay(
  rootValues: EnvValues,
  appValues: EnvValues,
  processEnv: Record<string, string | undefined>,
): EnvValues;
export declare function readAppEnvValues(appDir: string, files?: readonly string[]): EnvValues;
export declare function loadRootEnv(rootDir: string, processEnv?: Record<string, string | undefined>): EnvValues;

import type { IncomingMessage, Server, ServerResponse } from 'node:http';

export declare function maintenancePagePolicy(html: string): string;
export declare function cookieMatchesHash(header: string | undefined, keyHash: string): boolean;
export declare function isLoopbackHost(host: string | undefined, port: number): boolean;
export declare function maintenanceHandler(input: {
  port: number; keyHash: string; html: string; readStatus: () => unknown;
}): (request: IncomingMessage, response: ServerResponse) => void;
export declare function startMaintenanceServer(input: {
  host?: string; port: number; keyHash: string; html: string; readStatus: () => unknown; bindTimeoutMs?: number;
}): Promise<{ server: Server; close(): Promise<void> }>;

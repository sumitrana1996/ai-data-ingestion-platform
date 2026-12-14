/** Minimal JSON-RPC 2.0 types and helpers for the MCP endpoint. */

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

export const RPC = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
} as const;

export function rpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: '2.0' as const, id, result };
}

export function rpcError(id: JsonRpcId | null, code: number, message: string, data?: unknown) {
  return { jsonrpc: '2.0' as const, id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

/** Narrows an arbitrary parsed body to one JSON-RPC message (request or notification). */
export function asRequest(body: unknown): JsonRpcRequest | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (b['jsonrpc'] !== '2.0' || typeof b['method'] !== 'string') return null;
  const id = b['id'];
  if (id !== undefined && typeof id !== 'string' && typeof id !== 'number') return null;
  return { jsonrpc: '2.0', method: b['method'], ...(id === undefined ? {} : { id }), params: b['params'] };
}

/** True for a JSON-RPC response (has id and result/error, no method); the server just acknowledges those. */
export function isResponse(body: unknown): boolean {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  return b['method'] === undefined && b['id'] !== undefined && ('result' in b || 'error' in b);
}

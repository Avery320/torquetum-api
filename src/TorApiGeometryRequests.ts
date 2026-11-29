import type { TorApiRequest, TorApiResponse } from './TorApiBridge.js';

interface GeometryDiagnostic {
  readonly path?: readonly number[];
  readonly itemIndex?: number;
  readonly field?: string;
  readonly reason?: string;
}

export class GeometryAccessError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly diagnostic?: GeometryDiagnostic) {
    super(message);
  }
}

/** The bytes and strong ETag of one published output revision. */
export interface GeometryDelivery {
  readonly body: Uint8Array;
  readonly etag: string;
}

export interface TorApiGeometryExchange<Prepared> {
  read(id: string): GeometryDelivery | undefined;
  acknowledge(id: string, etag: string): void;
  prepare(body: Uint8Array, signal: AbortSignal): Promise<Prepared>;
  stage(id: string, prepared: Prepared, byteLength: number): void;
}

type ErrorDetail = GeometryDiagnostic & { code: string; message: string; requestId?: string };
type ReceiptResult = { httpStatus: 200; id: string }
  | { httpStatus: number; error: ErrorDetail };

interface Receipt {
  readonly fingerprint: string;
  result?: ReceiptResult;
}

export type TorApiReceipts = Map<string, Receipt>;
interface CollectionAccess {
  readonly receipts: TorApiReceipts;
  readonly abort: AbortController;
}

type AccessGeometry<Prepared> = (mode: 'read' | 'write') => TorApiGeometryExchange<Prepared>;

const MAX_REQUESTS_PER_GRANT = 512;
const WRITE_TIMEOUT_MS = 60_000;

function requireReceipt(receipt: Receipt | undefined): Receipt {
  if (!receipt) throw new GeometryAccessError(404, 'REQUEST_UNKNOWN', 'There is no receipt for this request.');
  return receipt;
}

function geometryError(cause: unknown, requestId?: string): TorApiResponse & { body: { error: ErrorDetail } } {
  const known = cause instanceof GeometryAccessError;
  return {
    status: known ? cause.status : 422, body: { error: {
      code: known ? cause.code : 'INVALID_GEOMETRY',
      message: known ? cause.message : 'Asterism could not exchange the geometry collection.',
      ...(requestId ? { requestId } : {}),
      ...(known ? cause.diagnostic : undefined),
    } },
  };
}

/** A Project holds at most one admitted write, with receipts owned by individual grants. */
export class TorApiGeometryRequests<Prepared> {
  private busy = false;

  handle(
    request: TorApiRequest, access: AccessGeometry<Prepared>,
    { receipts, abort: { signal } }: CollectionAccess,
  ): TorApiResponse {
    try {
      const { portId, ifMatch, body, bodySha256 } = request;
      if (request.route === 'asterism-output' || request.route === 'asterism-acknowledgement') {
        if (!portId || request.requestId) throw new GeometryAccessError(400, 'INVALID_REQUEST', 'An exchange ID is required.');
        const geometry = access('read');
        if (request.route === 'asterism-acknowledgement') {
          // A read grant can acknowledge a specific published revision.
          if (!ifMatch) throw new GeometryAccessError(428, 'PRECONDITION_REQUIRED', 'Provide the delivery ETag.');
          geometry.acknowledge(portId, ifMatch);
          return { status: 204 };
        }
        const delivery = geometry.read(portId);
        if (!delivery) throw new GeometryAccessError(409, 'OUTPUT_UNAVAILABLE', 'There is no pending geometry for this ID.');
        return { status: 200, ...delivery };
      }
      const id = request.requestId;
      if (!id) throw new GeometryAccessError(400, 'INVALID_REQUEST', 'A request ID is required.');
      if (request.route === 'receipt') {
        const { result } = requireReceipt(receipts.get(id));
        const state = !result ? 'pending' : 'error' in result ? 'rejected' : 'committed';
        return { status: 200, body: { requestId: id, state, result },
          ...(!result ? { retryAfterSeconds: 1 } : {}) };
      }
      if (request.route !== 'asterism-input' || !portId || !bodySha256) {
        throw new GeometryAccessError(400, 'INVALID_REQUEST', 'An exchange ID and a Collection are required.');
      }
      // Keep enough information to recognize retries after the original body has been released.
      const fingerprint = `${portId}:${bodySha256}`;
      const accepted = { status: 202, body: { requestId: id }, retryAfterSeconds: 1 };
      const previous = receipts.get(id);
      if (previous) {
        if (previous.fingerprint !== fingerprint) {
          throw new GeometryAccessError(409, 'REQUEST_ID_CONFLICT', 'This request ID already describes a different write.');
        }
        return accepted;
      }
      const geometry = access('write');
      if (this.busy) return {
        ...geometryError(new GeometryAccessError(429, 'CAPACITY_EXCEEDED', 'A write is already in progress.'), id),
        retryAfterSeconds: 1,
      };
      if (receipts.size >= MAX_REQUESTS_PER_GRANT) {
        throw new GeometryAccessError(429, 'PAIRING_LIMIT', 'This pairing has reached its receipt limit.');
      }
      const receipt: Receipt = { fingerprint };
      receipts.set(id, receipt);
      this.busy = true;
      const deadline = AbortSignal.timeout(WRITE_TIMEOUT_MS);
      const operation = AbortSignal.any([signal, deadline]);
      // Preparation may transfer the body buffer to the worker and detach this view.
      const byteLength = body.byteLength;
      void (async () => {
        try {
          // Let the bridge send the acceptance before processing the payload.
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          operation.throwIfAborted();
          const prepared = await geometry.prepare(body, operation);
          operation.throwIfAborted();
          // Preparation can outlast the write grant or a change in Project access.
          access('write').stage(portId, prepared, byteLength);
          receipt.result = { httpStatus: 200, id: portId };
        } catch (cause) {
          const failure = geometryError(deadline.aborted
            ? new GeometryAccessError(504, 'TRANSFER_TIMEOUT', 'Processing the collection timed out.') : cause, id);
          receipt.result = { httpStatus: failure.status, error: failure.body.error };
        } finally {
          // Hold admission until preparation and any in-flight native work have settled.
          this.busy = false;
        }
      })();
      return accepted;
    } catch (cause) {
      return geometryError(cause, request.requestId);
    }
  }
}

import { expect, it, onTestFinished, vi } from 'vitest';
import fixture from '../fixtures/connection.json';
import basicCollection from '../fixtures/geometry-collection-basic.json';
import { TorApiBridge, type TorApiRequest } from '../src/TorApiBridge.js';
import { GeometryAccessError, type GeometryDelivery, type TorApiGeometryExchange } from '../src/TorApiGeometryRequests.js';
import { ProjectTorApiSession, type ProjectTorApiAccess } from '../src/ProjectTorApiSession.js';
import bridgeFixture from './fixtures/bridge.json';

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const collection = (x: number) => ({
  ...basicCollection,
  branches: [{ path: [0], items: [{ kind: 'point', position: [x, 0, 0] }] }],
});
const error = (status: number, code: string) => ({ status, body: { error: { code } } });
const geometryLimits = { maxBranches: 4, maxPathDepth: 2, maxItems: 8, maxVertices: 16, maxTriangles: 12 };
const { maxBodyBytes } = bridgeFixture.bootstrap;

async function setup(storage?: Storage, projectId = 'source') {
  let output: GeometryDelivery | undefined;
  let staged: unknown;
  const exchange: TorApiGeometryExchange<unknown> = {
    read: () => output,
    acknowledge(_id, tag) {
      if (output && output.etag !== tag) throw new GeometryAccessError(412, 'STALE_REVISION', 'Output changed');
      output = undefined;
    },
    async prepare(body) { return JSON.parse(new TextDecoder().decode(body)); },
    stage(_id, prepared) { staged = prepared; },
  };
  const replace = vi.spyOn(exchange, 'stage');
  const state = {
    projectId, projectName: 'Source', busy: false,
    mode: 'standalone' as ProjectTorApiAccess, exchange: () => exchange,
  };
  let handler!: Parameters<TorApiBridge['register']>[2];
  const session = new ProjectTorApiSession({
    register: async (_id, _projectId, listener) => {
      handler = listener;
      return { endpoint: bridgeFixture.bootstrap.endpoint, maxBodyBytes, locator: 'b'.repeat(64), unregister() {} };
    },
  }, () => state, () => {}, () => crypto.randomUUID(), geometryLimits, storage);
  onTestFinished(() => session.dispose());

  async function pair(readOnly = false, remember?: string) {
    const originalMode = state.mode;
    if (readOnly) state.mode = 'shared-read';
    await session.updateAvailability();
    const code = session.settings().inviteCode.split('.')[1]!;
    const { invite } = JSON.parse(atob(code.replaceAll('-', '+').replaceAll('_', '/')));
    const response = await handler({ route: 'pair', body: bytes({
      credential: invite, clientName: 'Independent client', remember,
    }) });
    state.mode = originalMode;
    expect(response.status).toBe(200);
    const { kinds, collectionVersions } = fixture.pair.response.body;
    expect(response.body).toMatchObject({ kinds, collectionVersions, canWrite: !readOnly, limits: { ...geometryLimits, maxBodyBytes } });
    return (response.body as { accessToken: string }).accessToken;
  }
  const token = await pair();
  const send = (request: TorApiRequest, bearer = token) => handler({ ...request, bearer });
  const get = (request: Omit<TorApiRequest, 'body'>, bearer?: string) => send({ ...request, body: new Uint8Array() }, bearer);
  const read = (bearer?: string) => get({ route: 'asterism-output', portId: 'out' }, bearer);
  const acknowledge = (ifMatch: string, bearer?: string) => get({ route: 'asterism-acknowledgement', portId: 'out', ifMatch }, bearer);
  const receipt = (requestId: string, bearer?: string) => get({ route: 'receipt', requestId }, bearer);
  const written = async (id: string, status = 200) => vi.waitFor(async () => {
    const response = await receipt(id);
    expect(response).toMatchObject({ status: 200, body: { result: { httpStatus: status } } });
    return response.body as { result: { httpStatus: number; id?: string; error?: { code: string } } };
  });
  async function write(x: number, portId = 'in'): Promise<TorApiRequest & { requestId: string }> {
    const body = bytes(collection(x));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', body));
    return {
      route: 'asterism-input', body, portId, requestId: crypto.randomUUID(),
      bodySha256: Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(''),
    };
  }
  function holdDecode() {
    const prepare = exchange.prepare.bind(exchange);
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    vi.spyOn(exchange, 'prepare').mockImplementationOnce(async (...args) => {
      enter();
      await gate;
      return prepare(...args);
    });
    return { entered, resume };
  }
  return {
    state, get, pair, send, replace, write, read, acknowledge, receipt, written, holdDecode, session,
    resume: (credentialHash: string) => handler({
      route: 'pair', body: bytes({ credential: 'synthetic proof', clientName: 'Reconnect' }), credentialHash,
    }),
    reconnect: () => { session.invalidate(); return pair(); },
    publish: () => (output = { body: bytes(staged), etag: `"${crypto.randomUUID()}"` }),
  };
}

it('admits one write, returns the same receipt on retry and keeps receipts private to the grant', async () => {
  const app = await setup();
  const first = await app.write(1, 'not-a-node');
  const next = await app.write(2);
  const { resume } = app.holdDecode();
  const accepted = await app.send(first);
  expect(accepted).toEqual({ status: 202, body: { requestId: first.requestId }, retryAfterSeconds: 1 });
  expect(await app.send(first)).toEqual(accepted);
  expect(await app.send({ ...next, requestId: first.requestId })).toMatchObject(error(409, 'REQUEST_ID_CONFLICT'));
  expect(await app.send(next)).toMatchObject(error(429, 'CAPACITY_EXCEEDED'));
  expect(await app.read()).toMatchObject(error(409, 'OUTPUT_UNAVAILABLE'));
  const reader = await app.pair(true);
  expect(await app.send(next, reader)).toMatchObject(error(403, 'READ_ONLY'));
  expect(await app.receipt(first.requestId, reader)).toMatchObject(error(404, 'REQUEST_UNKNOWN'));

  resume();
  const { result } = await app.written(first.requestId);
  expect(result).toMatchObject({ id: 'not-a-node' });
  expect(await app.send(first)).toEqual(accepted);
  expect(app.replace).toHaveBeenCalledOnce();
});

it('rechecks authorization before publishing a decoded delivery', async () => {
  const app = await setup();
  const request = await app.write(1);
  const { entered, resume } = app.holdDecode();
  expect(await app.send(request)).toMatchObject({ status: 202 });
  await entered;
  app.state.mode = 'shared-read';
  resume();
  expect((await app.written(request.requestId, 403)).result).toMatchObject({ error: { code: 'READ_ONLY' } });
  expect(app.replace).not.toHaveBeenCalled();
  expect(await app.read()).toMatchObject(error(409, 'OUTPUT_UNAVAILABLE'));
});

it('releases admission only after the old connection has cleaned up', async () => {
  const app = await setup();
  const first = await app.write(1);
  const { entered, resume } = app.holdDecode();
  expect(await app.send(first)).toMatchObject({ status: 202 });
  await entered;
  try {
    const token = await app.reconnect();
    const next = await app.write(1.493);
    expect(await app.send(next, token)).toMatchObject(error(429, 'CAPACITY_EXCEEDED'));
    resume();
    await vi.waitFor(async () => {
      expect(await app.send(next, token)).toMatchObject({ status: 202 });
    });
    await vi.waitFor(async () => {
      expect(await app.receipt(next.requestId, token)).toMatchObject({ status: 200, body: { state: 'committed' } });
    });
    expect(await app.read()).toMatchObject(error(401, 'PAIRING_REQUIRED'));
  } finally {
    resume();
  }
  expect(app.replace).toHaveBeenCalledOnce();
});

it('releases only the acknowledged output revision independently of input writes', async () => {
  const app = await setup();
  const first = await app.write(1);
  await app.send(first);
  await app.written(first.requestId);
  expect(await app.read()).toMatchObject(error(409, 'OUTPUT_UNAVAILABLE'));
  const firstOutput = app.publish();
  const reader = await app.pair(true);
  expect(await app.read(reader)).toEqual({ status: 200, body: bytes(collection(1)), etag: firstOutput.etag });

  const next = await app.write(1.493);
  await app.send(next);
  await app.written(next.requestId);
  const nextOutput = app.publish();
  expect(await app.acknowledge(firstOutput.etag, reader)).toMatchObject(error(412, 'STALE_REVISION'));
  expect(await app.read(reader)).toEqual({ status: 200, body: bytes(collection(1.493)), etag: nextOutput.etag });
  expect(await app.acknowledge(nextOutput.etag, reader)).toEqual({ status: 204 });
  expect(await app.acknowledge(nextOutput.etag, reader)).toEqual({ status: 204 });
  expect(await app.read(reader)).toMatchObject(error(409, 'OUTPUT_UNAVAILABLE'));
});

it('renews an expired remembered grant across Project restarts and revokes it independently', async () => {
  const entries = new Map<string, string>();
  const storage = {
    get length() { return entries.size; },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
    removeItem: (key: string) => { entries.delete(key); },
    clear: () => entries.clear(),
  } satisfies Storage;
  const proof = 'a'.repeat(64);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const app = await setup(storage);
    const original = await app.pair(false, proof);
    expect(original).toMatch(/^[\w-]{64}$/u);
    const [record] = app.session.settings().grants;
    expect(record).toBeDefined();
    vi.setSystemTime(Date.now() + 60_000);
    expect(await app.get({ route: 'project' }, original)).toMatchObject({ status: 200 });
    const lastUsedAt = Date.now();
    vi.setSystemTime(Date.now() + 8 * 60 * 60_000);
    expect(await app.get({ route: 'project' }, original)).toMatchObject(error(401, 'PAIRING_REQUIRED'));
    expect(JSON.parse([...entries.values()][0]!)).toMatchObject({ lastUsedAt });
    app.session.dispose();

    const otherProject = await setup(storage, 'another-project');
    expect(await otherProject.resume(proof)).toMatchObject(error(401, 'INVITE_INVALID'));
    const reopened = await setup(storage);
    expect(await reopened.resume('c'.repeat(64))).toMatchObject(error(401, 'INVITE_INVALID'));
    reopened.state.mode = 'shared-read';
    const renewed = await reopened.resume(proof);
    expect(renewed).toMatchObject({ status: 200, body: {
      projectId: 'source', grantId: record!.id, locator: 'b'.repeat(64), canRead: true, canWrite: false,
    } });
    expect(JSON.parse([...entries.values()][0]!)).toMatchObject({ lastUsedAt: Date.now() });
    const current = (renewed.body as { accessToken: string }).accessToken;
    expect(current).toMatch(/^[\w-]{64}$/u);
    expect(current).not.toBe(original);
    expect(await reopened.get({ route: 'project' }, current)).toMatchObject({ status: 200 });
    reopened.session.revoke(record!.id);
    expect(await reopened.resume(proof)).toMatchObject(error(401, 'INVITE_INVALID'));
    expect(await reopened.get({ route: 'project' }, current)).toMatchObject(error(401, 'PAIRING_REQUIRED'));
    expect(await reopened.get({ route: 'project' })).toMatchObject({
      status: 200, body: { projectId: 'source', canRead: true },
    });
  } finally {
    vi.useRealTimers();
  }
});

it('uses one Studio socket and dispatches a V0.0 request only to its owning Project', async () => {
  class TestSocket extends EventTarget {
    readonly OPEN = 1;
    readyState: 1 | 3 = 1;
    binaryType: BinaryType = 'blob';
    send = vi.fn<WebSocket['send']>();

    receive(data: string | ArrayBuffer): void {
      this.dispatchEvent(new MessageEvent('message', { data }));
    }

    close(): void {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }

  const socket = new TestSocket();
  const open = vi.fn(() => socket);
  const bridge = new TorApiBridge(async () => bridgeFixture.bootstrap, open);
  onTestFinished(() => bridge.dispose());
  const owner = vi.fn(() => ({ status: 200, body: fixture.pair.response.body }));
  const other = vi.fn(() => ({ status: 200, body: {} }));
  const disconnected = vi.fn();
  const first = bridge.register(bridgeFixture.register.instanceId, bridgeFixture.register.projectId, owner, disconnected);
  const secondId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const second = bridge.register(secondId, 'another-project', other, disconnected);
  await Promise.resolve();
  socket.dispatchEvent(new Event('open'));
  expect(open).toHaveBeenCalledExactlyOnceWith(bridgeFixture.bootstrap.bridgeUrl);
  expect(socket.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify(bridgeFixture.attach));
  socket.receive(JSON.stringify(bridgeFixture.attached));
  socket.receive(JSON.stringify(bridgeFixture.registered));
  socket.receive(JSON.stringify({ type: 'registered', instanceId: secondId }));
  await Promise.all([first, second]);

  const header = bytes(bridgeFixture.request);
  const body = bytes(fixture.pair.request.body);
  const frame = new Uint8Array(4 + header.byteLength + body.byteLength);
  new DataView(frame.buffer).setUint32(0, header.byteLength);
  frame.set(header, 4);
  frame.set(body, 4 + header.byteLength);
  socket.receive(frame.buffer);
  expect(owner).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ route: 'pair', body, credentialHash: bridgeFixture.request.credentialHash }));
  expect(other).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(socket.send.mock.lastCall?.[0]).toBeInstanceOf(Uint8Array));
  socket.close();
  expect(disconnected).toHaveBeenCalledTimes(2);
});

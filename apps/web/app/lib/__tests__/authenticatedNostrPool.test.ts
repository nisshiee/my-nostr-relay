import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { activateSigner, clearActiveSigner } from "../nostrSigner";
import { AuthenticatedNostrPool, createRelayAuthPolicy } from "../authenticatedNostrPool";

const OPEN = "wss://open.example/";
const STRICT = "wss://strict.example/";
const WRITE = "wss://write.example/";
const HINT = "wss://hint.example/";
const key = new Uint8Array(32);
key[31] = 1;
const pubkey = getPublicKey(key);
const note = finalizeEvent({ kind: 1, created_at: 1234, tags: [], content: "test" }, key);
const noteOnWire: typeof note = JSON.parse(JSON.stringify(note));

class FakeSocket {
  static readonly OPEN = 1;
  static sockets = new Map<string, FakeSocket>();
  readyState = 0;
  frames: unknown[][] = [];
  onopen?: () => void;
  onclose?: (e: { reason: string }) => void;
  onmessage?: (e: { data: string }) => void;

  constructor(url: string) {
    FakeSocket.sockets.set(url, this);
    queueMicrotask(() => {
      if (this.readyState === 3) return;
      this.readyState = FakeSocket.OPEN;
      this.onopen?.();
    });
  }
  send(data: string) { this.frames.push(JSON.parse(data)); }
  receive(...frame: unknown[]) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  close() {
    this.readyState = 3;
    this.onclose?.({ reason: "closed" });
  }
}

let pools: AuthenticatedNostrPool[];
const signEvent = vi.fn(async (template) => finalizeEvent(template, key));
const metadata = vi.fn(async (url: string) =>
  new Response(JSON.stringify({ limitation: { auth_required: url === "https://strict.example/" } })));
const makePool = () => {
  const pool = new AuthenticatedNostrPool(createRelayAuthPolicy([OPEN, STRICT, WRITE]), pubkey, { enableReconnect: true });
  pools.push(pool);
  return pool;
};

async function socket(url: string) {
  return vi.waitFor(() => {
    const s = FakeSocket.sockets.get(url);
    expect(s?.readyState).toBe(FakeSocket.OPEN);
    return s!;
  });
}

async function frame(s: FakeSocket, type: string, index = 0): Promise<unknown[]> {
  return vi.waitFor(() => {
    const result = s.frames.filter((f) => f[0] === type)[index];
    expect(result).toBeDefined();
    return result;
  });
}

beforeEach(() => {
  pools = [];
  FakeSocket.sockets.clear();
  metadata.mockClear();
  signEvent.mockClear();
  vi.stubGlobal("fetch", metadata);
  useWebSocketImplementation(FakeSocket);
  activateSigner({ signEvent, getPublicKey: async () => pubkey }, pubkey);
});

afterEach(() => {
  for (const pool of pools) pool.destroy();
  clearActiveSigner();
  useWebSocketImplementation(globalThis.WebSocket);
  vi.unstubAllGlobals();
});

describe("NLCのNIP-42認証", () => {
  it("常時認証を宣言したリレーではAUTHの受理後にだけREQとEVENTを送る", async () => {
    const pool = makePool();
    const closer = pool.subscribeMany([STRICT], { kinds: [1] }, {});
    const [published] = pool.publish([STRICT], note);
    const s = await socket(STRICT);
    expect(s.frames).toEqual([]);
    s.receive("AUTH", "strict-challenge");
    const [, auth] = await frame(s, "AUTH") as [string, typeof note];
    expect(auth).toMatchObject({
      kind: 22242, pubkey, content: "", tags: [["relay", STRICT], ["challenge", "strict-challenge"]],
    });
    expect(s.frames.map(([verb]) => verb)).toEqual(["AUTH"]);
    s.receive("OK", auth.id, true, "");
    expect(await frame(s, "REQ")).toBeDefined();
    expect(await frame(s, "EVENT")).toEqual(["EVENT", noteOnWire]);
    s.receive("OK", note.id, true, "");
    await expect(published).resolves.toBe("");
    expect(signEvent).toHaveBeenCalledTimes(1);
    expect(metadata).toHaveBeenCalledTimes(1);
    closer.close();
  });

  it("公開REQを維持し、書き込みを拒まれたときだけ認証して同じイベントを一度再送する", async () => {
    const pool = makePool();
    const closer = pool.subscribeMany([WRITE], { kinds: [1] }, {});
    const s = await socket(WRITE);
    await frame(s, "REQ");
    s.receive("AUTH", "write-challenge");
    const [published] = pool.publish([WRITE], note);
    expect(await frame(s, "EVENT")).toEqual(["EVENT", noteOnWire]);
    expect(signEvent).not.toHaveBeenCalled();
    s.receive("OK", note.id, false, "auth-required: registered users only");
    const [, auth] = await frame(s, "AUTH") as [string, typeof note];
    s.receive("OK", auth.id, true, "");
    expect(await frame(s, "EVENT", 1)).toEqual(["EVENT", noteOnWire]);
    s.receive("OK", note.id, true, "");
    await expect(published).resolves.toBe("");
    expect(signEvent).toHaveBeenCalledTimes(1);
    closer.close();
  });

  it("未登録ならAUTHの拒否を返し、投稿を再送しない", async () => {
    const pool = makePool();
    const [published] = pool.publish([WRITE], note);
    const result = expect(published).rejects.toThrow("restricted: registration required");
    const s = await socket(WRITE);
    await frame(s, "EVENT");
    s.receive("AUTH", "write-challenge");
    s.receive("OK", note.id, false, "auth-required: registered users only");
    const [, auth] = await frame(s, "AUTH") as [string, typeof note];
    s.receive("OK", auth.id, false, "restricted: registration required");
    await result;
    expect(s.frames.map(([verb]) => verb)).toEqual(["EVENT", "AUTH"]);
  });

  it("NIP-11を取得できなくても書き込みの認証と1回の再送を行う", async () => {
    metadata.mockRejectedValueOnce(new TypeError("CORS"));
    const pool = makePool();
    const [published] = pool.publish([WRITE], note);
    const result = expect(published).rejects.toThrow("auth-required: still denied");
    const s = await socket(WRITE);
    await frame(s, "EVENT");
    s.receive("AUTH", "write-challenge");
    s.receive("OK", note.id, false, "auth-required: authenticate first");
    const [, auth] = await frame(s, "AUTH") as [string, typeof note];
    s.receive("OK", auth.id, true, "");
    await frame(s, "EVENT", 1);
    s.receive("OK", note.id, false, "auth-required: still denied");
    await result;
    expect(s.frames.map(([verb]) => verb)).toEqual(["EVENT", "AUTH", "EVENT"]);
  });

  it("厳格リレーの認証拒否後にREQを送らず、他リレーの投稿は妨げない", async () => {
    const pool = makePool();
    const [strict, ordinary] = pool.publish([STRICT, OPEN], note);
    const all = Promise.allSettled([strict, ordinary]);
    const [s, o] = await Promise.all([socket(STRICT), socket(OPEN)]);
    s.receive("AUTH", "strict-challenge");
    const [, auth] = await frame(s, "AUTH") as [string, typeof note];
    s.receive("OK", auth.id, false, "restricted: registration required");
    await frame(o, "EVENT");
    o.receive("OK", note.id, true, "");
    expect((await all).map(({ status }) => status)).toEqual(["rejected", "fulfilled"]);
    expect(s.frames.map(([verb]) => verb)).toEqual(["AUTH"]);
    expect(signEvent).toHaveBeenCalledTimes(1);
  });

  it("厳格リレーが切断したら、新しいソケットが認証されるまでREQを待つ", async () => {
    const pool = makePool();
    const first = pool.subscribeMany([STRICT], { kinds: [1] }, {});
    const s = await socket(STRICT);
    s.receive("AUTH", "first-challenge");
    const [, auth] = await frame(s, "AUTH") as [string, typeof note];
    s.receive("OK", auth.id, true, "");
    await frame(s, "REQ");
    s.close();
    const second = pool.subscribeMany([STRICT], { kinds: [1] }, {});
    const s2 = await socket(STRICT);
    expect(s2).not.toBe(s);
    expect(s2.frames).toEqual([]);
    s2.receive("AUTH", "second-challenge");
    const [, auth2] = await frame(s2, "AUTH") as [string, typeof note];
    expect(auth2.tags).toContainEqual(["challenge", "second-challenge"]);
    s2.receive("OK", auth2.id, true, "");
    await frame(s2, "REQ");
    first.close();
    second.close();
  });

  it("署名待ちにpoolを破棄したらAUTHやEVENTを送らない", async () => {
    const pool = makePool();
    let complete!: () => void;
    signEvent.mockImplementationOnce((template) => new Promise((resolve) => {
      complete = () => resolve(finalizeEvent(template, key));
    }));
    const [published] = pool.publish([STRICT], note);
    const result = expect(published).rejects.toThrow();
    const s = await socket(STRICT);
    s.receive("AUTH", "strict-challenge");
    await vi.waitFor(() => expect(signEvent).toHaveBeenCalledTimes(1));
    pool.destroy();
    complete();
    await result;
    expect(s.frames).toEqual([]);
  });

  it("投稿内のヒント等で追加されたリレーには認証しない", async () => {
    const pool = makePool();
    const [published] = pool.publish([HINT], note);
    const result = expect(published).rejects.toThrow("auth-required:");
    const s = await socket(HINT);
    await frame(s, "EVENT");
    s.receive("AUTH", "untrusted-challenge");
    s.receive("OK", note.id, false, "auth-required: denied");
    await result;
    expect(signEvent).not.toHaveBeenCalled();
    expect(metadata).not.toHaveBeenCalled();
    expect(s.frames.map(([verb]) => verb)).toEqual(["EVENT"]);
  });
});

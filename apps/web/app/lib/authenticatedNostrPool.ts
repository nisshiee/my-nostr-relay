import type { Event, EventTemplate, VerifiedEvent } from "nostr-tools/core";
import { verifyEvent } from "nostr-tools/pure";
import { SimplePool } from "nostr-tools/pool";
import { normalizeURL } from "nostr-tools/utils";
import { signEventWithActiveSigner } from "./nostrSigner";

const METADATA_TIMEOUT_MS = 1_000;
const AUTH_TIMEOUT_MS = 8_000;
const METADATA_RETRY_MS = 60_000;

function authRelayUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "wss:" || parsed.username || parsed.password || parsed.hash) return null;
    return normalizeURL(parsed.href);
  } catch {
    return null;
  }
}

export function createRelayAuthPolicy(initialRelays: string[]) {
  const allowed = new Set<string>();
  const metadata = new Map<string, { required: Promise<boolean>; expiresAt: number }>();
  function allow(relays: string[]) {
    for (const relay of relays) {
      const url = authRelayUrl(relay);
      if (url) allowed.add(url);
    }
  }
  function canAuthenticate(relay: string) {
    const url = authRelayUrl(relay);
    return url !== null && allowed.has(url);
  }
  function requiresAuth(relay: string): Promise<boolean> {
    const url = authRelayUrl(relay);
    if (!url || !allowed.has(url)) return Promise.resolve(false);
    const cached = metadata.get(url);
    if (cached && Date.now() < cached.expiresAt) return cached.required;
    const entry = { expiresAt: Infinity, required: Promise.resolve(false) };
    entry.required = (async () => {
      try {
        const response = await fetch(url.replace(/^wss:/, "https:"), {
          headers: { Accept: "application/nostr+json" },
          credentials: "omit",
          redirect: "error",
          signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error("NIP-11 unavailable");
        const info = await response.json();
        return info?.limitation?.auth_required === true;
      } catch {
        // CORS 未対応などで判定できなくても、通常の接続や書き込み時の認証は残す。
        entry.expiresAt = Date.now() + METADATA_RETRY_MS;
        return false;
      }
    })();
    metadata.set(url, entry);
    return entry.required;
  }
  allow(initialRelays);
  return { allow, canAuthenticate, requiresAuth };
}

function untilAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      // 結果が不要になっていても、この時点より前に開始した処理の失敗は処理する。
      void promise.catch(() => {});
      reject(signal.reason);
      return;
    }
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

type Relay = Awaited<ReturnType<SimplePool["ensureRelay"]>>;
type AuthPolicy = ReturnType<typeof createRelayAuthPolicy>;

export class AuthenticatedNostrPool extends SimplePool {
  private readonly lifetime = new AbortController();
  private readonly authenticated = new WeakSet<Relay>();
  private readonly authenticating = new Map<string, Promise<Relay>>();

  constructor(
    private readonly policy: AuthPolicy,
    private readonly pubkey: string,
    options: ConstructorParameters<typeof SimplePool>[0],
  ) {
    super(options);
  }

  private async signAuth(
    template: EventTemplate,
    expectedRelay: string,
    signal: AbortSignal,
  ): Promise<VerifiedEvent> {
    signal.throwIfAborted();
    if (template.kind !== 22242 || template.content !== "" || template.tags.length !== 2
      || template.tags.filter(([name, value]) => name === "relay" && value === expectedRelay).length !== 1
      || template.tags.filter(([name, value]) =>
        name === "challenge" && typeof value === "string" && value.length > 0 && value.length <= 4_096
      ).length !== 1) {
      throw new Error("NIP-42の認証イベントが不正です");
    }

    const expectedTags = JSON.stringify(template.tags);
    const { kind, created_at, content } = template;
    const signed = await untilAbort(signEventWithActiveSigner(template), signal);
    const candidate: Event = {
      id: signed.id, sig: signed.sig, pubkey: signed.pubkey, kind: signed.kind,
      created_at: signed.created_at, content: signed.content, tags: signed.tags,
    };
    if (candidate.pubkey !== this.pubkey || candidate.kind !== kind
      || candidate.created_at !== created_at || candidate.content !== content
      || JSON.stringify(candidate.tags) !== expectedTags || !verifyEvent(candidate)) {
      throw new Error("NIP-42の署名結果が認証要求と一致しません");
    }
    return candidate as VerifiedEvent;
  }

  override async ensureRelay(url: string, params?: Parameters<SimplePool["ensureRelay"]>[1]): Promise<Relay> {
    const signal = this.lifetime.signal;
    signal.throwIfAborted();
    if (!this.policy.canAuthenticate(url)) return super.ensureRelay(url, params);
    const normalized = normalizeURL(url);
    const required = await untilAbort(this.policy.requiresAuth(normalized), signal);
    params?.abort?.throwIfAborted();
    if (!required) return super.ensureRelay(normalized, params);

    const existing = this.relays.get(normalized);
    if (existing?.connected && this.authenticated.has(existing)) return existing;

    let task = this.authenticating.get(normalized);
    if (!task) {
      // メタデータの再取得で認証必須と判明した場合も、新しいチャレンジから始める。
      if (existing) this.close([normalized]);
      task = this.connectWithAuth(normalized, params?.connectionTimeout);
      this.authenticating.set(normalized, task);
      const clear = () => {
        if (this.authenticating.get(normalized) === task) this.authenticating.delete(normalized);
      };
      void task.then(clear, clear);
    }
    return params?.abort ? untilAbort(task, params.abort) : task;
  }

  private async connectWithAuth(url: string, connectionTimeout?: number): Promise<Relay> {
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(AUTH_TIMEOUT_MS)]);
    let captureAuth!: (attempt: Promise<string>) => void;
    const authentication = new Promise<string>((resolve) => { captureAuth = resolve; });
    void authentication.catch(() => {});
    const pending = super.ensureRelay(url, { connectionTimeout });
    // SDK は ensureRelay の最初の await より前に relay を作る。
    const relay = this.relays.get(url);
    if (relay) {
      // SDK の自動再接続は待機せずに REQ を再送する。タイムライン側で再購読する。
      relay.enableReconnect = false;
      relay.onauth = (template) => {
        // SDK が authPromise を設定した直後に、チャレンジから始まった認証を待つ。
        captureAuth(Promise.resolve().then(() => relay.auth(() => {
          throw new Error("進行中のNIP-42認証がありません");
        })));
        return this.signAuth(template, url, signal);
      };
    }
    try {
      const connected = await untilAbort(pending, signal);
      await untilAbort(authentication, signal);
      this.authenticated.add(connected);
      return connected;
    } catch (error) {
      if (relay && this.relays.get(url) === relay) this.close([url]);
      throw error;
    }
  }

  override publish(urls: string[], event: Event, params?: Parameters<SimplePool["publish"]>[2]): Promise<string>[] {
    const seen = new Set<string>();
    return urls.map(async (url) => {
      const normalized = normalizeURL(url);
      if (seen.has(normalized)) throw new Error("duplicate url");
      seen.add(normalized);
      const auth = this.policy.canAuthenticate(url) && event.pubkey === this.pubkey;
      const [result] = super.publish([normalized], event, {
        ...params,
        // SDK は auth-required のときだけ AUTH を送り、同じ EVENT を一度再送する。
        onauth: auth ? (template) => this.signAuth(template, normalized,
          AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(AUTH_TIMEOUT_MS)])) : undefined,
      });
      return result;
    });
  }

  override destroy() {
    this.lifetime.abort();
    super.destroy();
  }
}

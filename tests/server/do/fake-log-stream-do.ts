import {
  LogStreamDO,
  createDurableObjectLogStreamHub,
  createDurableObjectLogStreamUpgrade,
  type DurableObjectNamespaceLike,
  type DurableObjectStateLike,
  type WebSocketLike,
} from "../../../packages/server/src/do/log-stream.ts";

export class FakeWebSocket implements WebSocketLike {
  readonly sent: Array<string | Uint8Array> = [];
  readonly closes: Array<{ code?: number | undefined; reason?: string | undefined }> = [];
  failOnSend = false;
  failOnClose = false;

  send(data: string | Uint8Array): void {
    if (this.failOnSend) {
      throw new Error("socket closed");
    }
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.failOnClose) {
      throw new Error("already closed");
    }
    this.closes.push({ code, reason });
  }
}

export class FakeDurableObjectState implements DurableObjectStateLike {
  autoResponse: { request: string; response: string } | null = null;
  private readonly sockets = new Map<WebSocketLike, Set<string>>();

  acceptWebSocket(ws: WebSocketLike, tags: string[] = []): void {
    this.sockets.set(ws, new Set(tags));
  }

  getWebSockets(tag?: string): WebSocketLike[] {
    if (tag === undefined) {
      return [...this.sockets.keys()];
    }
    const matched: WebSocketLike[] = [];
    for (const [ws, tags] of this.sockets.entries()) {
      if (tags.has(tag)) {
        matched.push(ws);
      }
    }
    return matched;
  }

  setWebSocketAutoResponse(pair: { request: string; response: string }): void {
    this.autoResponse = pair;
  }
}

export function createFakeLogStreamDoHarness() {
  const instances = new Map<
    string,
    {
      state: FakeDurableObjectState;
      doInstance: LogStreamDO;
      pairs: Array<{ client: FakeWebSocket; server: FakeWebSocket }>;
    }
  >();

  const getInstance = (name: string) => {
    let entry = instances.get(name);
    if (!entry) {
      const state = new FakeDurableObjectState();
      const pairs: Array<{ client: FakeWebSocket; server: FakeWebSocket }> = [];
      const doInstance = new LogStreamDO(
        state,
        {},
        {
          createWebSocketPair: () => {
            const client = new FakeWebSocket();
            const server = new FakeWebSocket();
            pairs.push({ client, server });
            return { 0: client, 1: server };
          },
          createAutoResponsePair: (request, response) => ({ request, response }),
          createUpgradeResponse: (clientSocket, responseProtocol) => {
            const headers = new Headers();
            if (responseProtocol !== undefined) {
              headers.set("Sec-WebSocket-Protocol", responseProtocol);
            }
            const response = new Response(null, { status: 200, headers });
            Object.defineProperty(response, "status", { value: 101 });
            Object.defineProperty(response, "webSocket", { value: clientSocket });
            return response;
          },
        },
      );
      entry = { state, doInstance, pairs };
      instances.set(name, entry);
    }
    return entry;
  };

  const namespace: DurableObjectNamespaceLike = {
    idFromName(name: string) {
      return name;
    },
    get(id: unknown) {
      const entry = getInstance(String(id));
      return {
        fetch(input: Request | string, init?: RequestInit): Promise<Response> {
          const request = input instanceof Request ? input : new Request(input, init);
          return entry.doInstance.fetch(request);
        },
      };
    },
  };

  return {
    namespace,
    hub: createDurableObjectLogStreamHub(namespace),
    upgrade: createDurableObjectLogStreamUpgrade(namespace),
    getInstance,
  };
}

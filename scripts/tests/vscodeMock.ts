export class MockLanguageModelTextPart {
  value: string;
  constructor(value: string) {
    this.value = value;
  }
}

export class MockLanguageModelToolCallPart {
  callId: string;
  name: string;
  input: unknown;
  constructor(callId: string, name: string, input: unknown) {
    this.callId = callId;
    this.name = name;
    this.input = input;
  }
}

export class MockLanguageModelToolResultPart {
  callId: string;
  content: unknown;
  constructor(callId: string, content: unknown) {
    this.callId = callId;
    this.content = content;
  }
}

export class MockLanguageModelToolResult {
  content: unknown[];
  constructor(content: unknown[]) {
    this.content = content;
  }
}

export class MockLanguageModelChatMessage {
  role: string;
  content: unknown[];
  constructor(role: string, content: string | unknown[]) {
    this.role = role;
    this.content =
      typeof content === "string"
        ? [new MockLanguageModelTextPart(content)]
        : content;
  }
  static User(content: string | unknown[]): MockLanguageModelChatMessage {
    return new MockLanguageModelChatMessage("user", content);
  }
  static Assistant(content: string | unknown[]): MockLanguageModelChatMessage {
    return new MockLanguageModelChatMessage("assistant", content);
  }
}

export class MockChatResponseMarkdownPart {
  value: { value: string } | unknown;
  constructor(value: unknown) {
    this.value = typeof value === "string" ? { value } : value;
  }
}

export class MockChatRequestTurn {
  prompt: string;
  command: string | undefined;
  constructor(prompt: string, command?: string) {
    this.prompt = prompt;
    this.command = command;
  }
}

export class MockChatResponseTurn {
  response: unknown[];
  result: Record<string, unknown>;
  constructor(responseParts: unknown[], result: Record<string, unknown> = {}) {
    this.response = responseParts;
    this.result = result;
  }
}

export class MockDisposable {
  private readonly callOnDispose: (() => unknown) | undefined;
  constructor(callOnDispose?: () => unknown) {
    this.callOnDispose = callOnDispose;
  }
  static from(...disposableLikes: Array<{ dispose: () => unknown }>): MockDisposable {
    return new MockDisposable(() => {
      for (const d of disposableLikes) {
        d?.dispose();
      }
    });
  }
  dispose(): void {
    this.callOnDispose?.();
  }
}

export class MockEventEmitter<T = unknown> {
  private readonly listeners = new Set<(e: T) => unknown>();
  readonly event = (listener: (e: T) => unknown): MockDisposable => {
    this.listeners.add(listener);
    return new MockDisposable(() => {
      this.listeners.delete(listener);
    });
  };
  fire(data: T): void {
    for (const listener of [...this.listeners]) {
      listener(data);
    }
  }
  dispose(): void {
    this.listeners.clear();
  }
}

export class MockThemeIcon {
  id: string;
  color?: unknown;
  constructor(id: string, color?: unknown) {
    this.id = id;
    this.color = color;
  }
}

export const LanguageModelTextPart = MockLanguageModelTextPart;
export const LanguageModelToolCallPart = MockLanguageModelToolCallPart;
export const LanguageModelToolResultPart = MockLanguageModelToolResultPart;
export const LanguageModelToolResult = MockLanguageModelToolResult;
export const LanguageModelChatMessage = MockLanguageModelChatMessage;
export const LanguageModelChatMessageRole = {
  User: "user",
  Assistant: "assistant",
} as const;
export const ChatResponseMarkdownPart = MockChatResponseMarkdownPart;
export const ChatRequestTurn = MockChatRequestTurn;
export const ChatResponseTurn = MockChatResponseTurn;
export const Disposable = MockDisposable;
export const EventEmitter = MockEventEmitter;
export const ThemeIcon = MockThemeIcon;

export const ViewColumn = {
  Active: -1,
  Beside: -2,
  One: 1,
  Two: 2,
  Three: 3,
  Four: 4,
  Five: 5,
  Six: 6,
  Seven: 7,
  Eight: 8,
  Nine: 9,
} as const;

export const ConfigurationTarget = {
  Global: 1,
  Workspace: 2,
  WorkspaceFolder: 3,
} as const;

export const QuickPickItemKind = {
  Separator: -1,
  Default: 0,
} as const;

let activeMock: Record<string, any> = {};

export function setActiveMockVscode(mock: Record<string, any>): void {
  activeMock = mock;
}

export function getActiveMockVscode(): Record<string, any> {
  return activeMock;
}

function createNamespaceProxy(namespaceKey: string): Record<string, any> {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        const ns = activeMock[namespaceKey];
        if (ns == null) {
          return undefined;
        }
        return Reflect.get(ns, prop, ns);
      },
      set(_target, prop, value) {
        const ns = activeMock[namespaceKey];
        if (ns == null) {
          return false;
        }
        return Reflect.set(ns, prop, value, ns);
      },
      has(_target, prop) {
        const ns = activeMock[namespaceKey];
        return ns != null && Reflect.has(ns, prop);
      },
      ownKeys() {
        const ns = activeMock[namespaceKey];
        return ns != null ? Reflect.ownKeys(ns) : [];
      },
      getOwnPropertyDescriptor(_target, prop) {
        const ns = activeMock[namespaceKey];
        if (ns == null) {
          return undefined;
        }
        const desc = Reflect.getOwnPropertyDescriptor(ns, prop);
        if (desc) {
          return { ...desc, configurable: true };
        }
        return undefined;
      },
    }
  );
}

export const Uri = createNamespaceProxy("Uri");
export const window = createNamespaceProxy("window");
export const env = createNamespaceProxy("env");
export const commands = createNamespaceProxy("commands");
export const chat = createNamespaceProxy("chat");
export const lm = createNamespaceProxy("lm");
export const extensions = createNamespaceProxy("extensions");
export const workspace = createNamespaceProxy("workspace");

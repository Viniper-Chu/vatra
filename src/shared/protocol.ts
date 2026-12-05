import type {
  ModelDescriptor,
  ProviderProtocol,
  ReasoningEffort,
  VendorPresetId,
} from "./model-presets";

export type ThemeMode = "light" | "dark" | "system";

export interface AppSettings {
  themeMode: ThemeMode;
  sidebarCollapsed: boolean;
}

export interface ConnectionConfig {
  id: string;
  name: string;
  presetId: VendorPresetId;
  protocol: ProviderProtocol;
  baseUrl: string;
  models: ModelDescriptor[];
  defaultModelId: string;
  requiresApiKey: boolean;
  hasApiKey: boolean;
  isLocal: boolean;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ConnectionSaveInput {
  id?: string;
  name: string;
  presetId: VendorPresetId;
  protocol: ProviderProtocol;
  baseUrl: string;
  models: ModelDescriptor[];
  defaultModelId: string;
  requiresApiKey: boolean;
  apiKey?: string;
  clearApiKey?: boolean;
  enabled?: boolean;
}

export interface LocalModelStatus {
  connectionId: string;
  isLocal: boolean;
  online: boolean;
  modelDisplay?: string;
  contextTokens?: number;
  outputLimit?: number;
  supportedEfforts?: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  checkedAt: number;
  message: string;
}

export interface ThinkingSegment {
  index: number;
  text: string;
  startedAt: number;
  endedAt?: number;
  durationMs: number;
  tokens: number;
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number | null;
  promptMs: number | null;
  tokensPerSecond: number | null;
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  reasoningRaw?: string;
  thinkingSegments: ThinkingSegment[];
  usage?: TurnUsage;
  connectionId?: string;
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  status: "streaming" | "completed" | "stopped" | "error";
  errorText?: string;
  createdAt: number;
  updatedAt: number;
}

export interface SessionSummary {
  id: string;
  title: string;
  connectionId: string;
  modelId: string;
  reasoningEffort: ReasoningEffort;
  isRunning: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SessionDetail {
  summary: SessionSummary;
  messages: ChatMessage[];
}

export interface ConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  detectedWindowTokens?: number;
  detectedModel?: string;
}

export const RPC_METHODS = [
  "bootstrap.load",
  "settings.update",
  "connections.save",
  "connections.delete",
  "connections.test",
  "models.probeStatus",
  "sessions.create",
  "sessions.get",
  "sessions.rename",
  "sessions.delete",
  "sessions.updateModel",
  "chat.send",
  "chat.stop",
] as const;

export type RpcMethod = (typeof RPC_METHODS)[number];

export interface VatreRpcMap {
  "bootstrap.load": {
    params: { activeSessionId?: string };
    result: {
      settings: AppSettings;
      connections: ConnectionConfig[];
      sessions: SessionSummary[];
      activeSession: SessionDetail | null;
      modelStatuses: Record<string, LocalModelStatus>;
    };
  };
  "settings.update": {
    params: Partial<AppSettings>;
    result: AppSettings;
  };
  "connections.save": {
    params: ConnectionSaveInput;
    result: {
      connection: ConnectionConfig;
      modelStatus?: LocalModelStatus;
    };
  };
  "connections.delete": {
    params: { id: string };
    result: {
      deletedId: string;
      nextConnections: ConnectionConfig[];
    };
  };
  "connections.test": {
    params: { id?: string; draft?: ConnectionSaveInput };
    result: ConnectionTestResult;
  };
  "models.probeStatus": {
    params: { connectionId?: string };
    result: Record<string, LocalModelStatus>;
  };
  "sessions.create": {
    params: {
      connectionId?: string;
      modelId?: string;
      reasoningEffort?: ReasoningEffort;
    };
    result: SessionDetail;
  };
  "sessions.get": {
    params: { sessionId: string };
    result: SessionDetail;
  };
  "sessions.rename": {
    params: { sessionId: string; title: string };
    result: SessionSummary;
  };
  "sessions.delete": {
    params: { sessionId: string };
    result: { deletedId: string };
  };
  "sessions.updateModel": {
    params: {
      sessionId: string;
      connectionId: string;
      modelId: string;
      reasoningEffort: ReasoningEffort;
    };
    result: SessionSummary;
  };
  "chat.send": {
    params: { sessionId: string; content: string };
    result: {
      runId: string;
      sessionId: string;
      assistantMessageId: string;
    };
  };
  "chat.stop": {
    params: { sessionId: string };
    result: { stopped: boolean };
  };
}

export type ChatStreamEvent =
  | {
      type: "run.started";
      sessionId: string;
      runId: string;
      userMessage: ChatMessage;
      assistantMessage: ChatMessage;
    }
  | {
      type: "session.renamed";
      sessionId: string;
      title: string;
    }
  | {
      type: "thinking.segment.started";
      sessionId: string;
      messageId: string;
      segmentIndex: number;
      startedAt: number;
    }
  | {
      type: "thinking.delta";
      sessionId: string;
      messageId: string;
      segmentIndex: number;
      delta: string;
      elapsedMs: number;
      estimatedTokens: number;
    }
  | {
      type: "thinking.segment.completed";
      sessionId: string;
      messageId: string;
      segmentIndex: number;
      durationMs: number;
      tokens: number;
    }
  | {
      type: "text.delta";
      sessionId: string;
      messageId: string;
      delta: string;
    }
  | {
      type: "turn.usage";
      sessionId: string;
      messageId: string;
      usage: TurnUsage;
    }
  | {
      type: "run.completed";
      sessionId: string;
      messageId: string;
      message: ChatMessage;
    }
  | {
      type: "run.stopped";
      sessionId: string;
      messageId: string;
      message: ChatMessage;
    }
  | {
      type: "run.error";
      sessionId: string;
      messageId: string;
      errorText: string;
      message: ChatMessage;
    };

export interface VatreDesktopApi {
  rpc<M extends RpcMethod>(
    method: M,
    params: VatreRpcMap[M]["params"],
  ): Promise<VatreRpcMap[M]["result"]>;
  subscribeStream(
    sessionId: string,
    onEvent: (event: ChatStreamEvent) => void,
  ): () => void;
  setNativeTheme(mode: ThemeMode): Promise<void>;
}

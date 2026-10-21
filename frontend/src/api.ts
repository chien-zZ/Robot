export type ConversationMode = "assistant" | "interview" | "candidate";

export type Conversation = {
  id: string;
  title: string;
  mode: ConversationMode;
  context_text: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  message_count: number;
};

export type ChatMessage = {
  id: string;
  conversation_id: string;
  role: "user" | "assistant";
  content: string;
  status: "pending" | "complete" | "failed" | "interrupted" | "streaming";
  model: string | null;
  context_snapshot: string | null;
  created_at: string;
};

export type ResumeVersion = {
  id: string;
  resume_id: string;
  source_markdown: string;
  structured_json: Record<string, unknown>;
  parser_name: string;
  status: "pending_confirmation" | "confirmed";
  confirmed_at: string | null;
  created_at: string;
};

export type Resume = {
  id: string;
  title: string;
  current_version_id: string | null;
  status: string;
  created_at: string;
  updated_at: string;
  versions: ResumeVersion[];
};

export type KnowledgeItem = {
  id: string;
  content: string;
  item_type: string;
  source: string;
  evidence_json: Record<string, unknown>;
  confirmed: boolean;
  sensitivity: string;
  created_at: string;
  confirmed_at: string | null;
};

export type CandidateProfile = {
  id: string;
  facts_version_id: string | null;
  summary: string;
  preferences_json: Record<string, unknown>;
  status: string;
  created_at: string;
  updated_at: string;
};

const apiBase = import.meta.env.VITE_API_BASE_URL ?? "";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${apiBase}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  if (!response.ok) {
    let detail = `请求失败 (${response.status})`;
    try {
      const payload = await response.json();
      if (typeof payload.detail === "string") detail = payload.detail;
    } catch {
      // Keep the status-based message when the response is not JSON.
    }
    throw new Error(detail);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export async function consumeEventStream(
  response: Response,
  handlers: {
    onToken: (content: string) => void;
    onDone: (messageId: string) => void;
  },
): Promise<void> {
  if (!response.body) throw new Error("浏览器不支持流式响应");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent = "message";
  let terminalEvent = false;

  const consumeLine = (line: string) => {
    if (line.startsWith("event:")) {
      currentEvent = line.slice(6).trim();
      return;
    }
    if (!line.startsWith("data:")) return;
    const payload = JSON.parse(line.slice(5).trim()) as {
      content?: string;
      message_id?: string;
      message?: string;
    };
    if (currentEvent === "token" && payload.content) handlers.onToken(payload.content);
    if (currentEvent === "done" && payload.message_id) {
      terminalEvent = true;
      handlers.onDone(payload.message_id);
    }
    if (currentEvent === "error") {
      terminalEvent = true;
      throw new Error(payload.message ?? "回复生成失败");
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) consumeLine(line.replace(/\r$/, ""));
    if (done) break;
  }
  if (buffer.trim()) consumeLine(buffer.replace(/\r$/, ""));
  if (!terminalEvent) throw new Error("回复连接提前结束，请重新加载会话后重试。");
}

export const api = {
  conversations: () => request<Conversation[]>("/api/conversations"),
  messages: (id: string) => request<ChatMessage[]>(`/api/conversations/${id}/messages`),
  createConversation: (title = "新对话") =>
    request<Conversation>("/api/conversations", {
      method: "POST",
      body: JSON.stringify({ title }),
    }),
  patchConversation: (id: string, changes: Partial<Pick<Conversation, "title" | "context_text" | "mode">> & { archived?: boolean }) =>
    request<Conversation>(`/api/conversations/${id}`, {
      method: "PATCH",
      body: JSON.stringify(changes),
    }),
  deleteConversation: (id: string) =>
    request<void>(`/api/conversations/${id}`, { method: "DELETE" }),
  resumes: () => request<Resume[]>("/api/resumes"),
  importResume: (title: string, sourceMarkdown: string) =>
    request<Resume>("/api/resumes/import", {
      method: "POST",
      body: JSON.stringify({ title, source_markdown: sourceMarkdown }),
    }),
  confirmResumeVersion: (versionId: string, structuredJson: Record<string, unknown>) =>
    request<ResumeVersion>(`/api/resume-versions/${versionId}/confirm`, {
      method: "POST",
      body: JSON.stringify({ structured_json: structuredJson }),
    }),
  useResumeVersion: (versionId: string) =>
    request<Resume>(`/api/resume-versions/${versionId}/use`, { method: "POST" }),
  knowledge: (confirmedOnly = false) =>
    request<KnowledgeItem[]>(`/api/knowledge?confirmed_only=${confirmedOnly}`),
  createKnowledge: (content: string) =>
    request<KnowledgeItem>("/api/knowledge", {
      method: "POST",
      body: JSON.stringify({ content, item_type: "manual", source: "manual" }),
    }),
  patchKnowledge: (id: string, changes: { content?: string; confirmed?: boolean }) =>
    request<KnowledgeItem>(`/api/knowledge/${id}`, {
      method: "PATCH",
      body: JSON.stringify(changes),
    }),
  candidateProfile: () => request<CandidateProfile>("/api/candidate-profile"),
  patchCandidateProfile: (changes: Partial<Pick<CandidateProfile, "summary" | "preferences_json">>) =>
    request<CandidateProfile>("/api/candidate-profile", {
      method: "PATCH",
      body: JSON.stringify(changes),
    }),
  sendMessage: async (
    id: string,
    content: string,
    handlers: {
      onToken: (content: string) => void;
      onDone: (messageId: string) => void;
    },
    signal?: AbortSignal,
  ) => {
    const response = await fetch(`${apiBase}/api/conversations/${id}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
      signal,
    });
    if (!response.ok) {
      let detail = `请求失败 (${response.status})`;
      try {
        const payload = await response.json();
        if (typeof payload.detail === "string") detail = payload.detail;
      } catch {
        // Keep the status-based message when the response is not JSON.
      }
      throw new Error(detail);
    }
    await consumeEventStream(response, handlers);
  },
};

import { useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  Archive,
  ArrowDown,
  BriefcaseBusiness,
  Check,
  ChevronDown,
  CircleHelp,
  FileText,
  Menu,
  MessageSquareText,
  MoreHorizontal,
  PanelLeft,
  Pencil,
  Plus,
  Send,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { api, type CandidateProfile, type ChatMessage, type Conversation, type ConversationMode, type KnowledgeItem, type Resume, type ResumeVersion } from "./api";

const modeLabels: Record<ConversationMode, string> = {
  assistant: "求职助手",
  interview: "模拟面试官",
  candidate: "回答草稿",
};

const starterPrompts = [
  "根据我的背景，帮我梳理职业优势",
  "以 AI 应用开发岗位为目标，模拟一次面试",
  "帮我准备一个简洁的自我介绍",
];

function App() {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState("");
  const [contextOpen, setContextOpen] = useState(false);
  const [contextDraft, setContextDraft] = useState("");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [isSavingContext, setIsSavingContext] = useState(false);
  const [isLoadingMessages, setIsLoadingMessages] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [showMore, setShowMore] = useState(false);
  const [resumeOpen, setResumeOpen] = useState(false);
  const [resume, setResume] = useState<Resume | null>(null);
  const [resumeMarkdown, setResumeMarkdown] = useState("");
  const [resumeTitle, setResumeTitle] = useState("我的简历");
  const [resumeVersionDraft, setResumeVersionDraft] = useState<Record<string, unknown> | null>(null);
  const [isResumeLoading, setIsResumeLoading] = useState(false);
  const [isResumeSaving, setIsResumeSaving] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [resumeTab, setResumeTab] = useState<"resume" | "preferences" | "knowledge">("resume");
  const [candidateProfile, setCandidateProfile] = useState<CandidateProfile | null>(null);
  const [preferenceDraft, setPreferenceDraft] = useState<Record<string, unknown>>({});
  const [knowledgeItems, setKnowledgeItems] = useState<KnowledgeItem[]>([]);
  const [knowledgeDraft, setKnowledgeDraft] = useState("");
  const resumeFileRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const activeConversation = conversations.find((item) => item.id === activeId) ?? null;
  const visibleConversations = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase();
    return needle
      ? conversations.filter((item) => item.title.toLocaleLowerCase().includes(needle))
      : conversations;
  }, [conversations, search]);

  const refreshConversations = async () => {
    const items = await api.conversations();
    setConversations(items);
    return items;
  };

  useEffect(() => {
    void refreshConversations().then((items) => {
      if (items.length > 0) setActiveId(items[0].id);
    }).catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.message : "无法连接本地服务");
    });
  }, []);

  useEffect(() => {
    if (!activeId) {
      setMessages([]);
      return;
    }
    let cancelled = false;
    setMessages([]);
    setIsLoadingMessages(true);
    void api.messages(activeId).then((items) => {
      if (!cancelled) setMessages(items);
    }).catch((reason: unknown) => {
      if (!cancelled) setError(reason instanceof Error ? reason.message : "无法读取会话");
    }).finally(() => {
      if (!cancelled) setIsLoadingMessages(false);
    });
    setContextDraft(activeConversation?.context_text ?? "");
    setIsRenaming(false);
    setShowMore(false);
    return () => {
      cancelled = true;
    };
  }, [activeId]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages]);

  useEffect(() => {
    if (!contextOpen && !resumeOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setContextOpen(false);
        setResumeOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [contextOpen, resumeOpen]);

  const createConversation = async () => {
    const created = await api.createConversation();
    setConversations((current) => [created, ...current]);
    setActiveId(created.id);
    setMessages([]);
    setSidebarOpen(false);
    return created;
  };

  const handleSelectConversation = (id: string) => {
    if (isSending) return;
    setActiveId(id);
    setSidebarOpen(false);
    setError(null);
  };

  const handleRename = async () => {
    if (!activeConversation || !renameDraft.trim()) {
      setIsRenaming(false);
      return;
    }
    try {
      const updated = await api.patchConversation(activeConversation.id, { title: renameDraft.trim() });
      setConversations((current) => current.map((item) => item.id === updated.id ? updated : item));
      setIsRenaming(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "重命名失败");
    }
  };

  const handleModeChange = async (mode: ConversationMode) => {
    if (!activeConversation) return;
    try {
      const updated = await api.patchConversation(activeConversation.id, { mode });
      setConversations((current) => current.map((item) => item.id === updated.id ? updated : item));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "模式切换失败");
    }
  };

  const handleSaveContext = async () => {
    if (!activeConversation) return;
    setIsSavingContext(true);
    try {
      const updated = await api.patchConversation(activeConversation.id, { context_text: contextDraft });
      setConversations((current) => current.map((item) => item.id === updated.id ? updated : item));
      setContextOpen(false);
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存上下文失败");
    } finally {
      setIsSavingContext(false);
    }
  };

  const handleArchive = async () => {
    if (!activeConversation) return;
    try {
      await api.patchConversation(activeConversation.id, { archived: true });
      const remaining = (await api.conversations());
      setConversations(remaining);
      setActiveId(remaining[0]?.id ?? null);
      setShowMore(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "归档失败");
    }
  };

  const handleDelete = async () => {
    if (!activeConversation) return;
    if (!window.confirm(`确认删除“${activeConversation.title}”及其消息？`)) return;
    try {
      await api.deleteConversation(activeConversation.id);
      const remaining = await api.conversations();
      setConversations(remaining);
      setActiveId(remaining[0]?.id ?? null);
      setShowMore(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "删除失败");
    }
  };

  const handleSend = async (content = draft) => {
    const text = content.trim();
    if (!text || isSending) return;
    setDraft("");
    setError(null);
    setIsSending(true);
    let conversationForSend: Conversation | null = activeConversation;
    let optimisticUserId: string | null = null;
    let optimisticAssistantId: string | null = null;
    try {
      conversationForSend = conversationForSend ?? await createConversation();
      const conversation = conversationForSend;
      const conversationId = conversation.id;
      const userId = crypto.randomUUID();
      const assistantId = crypto.randomUUID();
      optimisticUserId = userId;
      optimisticAssistantId = assistantId;
      setMessages((current) => [
        ...current,
        {
          id: userId,
          conversation_id: conversationId,
          role: "user",
          content: text,
          status: "pending",
          model: null,
          context_snapshot: null,
          created_at: new Date().toISOString(),
        },
        {
          id: assistantId,
          conversation_id: conversationId,
          role: "assistant",
          content: "",
          status: "streaming",
          model: null,
          context_snapshot: conversation.context_text,
          created_at: new Date().toISOString(),
        },
      ]);
      await api.sendMessage(conversationId, text, {
        onToken: (part) => setMessages((current) => current.map((message) =>
          message.id === assistantId ? { ...message, content: message.content + part } : message,
        )),
        onDone: (messageId) => setMessages((current) => current.map((message) => {
          if (message.id === assistantId) return { ...message, id: messageId, status: "complete" };
          if (message.id === userId) return { ...message, status: "complete" };
          return message;
        })),
      });
      await refreshConversations();
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "回复生成失败";
      setError(message);
      let reconciled = false;
      if (conversationForSend) {
        try {
          const persisted = await api.messages(conversationForSend.id);
          setMessages(persisted);
          reconciled = true;
        } catch {
          // Preserve the visible failure state if the reconciliation request also fails.
        }
      }
      if (!reconciled) {
        setMessages((current) => current.map((item) => {
          if (item.id === optimisticUserId) return { ...item, status: "failed" };
          if (item.id === optimisticAssistantId) {
            return { ...item, content: item.content || "回复生成失败。", status: "failed" };
          }
          return item;
        }));
      }
    } finally {
      setIsSending(false);
      inputRef.current?.focus();
    }
  };

  const handleComposerKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  };

  const selectPrompt = (prompt: string) => {
    setDraft(prompt);
    inputRef.current?.focus();
  };

  const openResumePanel = async () => {
    setResumeOpen(true);
    setResumeError(null);
    setIsResumeLoading(true);
    try {
      const [items, profile, knowledge] = await Promise.all([api.resumes(), api.candidateProfile(), api.knowledge()]);
      const current = items[0] ?? null;
      setResume(current);
      setResumeTitle(current?.title ?? "我的简历");
      const latest = current?.versions[0];
      setResumeVersionDraft(latest?.structured_json ?? null);
      if (latest?.status === "pending_confirmation") setResumeMarkdown(latest.source_markdown);
      setCandidateProfile(profile);
      setPreferenceDraft(profile.preferences_json);
      setKnowledgeItems(knowledge);
    } catch (reason) {
      setResumeError(reason instanceof Error ? reason.message : "无法读取简历");
    } finally {
      setIsResumeLoading(false);
    }
  };

  const handleResumeFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!file.name.toLocaleLowerCase().endsWith(".md")) {
      setResumeError("第一版只支持 .md 文件");
      event.target.value = "";
      return;
    }
    try {
      const contents = await file.text();
      if (contents.length > 100000) {
        setResumeError("Markdown 简历不能超过 100,000 个字符");
        return;
      }
      setResumeMarkdown(contents);
      setResumeTitle(file.name.replace(/\.md$/i, "") || "我的简历");
      setResumeError(null);
    } catch {
      setResumeError("无法读取这个 Markdown 文件");
    } finally {
      event.target.value = "";
    }
  };

  const handleResumeImport = async () => {
    if (!resumeMarkdown.trim()) {
      setResumeError("请先选择或粘贴 Markdown 简历");
      return;
    }
    setIsResumeSaving(true);
    try {
      const imported = await api.importResume(resumeTitle.trim() || "我的简历", resumeMarkdown);
      setResume(imported);
      const latest = imported.versions[0];
      setResumeVersionDraft(latest?.structured_json ?? null);
      setResumeError(null);
    } catch (reason) {
      setResumeError(reason instanceof Error ? reason.message : "导入简历失败");
    } finally {
      setIsResumeSaving(false);
    }
  };

  const handleResumeConfirm = async (version: ResumeVersion) => {
    if (!resumeVersionDraft) return;
    setIsResumeSaving(true);
    try {
      await api.confirmResumeVersion(version.id, resumeVersionDraft);
      const updated = await api.resumes();
      setResume(updated[0] ?? null);
      setResumeVersionDraft(updated[0]?.versions[0]?.structured_json ?? null);
      setResumeError(null);
    } catch (reason) {
      setResumeError(reason instanceof Error ? reason.message : "确认简历失败");
    } finally {
      setIsResumeSaving(false);
    }
  };

  const handleSavePreferences = async () => {
    setIsResumeSaving(true);
    try {
      const updated = await api.patchCandidateProfile({ preferences_json: preferenceDraft });
      setCandidateProfile(updated);
      setPreferenceDraft(updated.preferences_json);
      setResumeError(null);
    } catch (reason) {
      setResumeError(reason instanceof Error ? reason.message : "保存求职偏好失败");
    } finally {
      setIsResumeSaving(false);
    }
  };

  const handleAddKnowledge = async () => {
    const content = knowledgeDraft.trim();
    if (!content) return;
    setIsResumeSaving(true);
    try {
      const created = await api.createKnowledge(content);
      setKnowledgeItems((current) => [created, ...current]);
      setKnowledgeDraft("");
      setResumeError(null);
    } catch (reason) {
      setResumeError(reason instanceof Error ? reason.message : "添加知识条目失败");
    } finally {
      setIsResumeSaving(false);
    }
  };

  const handleToggleKnowledge = async (item: KnowledgeItem) => {
    try {
      const updated = await api.patchKnowledge(item.id, { confirmed: !item.confirmed });
      setKnowledgeItems((current) => current.map((entry) => entry.id === updated.id ? updated : entry));
    } catch (reason) {
      setResumeError(reason instanceof Error ? reason.message : "更新知识确认状态失败");
    }
  };

  const updatePreference = (key: string, value: string, list = false) => {
    setPreferenceDraft((current) => ({
      ...current,
      [key]: list ? value.split("\n").map((item) => item.trim()).filter(Boolean) : value,
    }));
  };

  const updateResumeField = (key: string, value: string) => {
    setResumeVersionDraft((current) => {
      const next = structuredClone(current ?? {});
      if (["name", "email", "phone", "location"].includes(key)) {
        next.basics = { ...((next.basics as Record<string, unknown> | undefined) ?? {}), [key]: value };
      } else if (["summary", "skills", "experience", "projects", "education", "certifications", "languages"].includes(key)) {
        next[key] = ["skills", "experience", "projects", "education", "certifications", "languages"].includes(key)
          ? value.split("\n").map((line) => line.trim()).filter(Boolean)
          : value;
      }
      return next;
    });
  };

  const renderResumeField = (key: string, label: string, value: unknown, multiline = false, list = false) => {
    const text = Array.isArray(value) ? value.join("\n") : typeof value === "string" ? value : "";
    return (
      <label className={`resume-field ${multiline || list ? "resume-field-wide" : ""}`} key={key}>
        <span>{label}</span>
        {multiline || list ? (
          <textarea value={text} onChange={(event) => updateResumeField(key, event.target.value)} rows={list ? 4 : 3} placeholder={list ? "每行一项" : "未识别，可补充"} />
        ) : (
          <input value={text} onChange={(event) => updateResumeField(key, event.target.value)} placeholder="未识别，可补充" />
        )}
      </label>
    );
  };

  return (
    <div className="app-shell taste-workspace">
      {sidebarOpen && <button className="sidebar-backdrop" aria-label="关闭侧栏" onClick={() => setSidebarOpen(false)} />}
      <aside className={`sidebar ${sidebarOpen ? "sidebar-open" : ""} ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}>
        <div className="brand-row">
          <div className="brand-mark"><BriefcaseBusiness size={18} strokeWidth={2.2} /></div>
          <div className="brand-copy">
            <span className="brand-name">JobPilot</span>
            <span className="brand-subtitle">求职工作台</span>
          </div>
          <button className="icon-button sidebar-close" title="关闭侧栏" aria-label="关闭侧栏" onClick={() => setSidebarOpen(false)}>
            <X size={17} />
          </button>
          <button
            className="icon-button sidebar-toggle"
            title={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
            aria-label={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
            onClick={() => setSidebarCollapsed((value) => !value)}
          >
            <PanelLeft size={17} />
          </button>
        </div>

        <button className="new-chat-button" onClick={() => void createConversation()} disabled={isSending}>
          <Plus size={17} />
          <span>新建对话</span>
        </button>

        <div className="sidebar-search">
          <MessageSquareText size={16} />
          <input
            aria-label="搜索对话"
            placeholder="搜索对话"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          {search && <button className="search-clear" aria-label="清除搜索" onClick={() => setSearch("")}><X size={14} /></button>}
        </div>

        <div className="conversation-section-label">
          <span>最近对话</span>
          <span className="conversation-count">{visibleConversations.length}</span>
        </div>
        <div className="conversation-list">
          {visibleConversations.map((item) => (
            <button
              className={`conversation-row ${activeId === item.id ? "conversation-active" : ""}`}
              key={item.id}
              onClick={() => handleSelectConversation(item.id)}
              disabled={isSending}
              title={item.title}
            >
              <MessageSquareText size={16} />
              <span>{item.title}</span>
            </button>
          ))}
          {visibleConversations.length === 0 && (
            <div className="sidebar-empty">{search ? "没有匹配的对话" : "还没有对话"}</div>
          )}
        </div>

        <div className="sidebar-bottom">
          <div className="local-state"><span className="state-dot" /><span>本地工作区</span><span className="local-state-separator" /> <span>未公开</span></div>
        </div>
      </aside>

      <main className="main-panel">
        <header className="topbar">
          <button className="icon-button mobile-menu" title="打开侧栏" aria-label="打开侧栏" onClick={() => setSidebarOpen(true)}>
            <Menu size={19} />
          </button>
          <div className="conversation-title-area">
            <span className="topbar-kicker">对话</span>
            {isRenaming ? (
              <input
                className="rename-input"
                autoFocus
                value={renameDraft}
                onChange={(event) => setRenameDraft(event.target.value)}
                onBlur={() => void handleRename()}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void handleRename();
                  if (event.key === "Escape") setIsRenaming(false);
                }}
              />
            ) : (
              <>
                <h1>{activeConversation?.title ?? "新对话"}</h1>
                {activeConversation && (
                  <button
                    className="title-edit-button"
                    title="重命名会话"
                    aria-label="重命名会话"
                    onClick={() => {
                      setRenameDraft(activeConversation.title);
                      setIsRenaming(true);
                    }}
                  >
                    <Pencil size={13} />
                  </button>
                )}
              </>
            )}
          </div>
          <div className="topbar-actions">
            {activeConversation && (
              <>
                <label className="mode-select-wrap">
                  <span className="mode-select-label">模式</span>
                  <select
                    aria-label="对话模式"
                    value={activeConversation.mode}
                    onChange={(event) => void handleModeChange(event.target.value as ConversationMode)}
                    disabled={isSending}
                  >
                    {Object.entries(modeLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                  <ChevronDown size={14} />
                </label>
                <button className={`context-button ${activeConversation.context_text ? "context-active" : ""}`} onClick={() => {
                  setContextDraft(activeConversation.context_text);
                  setContextOpen(true);
                }}>
                  <FileText size={16} />
                  <span>会话资料</span>
                  {activeConversation.context_text && <span className="context-indicator" />}
                </button>
                <button className={`context-button ${resume?.current_version_id ? "context-active" : ""}`} onClick={() => void openResumePanel()}>
                  <BriefcaseBusiness size={16} />
                  <span>简历事实</span>
                  {resume?.current_version_id && <span className="context-indicator" />}
                </button>
                <div className="more-wrap">
                  <button className="icon-button" title="更多操作" aria-label="更多操作" onClick={() => setShowMore((value) => !value)}>
                    <MoreHorizontal size={19} />
                  </button>
                  {showMore && (
                    <div className="more-menu">
                      <button onClick={() => void handleArchive()} disabled={isSending}><Archive size={15} />归档会话</button>
                      <button className="danger-menu-item" onClick={() => void handleDelete()} disabled={isSending}><Trash2 size={15} />删除会话</button>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </header>

        {error && (
          <div className="error-banner" role="alert">
            <CircleHelp size={16} />
            <span>{error}</span>
            <button title="关闭提示" aria-label="关闭提示" onClick={() => setError(null)}><X size={15} /></button>
          </div>
        )}

        <section className="chat-scroll" ref={scrollRef} aria-live="polite">
          {!activeConversation || messages.length === 0 ? (
            <div className="welcome-state">
              <div className="welcome-mark"><Sparkles size={21} /></div>
              <div className="welcome-kicker">你的求职工作台</div>
              <h2>把下一步想清楚</h2>
              <p>从简历事实、岗位目标或面试问题开始，JobPilot 会在当前会话里持续跟进。</p>
              <div className="starter-list">
                {starterPrompts.map((prompt) => (
                  <button key={prompt} className="starter-prompt" onClick={() => selectPrompt(prompt)}>
                    <span>{prompt}</span>
                    <ArrowDown size={15} />
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="message-list">
              {isLoadingMessages && <div className="loading-line">正在读取对话…</div>}
              {messages.map((message) => (
                <article className={`message-row ${message.role === "user" ? "message-user" : "message-assistant"}`} key={message.id}>
                  <div className={`message-avatar ${message.role === "user" ? "avatar-user" : "avatar-assistant"}`}>
                    {message.role === "user" ? <span>我</span> : <Sparkles size={15} />}
                  </div>
                  <div className="message-content-wrap">
                    <div className="message-meta">
                      <strong>{message.role === "user" ? "你" : "JobPilot"}</strong>
                      {message.role === "assistant" && message.model && <span>{message.model}</span>}
                      {message.role === "user" && message.status === "pending" && <span className="failed-label">等待回复</span>}
                      {message.status === "failed" && <span className="failed-label">回复失败</span>}
                      {message.status === "interrupted" && <span className="failed-label">已中断</span>}
                    </div>
                    <div className={`message-content ${message.status === "failed" || message.status === "interrupted" ? "message-failed" : ""}`}>
                      {message.content || (isSending && message.role === "assistant" ? <span className="typing-indicator"><i /><i /><i /></span> : "")}
                    </div>
                  </div>
                </article>
              ))}
              <div className="message-end-anchor" />
            </div>
          )}
        </section>

        <footer className="composer-area">
          <div className="composer-box">
            <textarea
              ref={inputRef}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleComposerKeyDown}
              placeholder="写下问题、岗位要求或面试回答…"
              rows={1}
              disabled={isSending}
              aria-label="输入消息"
            />
            <div className="composer-toolbar">
                <span className="composer-mode"><span className="composer-mode-dot" />{activeConversation ? modeLabels[activeConversation.mode] : "求职助手"}</span>
              <div className="composer-actions">
                <button className="send-button" title="发送消息" aria-label="发送消息" onClick={() => void handleSend()} disabled={!draft.trim() || isSending}>
                  {isSending ? <span className="send-spinner" /> : <Send size={16} />}
                </button>
              </div>
            </div>
          </div>
          <div className="composer-footnote">AI 生成内容可能需要核实。</div>
        </footer>
      </main>

      {contextOpen && (
        <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setContextOpen(false);
        }}>
          <section className="context-dialog" role="dialog" aria-modal="true" aria-labelledby="context-title">
            <header className="context-dialog-header">
              <div>
                <span className="dialog-eyebrow">当前会话 · 仅本会话使用</span>
                <h2 id="context-title">会话资料</h2>
              </div>
              <button className="icon-button" title="关闭" aria-label="关闭" onClick={() => setContextOpen(false)}><X size={18} /></button>
            </header>
            <textarea
              className="context-textarea"
              value={contextDraft}
              maxLength={30000}
              onChange={(event) => setContextDraft(event.target.value)}
              placeholder="添加当前会话需要参考的背景信息…"
              autoFocus
            />
            <div className="context-dialog-footer">
              <span>{contextDraft.length.toLocaleString()} / 30,000</span>
              <div>
                <button className="secondary-button" onClick={() => setContextOpen(false)}>取消</button>
                <button className="primary-button" onClick={() => void handleSaveContext()} disabled={isSavingContext}>
                  {isSavingContext ? "保存中…" : <><Check size={15} />保存上下文</>}
                </button>
              </div>
            </div>
          </section>
        </div>
      )}

      {resumeOpen && (
        <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setResumeOpen(false);
        }}>
          <section className="resume-dialog" role="dialog" aria-modal="true" aria-labelledby="resume-title">
            <header className="context-dialog-header">
              <div>
                <span className="dialog-eyebrow">事实层 · 人工确认后生效</span>
                <h2 id="resume-title">简历事实</h2>
              </div>
              <button className="icon-button" title="关闭" aria-label="关闭" onClick={() => setResumeOpen(false)}><X size={18} /></button>
            </header>
            <div className="resume-tabs" role="tablist" aria-label="求职资料分区">
              <button className={resumeTab === "resume" ? "resume-tab-active" : ""} onClick={() => setResumeTab("resume")}>简历版本</button>
              <button className={resumeTab === "preferences" ? "resume-tab-active" : ""} onClick={() => setResumeTab("preferences")}>求职偏好</button>
              <button className={resumeTab === "knowledge" ? "resume-tab-active" : ""} onClick={() => setResumeTab("knowledge")}>知识条目</button>
            </div>
            {resumeError && <div className="resume-error" role="alert">{resumeError}</div>}
            {isResumeLoading ? <div className="resume-loading">读取简历版本…</div> : (
              <>
              {resumeTab === "resume" && <>
                <div className="resume-import-block">
                  <div className="resume-section-heading">
                    <div>
                      <strong>导入 Markdown</strong>
                      <span>会发送到当前模型端点解析；未确认前不会作为事实</span>
                    </div>
                    <button className="secondary-button" onClick={() => resumeFileRef.current?.click()}><Upload size={14} />选择文件</button>
                    <input ref={resumeFileRef} type="file" accept=".md,text/markdown" hidden onChange={(event) => void handleResumeFile(event)} />
                  </div>
                  <input className="resume-title-input" aria-label="简历名称" value={resumeTitle} onChange={(event) => setResumeTitle(event.target.value)} placeholder="简历名称" />
                  <textarea className="resume-source-input" aria-label="Markdown 简历内容" value={resumeMarkdown} maxLength={100000} onChange={(event) => setResumeMarkdown(event.target.value)} placeholder="# 姓名\n\n## 技能\n\n- Python" />
                  <button className="primary-button resume-import-button" onClick={() => void handleResumeImport()} disabled={isResumeSaving || !resumeMarkdown.trim()}>{isResumeSaving ? "解析中…" : "解析并保存版本"}</button>
                </div>
                {resume?.versions[0] && (
                  <div className="resume-review-block">
                    <div className="resume-section-heading">
                      <div>
                        <strong>解析预览</strong>
                        <span>{resume.versions[0].status === "confirmed" ? "确认版本会自动加入求职对话上下文" : "待确认，不会作为自动回答事实"}</span>
                      </div>
                      <span className={`resume-status ${resume.versions[0].status === "confirmed" ? "resume-status-confirmed" : ""}`}>{resume.versions[0].status === "confirmed" ? "已确认" : "待确认"}</span>
                    </div>
                    {(() => {
                      const data = resumeVersionDraft ?? resume.versions[0].structured_json;
                      const basics = (data.basics as Record<string, unknown> | undefined) ?? {};
                      return (
                        <div className="resume-facts-form">
                          <div className="resume-field-group"><h3>基本信息</h3><div className="resume-field-grid">
                            {renderResumeField("name", "姓名", basics.name)}
                            {renderResumeField("email", "邮箱", basics.email)}
                            {renderResumeField("phone", "电话", basics.phone)}
                            {renderResumeField("location", "所在地", basics.location)}
                          </div></div>
                          <div className="resume-field-group"><h3>经历与能力</h3><div className="resume-field-grid">
                            {renderResumeField("summary", "个人简介", data.summary, true)}
                            {renderResumeField("skills", "技能", data.skills, false, true)}
                            {renderResumeField("experience", "工作经历", data.experience, false, true)}
                            {renderResumeField("projects", "项目经历", data.projects, false, true)}
                            {renderResumeField("education", "教育经历", data.education, false, true)}
                            {renderResumeField("certifications", "证书与奖项", data.certifications, false, true)}
                            {renderResumeField("languages", "语言能力", data.languages, false, true)}
                          </div></div>
                        </div>
                      );
                    })()}
                    {resume.versions[0].status !== "confirmed" && <button className="primary-button resume-confirm-button" onClick={() => void handleResumeConfirm(resume.versions[0])} disabled={isResumeSaving}><Check size={15} />确认这份简历事实</button>}
                  </div>
                )}
                {!resume && <div className="resume-empty">还没有简历版本。选择 Markdown 文件或粘贴内容开始。</div>}
              </>}
              {resumeTab === "preferences" && (
                <div className="resume-review-block preference-panel">
                  <div className="resume-section-heading"><div><strong>求职偏好</strong><span>{candidateProfile?.status === "draft" ? "简历事实之外的信息必须由你明确填写" : "这些偏好会单独保存，不会修改简历版本"}</span></div></div>
                  <label className="resume-field resume-field-wide"><span>目标岗位（每行一个）</span><textarea value={Array.isArray(preferenceDraft.target_roles) ? preferenceDraft.target_roles.join("\n") : ""} onChange={(event) => updatePreference("target_roles", event.target.value, true)} rows={3} placeholder="AI 应用开发工程师" /></label>
                  <label className="resume-field resume-field-wide"><span>目标城市（每行一个）</span><textarea value={Array.isArray(preferenceDraft.cities) ? preferenceDraft.cities.join("\n") : ""} onChange={(event) => updatePreference("cities", event.target.value, true)} rows={3} placeholder="上海\n杭州" /></label>
                  <div className="resume-field-grid">
                    <label className="resume-field"><span>最低薪资</span><input value={String(preferenceDraft.salary_min ?? "")} onChange={(event) => updatePreference("salary_min", event.target.value)} placeholder="例如 20K" /></label>
                    <label className="resume-field"><span>最高薪资</span><input value={String(preferenceDraft.salary_max ?? "")} onChange={(event) => updatePreference("salary_max", event.target.value)} placeholder="例如 35K" /></label>
                    <label className="resume-field"><span>远程偏好</span><select value={String(preferenceDraft.remote_preference ?? "未确认")} onChange={(event) => updatePreference("remote_preference", event.target.value)}><option>未确认</option><option>接受远程</option><option>仅现场</option></select></label>
                    <label className="resume-field"><span>工作类型</span><select value={String(preferenceDraft.employment_type ?? "未确认")} onChange={(event) => updatePreference("employment_type", event.target.value)}><option>未确认</option><option>全职</option><option>实习</option><option>校招</option></select></label>
                  </div>
                  <button className="primary-button resume-confirm-button" onClick={() => void handleSavePreferences()} disabled={isResumeSaving}><Check size={15} />保存求职偏好</button>
                </div>
              )}
              {resumeTab === "knowledge" && (
                <div className="resume-review-block knowledge-panel">
                  <div className="resume-section-heading"><div><strong>知识条目</strong><span>只有确认后的条目才能用于自动回答</span></div></div>
                  <textarea className="resume-source-input" value={knowledgeDraft} onChange={(event) => setKnowledgeDraft(event.target.value)} placeholder="添加一条需要长期记住的事实…" rows={4} />
                  <button className="primary-button resume-import-button" onClick={() => void handleAddKnowledge()} disabled={isResumeSaving || !knowledgeDraft.trim()}>添加待确认条目</button>
                  <div className="knowledge-list">
                    {knowledgeItems.length === 0 && <div className="resume-empty">还没有知识条目。</div>}
                    {knowledgeItems.map((item) => <div className="knowledge-item" key={item.id}><div><span className="knowledge-state">{item.confirmed ? "已确认" : "待确认"}</span><p>{item.content}</p></div><button className="secondary-button" onClick={() => void handleToggleKnowledge(item)}>{item.confirmed ? "撤销确认" : "确认事实"}</button></div>)}
                  </div>
                </div>
              )}
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

export default App;

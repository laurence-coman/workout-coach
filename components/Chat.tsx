"use client";

import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { SOURCES, SOURCE_TAG_RE } from "@/components/sources";

type Msg = { role: "user" | "assistant" | "tool"; content: string; created_at?: string };
type Session = { id: string; title: string | null; created_at: string };

function toPlainText(md: string) {
  return md
    .replace(SOURCE_TAG_RE, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/\*(.+?)\*/g, "$1")
    .replace(/^#{1,4}\s*/gm, "")
    .replace(/`/g, "");
}

function withSourceChips(md: string) {
  return md.replace(SOURCE_TAG_RE, (_, tag) => `[ⓘ](#src:${encodeURIComponent(tag)})`);
}

function sessionLabel(s: Session) {
  return s.title || "New conversation";
}

function sessionDate(s: Session) {
  return new Date(s.created_at).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

export default function Chat() {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [booting, setBooting] = useState(true);
  const [copied, setCopied] = useState<number | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [sourceTag, setSourceTag] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const loadingRef = useRef(false);
  const sessionRef = useRef<string | null>(null);
  const awaitingRef = useRef<string | null>(null);
  loadingRef.current = loading;
  sessionRef.current = sessionId;

  // Wait for a reply the server is still writing (or already saved) and show
  // it when it lands. Used when the live stream is lost - backgrounded phone,
  // dropped socket, switching tabs - because the server always finishes and
  // saves the reply on its own. sentText = the message just sent, or null
  // when resuming on a conversation whose last message is unanswered.
  function awaitReply(sid: string, sentText: string | null) {
    if (awaitingRef.current === sid) return;
    awaitingRef.current = sid;
    let done = false;
    let attempt = 0;
    const finish = (m?: Msg[], note?: string) => {
      if (done) return;
      done = true;
      awaitingRef.current = null;
      document.removeEventListener("visibilitychange", onBack);
      if (sessionRef.current === sid) {
        if (m) setMessages(note ? [...m, { role: "assistant", content: note }] : m);
        else if (note) setMessages((cur) => [...cur, { role: "assistant", content: note }]);
        setLoading(false);
      }
    };
    const retry = () => {
      if (done) return;
      if (attempt < 72) setTimeout(check, 5000);
      else finish(undefined, "Still no reply after several minutes. Send it again.");
    };
    const check = () => {
      if (done) return;
      if (sessionRef.current !== sid) {
        // moved to another conversation; openSession resumes if he comes back
        done = true;
        awaitingRef.current = null;
        document.removeEventListener("visibilitychange", onBack);
        return;
      }
      attempt++;
      fetch(`/api/messages?session_id=${sid}`, { cache: "no-store" })
        .then((r) => r.json())
        .then((m: Msg[]) => {
          if (done) return;
          if (!Array.isArray(m)) return retry();
          let idx = -1;
          for (let i = m.length - 1; i >= 0; i--) {
            if (m[i].role === "user" && (sentText === null || m[i].content === sentText)) {
              idx = i;
              break;
            }
          }
          if (idx >= 0 && m.slice(idx + 1).some((x) => x.role === "assistant")) {
            return finish(m);
          }
          if (sentText !== null && idx < 0 && attempt >= 5) {
            // The request itself never arrived - give him his text back.
            setInput(sentText);
            return finish(
              m,
              "That message never reached the coach - the connection dropped before it sent. It's back in the box below; send it again."
            );
          }
          retry();
        })
        .catch(retry);
    };
    const onBack = () => {
      if (document.visibilityState === "visible") check();
    };
    document.addEventListener("visibilitychange", onBack);
    setTimeout(check, 2500);
  }

  // A conversation whose newest message is his, sent in the last few minutes,
  // means the coach is still replying (or the reply landed while he was away).
  function resumeIfUnanswered(sid: string, m: Msg[]) {
    const last = m[m.length - 1];
    if (!last || last.role !== "user" || !last.created_at) return;
    const ageMs = Date.now() - new Date(last.created_at).getTime();
    if (ageMs < 6 * 60 * 1000) {
      setLoading(true);
      awaitReply(sid, null);
    }
  }

  // Coming back to a backgrounded tab: the coach may have finished while we
  // were away - reload this conversation from the server.
  useEffect(() => {
    const onVisible = () => {
      const sid = sessionRef.current;
      if (document.visibilityState === "visible" && !loadingRef.current && sid) {
        fetch(`/api/messages?session_id=${sid}`, { cache: "no-store" })
          .then((r) => r.json())
          .then((m) => {
            if (!Array.isArray(m) || sessionRef.current !== sid || loadingRef.current) return;
            setMessages(m);
            resumeIfUnanswered(sid, m);
          });
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function openSession(id: string) {
    setSessionId(id);
    sessionRef.current = id;
    setHistoryOpen(false);
    setLoading(false);
    const m = await fetch(`/api/messages?session_id=${id}`, { cache: "no-store" }).then((r) => r.json());
    const list: Msg[] = Array.isArray(m) ? m : [];
    setMessages(list);
    resumeIfUnanswered(id, list);
  }

  async function newChat() {
    const s = await fetch("/api/sessions", { method: "POST" }).then((r) => r.json());
    if (s?.id) {
      setSessions((prev) => [s, ...prev]);
      setSessionId(s.id);
      setMessages([]);
      setHistoryOpen(false);
    }
  }

  async function renameSession(id: string) {
    const title = editTitle.trim();
    setEditingId(null);
    if (!title) return;
    setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, title } : s)));
    await fetch("/api/sessions", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, title }),
    });
  }

  async function deleteSession(id: string) {
    if (!window.confirm("Delete this conversation? Workout logs are unaffected.")) return;
    setSessions((prev) => prev.filter((s) => s.id !== id));
    await fetch("/api/sessions", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    if (sessionId === id) {
      const rest = sessions.filter((s) => s.id !== id);
      if (rest.length > 0) openSession(rest[0].id);
      else newChat();
    }
  }

  // The 6am job often runs before the ring has synced. Opening the app in
  // the morning retries the readiness check (the server posts at most once).
  useEffect(() => {
    const tryMorning = () => {
      const now = new Date();
      const h = now.getHours();
      if (document.visibilityState !== "visible" || h < 4 || h >= 14) return;
      const day = now.toLocaleDateString("en-CA");
      try {
        if (localStorage.getItem("morningPosted") === day) return;
        const last = Number(localStorage.getItem("morningTriedAt") ?? 0);
        if (Date.now() - last < 10 * 60 * 1000) return;
        localStorage.setItem("morningTriedAt", String(Date.now()));
      } catch {}
      fetch("/api/brief?phase=morning", { cache: "no-store" })
        .then((r) => r.json())
        .then((j) => {
          if (j?.posted || j?.reason === "already posted") {
            try {
              localStorage.setItem("morningPosted", day);
            } catch {}
          }
          if (j?.posted) {
            fetch("/api/sessions")
              .then((r) => r.json())
              .then((s) => Array.isArray(s) && setSessions(s));
            const sid = sessionRef.current;
            if (sid && j.session === sid && !loadingRef.current) {
              fetch(`/api/messages?session_id=${sid}`, { cache: "no-store" })
                .then((r) => r.json())
                .then((m) => Array.isArray(m) && setMessages(m));
            }
          }
        })
        .catch(() => {});
    };
    tryMorning();
    document.addEventListener("visibilitychange", tryMorning);
    return () => document.removeEventListener("visibilitychange", tryMorning);
  }, []);

  useEffect(() => {
    (async () => {
      const s = await fetch("/api/sessions").then((r) => r.json());
      const list: Session[] = Array.isArray(s) ? s : [];
      setSessions(list);
      if (list.length > 0) {
        await openSession(list[0].id);
      } else {
        await newChat();
      }
      setBooting(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function send() {
    const text = input.trim();
    if (!text || loading || !sessionId) return;
    const sid = sessionId;
    setInput("");
    setMessages((m) => [...m, { role: "user", content: text }]);
    setLoading(true);
    let handedOff = false;
    let httpError: string | null = null;
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: text, session_id: sid }),
      });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        httpError = data.error || `Request failed (${res.status})`;
        throw new Error(httpError ?? "Request failed");
      }
      // Start an empty assistant bubble and stream into it
      setMessages((m) => [...m, { role: "assistant", content: "" }]);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let sawEnd = false;
      const append = (delta: string) =>
        setMessages((m) => {
          const copy = [...m];
          const last = copy[copy.length - 1];
          if (last?.role === "assistant") {
            copy[copy.length - 1] = { ...last, content: last.content + delta };
          }
          return copy;
        });
      // The server sends a heartbeat every 8s. 25s of silence means the
      // socket is dead (a phone coming back from the background often leaves
      // a read hanging forever instead of failing).
      const STALL_MS = 25000;
      for (;;) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stalled = new Promise<"stalled">((resolve) => {
          timer = setTimeout(() => resolve("stalled"), STALL_MS);
        });
        const r = await Promise.race([reader.read(), stalled]);
        if (timer) clearTimeout(timer);
        if (r === "stalled") {
          reader.cancel().catch(() => {});
          throw new Error("stalled");
        }
        const { done, value } = r;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          let evt: { t: string; v?: string };
          try {
            evt = JSON.parse(line);
          } catch {
            continue;
          }
          if (evt.t === "d" && evt.v) append(evt.v);
          else if (evt.t === "end") sawEnd = true;
          else if (evt.t === "tool" && evt.v) {
            // tool tick, then a fresh bubble for the follow-up text
            setMessages((m) => {
              const copy = m.filter(
                (x, i) => !(i === m.length - 1 && x.role === "assistant" && !x.content)
              );
              return [
                ...copy,
                { role: "tool", content: `✓ ${evt.v}` },
                { role: "assistant", content: "" },
              ];
            });
          } else if (evt.t === "err" && evt.v) {
            sawEnd = true;
            append(`\n\nSomething went wrong: ${evt.v}`);
          }
        }
      }
      // A stream that closes without the end marker was cut off mid-reply:
      // what is on screen is partial. The full reply is coming from the server.
      if (!sawEnd) throw new Error("truncated");
      // Stream finished: if nothing arrived, say so instead of vanishing.
      setMessages((m) => {
        const last = m[m.length - 1];
        if (last?.role === "assistant" && !last.content) {
          const anyContent = m.some((x) => x.role === "assistant" && x.content);
          const copy = m.slice(0, -1);
          if (!anyContent || m.filter((x) => x.role === "assistant").length === 1) {
            copy.push({
              role: "assistant",
              content: "No reply came through - that one's on me, not you. Send it again.",
            });
          }
          return copy;
        }
        return m;
      });
      // refresh titles (first message names the session)
      fetch("/api/sessions")
        .then((r) => r.json())
        .then((s) => Array.isArray(s) && setSessions(s));
    } catch {
      if (httpError) {
        // The server answered with an error straight away - nothing to wait for.
        const msg = httpError;
        setMessages((m) => [...m, { role: "assistant", content: `Something went wrong: ${msg}` }]);
      } else {
        // Stream lost (backgrounded phone, dropped socket, cut-off reply).
        // The server keeps generating and saves the reply - wait for it.
        setMessages((m) => [
          ...m.filter((x, i) => !(i === m.length - 1 && x.role === "assistant" && !x.content)),
          { role: "tool", content: "✓ Connection dropped - picking up your coach's reply…" },
        ]);
        handedOff = true;
        awaitReply(sid, text);
      }
    } finally {
      if (!handedOff) setLoading(false);
    }
  }

  const sidebar = (
    <aside className={`sessions-panel ${historyOpen ? "open" : ""}`}>
      <button className="btn new-chat" onClick={newChat}>
        + New chat
      </button>
      <div className="sessions-list">
        {sessions.map((s) => (
          <div
            key={s.id}
            className={`session-item ${s.id === sessionId ? "active" : ""}`}
            onClick={() => editingId !== s.id && openSession(s.id)}
          >
            {editingId === s.id ? (
              <input
                className="session-edit"
                autoFocus
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") renameSession(s.id);
                  if (e.key === "Escape") setEditingId(null);
                }}
                onBlur={() => renameSession(s.id)}
                onClick={(e) => e.stopPropagation()}
              />
            ) : (
              <>
                <span className="session-title">{sessionLabel(s)}</span>
                <span className="session-actions">
                  <button
                    className="icon-btn"
                    title="Rename"
                    onClick={(e) => {
                      e.stopPropagation();
                      setEditingId(s.id);
                      setEditTitle(sessionLabel(s));
                    }}
                  >
                    ✎
                  </button>
                  <button
                    className="icon-btn"
                    title="Delete"
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteSession(s.id);
                    }}
                  >
                    ✕
                  </button>
                </span>
                <span className="session-date">{sessionDate(s)}</span>
              </>
            )}
          </div>
        ))}
      </div>
    </aside>
  );

  return (
    <div className="chat-layout">
      {sidebar}
      {historyOpen && (
        <div className="scrim" onClick={() => setHistoryOpen(false)} />
      )}
      <div className="chat-container">
        <div className="chat-topbar">
          <button
            className="btn btn-secondary history-toggle"
            onClick={() => setHistoryOpen(true)}
          >
            History
          </button>
          <button className="btn btn-secondary history-toggle" onClick={newChat}>
            + New
          </button>
        </div>
        <div className="chat-messages">
          {booting && <div className="msg msg-assistant">Loading your conversations…</div>}
          {!booting && messages.length === 0 && (
            <div className="empty-state">
              <p className="empty-title">What did you do today?</p>
              <p className="empty-sub">
                Log a workout, ask for a plan, or check in on your training.
              </p>
              <div className="chips">
                {[
                  "Plan my next workout",
                  "Log today's session",
                  "How's my training load this week?",
                ].map((c) => (
                  <button key={c} className="chip" onClick={() => setInput(c)}>
                    {c}
                  </button>
                ))}
              </div>
            </div>
          )}
          {messages.map((m, i) =>
            m.role === "tool" ? (
              <div key={i} className="msg-tool">
                {m.content}
              </div>
            ) : (
              <div
                key={i}
                className={`msg ${m.role === "user" ? "msg-user" : "msg-assistant"}`}
              >
                {m.role === "assistant" ? (
                  <div className="md">
                    <ReactMarkdown
                      components={{
                        a: ({ href, children }) => {
                          if (href?.startsWith("#src:")) {
                            const tag = decodeURIComponent(href.slice(5));
                            return (
                              <button
                                className="src-chip"
                                title={SOURCES[tag]?.name ?? tag}
                                onClick={() => setSourceTag(tag)}
                              >
                                {SOURCES[tag]?.label ?? "ⓘ"}
                              </button>
                            );
                          }
                          return (
                            <a href={href} target="_blank" rel="noreferrer">
                              {children}
                            </a>
                          );
                        },
                      }}
                    >
                      {withSourceChips(m.content)}
                    </ReactMarkdown>
                  </div>
                ) : (
                  m.content
                )}
                {m.role === "assistant" && (
                  <button
                    className="copy-btn"
                    title="Copy to clipboard"
                    onClick={() => {
                      navigator.clipboard.writeText(toPlainText(m.content));
                      setCopied(i);
                      setTimeout(() => setCopied(null), 1500);
                    }}
                  >
                    {copied === i ? "Copied ✓" : "Copy"}
                  </button>
                )}
              </div>
            )
          )}
          {loading && (
            <div className="msg msg-assistant typing">
              <span />
              <span />
              <span />
            </div>
          )}
          <div ref={bottomRef} />
        </div>
        {sourceTag && SOURCES[sourceTag] && (
          <div className="modal-scrim" onClick={() => setSourceTag(null)}>
            <div className="fb-modal" onClick={(e) => e.stopPropagation()}>
              <h2>{SOURCES[sourceTag].name}</h2>
              <p className="src-desc">{SOURCES[sourceTag].desc}</p>
              <div className="fb-actions">
                {SOURCES[sourceTag].url && (
                  <a
                    className="btn btn-secondary"
                    href={SOURCES[sourceTag].url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Learn more ↗
                  </a>
                )}
                <button className="btn" onClick={() => setSourceTag(null)}>
                  Close
                </button>
              </div>
            </div>
          </div>
        )}
        <div className="chat-input-row">
          <textarea
            rows={2}
            value={input}
            placeholder="e.g. Ran 5k this morning, felt easy. What should I do tomorrow?"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              // Touch devices: Enter = line break (send button sends).
              // Desktop: Enter sends, Shift+Enter = line break.
              const touch =
                typeof window !== "undefined" &&
                window.matchMedia("(pointer: coarse)").matches;
              if (e.key === "Enter" && !e.shiftKey && !touch) {
                e.preventDefault();
                send();
              }
            }}
          />
          <button className="btn send-btn" onClick={send} disabled={loading}>
            Send
          </button>
        </div>
      </div>
    </div>
  );
}

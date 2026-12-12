import Activity from "lucide-react/icons/activity";
import ArrowDown from "lucide-react/icons/arrow-down";
import ArrowLeft from "lucide-react/icons/arrow-left";
import Check from "lucide-react/icons/check";
import ChevronDown from "lucide-react/icons/chevron-down";
import CircleAlert from "lucide-react/icons/circle-alert";
import Command from "lucide-react/icons/command";
import Copy from "lucide-react/icons/copy";
import Filter from "lucide-react/icons/filter";
import LogOut from "lucide-react/icons/log-out";
import Pause from "lucide-react/icons/pause";
import Play from "lucide-react/icons/play";
import Plus from "lucide-react/icons/plus";
import Radio from "lucide-react/icons/radio";
import RefreshCw from "lucide-react/icons/refresh-cw";
import Save from "lucide-react/icons/save";
import Search from "lucide-react/icons/search";
import Send from "lucide-react/icons/send";
import Shield from "lucide-react/icons/shield";
import Square from "lucide-react/icons/square";
import X from "lucide-react/icons/x";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type UIEvent } from "react";
import {
  DashboardFrameSchema,
  type AgentEvent,
  type DashboardFrame,
} from "../../shared/src/schemas.js";

type Role = "admin" | "operator" | "viewer";
type AgentState = "offline" | "idle" | "working" | "waiting_approval" | "error";
type ConnectionState = "connecting" | "live" | "reconnecting" | "resyncing";

interface Operator {
  id: string;
  email: string;
  role: Role;
}

interface Agent {
  id: string;
  name: string;
  kind: string;
  lane: "A" | "B" | "C";
  host_label: string;
  state: AgentState;
  last_seen_at: string | null;
  disabled_at: string | null;
  current_task_id: string | null;
  current_task_title: string | null;
  current_task_state: string | null;
  current_task_cost_usd: number | null;
}

interface Credential {
  id: string;
  kind: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

interface Policy {
  id: string | null;
  agent_id: string | null;
  tool_pattern: string;
  decision: "allow" | "ask" | "deny";
  priority: number;
}

interface AuditEntry {
  id: string | number;
  ts: string;
  actor_kind: string;
  actor_id: string | null;
  action: string;
  target: string | null;
  detail: Record<string, unknown>;
}

interface DashboardEvent {
  seq: number;
  event: AgentEvent | {
    schemaVersion: 1;
    eventId: string;
    agentId: string;
    agentSeq: null;
    source: "hub";
    sessionId: string | null;
    taskId: string | null;
    type: "agent.offline";
    ts: string;
    payload: { reason: string };
  };
}

interface Problem {
  title?: string;
  detail?: string;
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(`/v1${path}`, {
    ...init,
    headers,
    credentials: "include",
  });
  const contentType = response.headers.get("content-type") ?? "";
  const body: unknown = contentType.includes("json") ? await response.json() : await response.text();
  if (!response.ok) {
    const problem = body as Problem;
    throw new ApiError(
      response.status,
      [problem.title, problem.detail].filter(Boolean).join(": ") || `Request failed (${response.status})`,
    );
  }
  return body as T;
}

async function fetchAgents(): Promise<Agent[]> {
  const response = await api<{ agents: Agent[] }>("/agents");
  return response.agents;
}

const stateOrder: AgentState[] = ["waiting_approval", "error", "working", "idle", "offline"];
const reconnectDelays = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;

function displayTime(value: string | null): string {
  if (!value) return "Never seen";
  const date = new Date(value);
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(date);
}

function formatCost(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "--";
  return new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" }).format(value);
}

function shortKind(value: string): string {
  return value.replaceAll("_", " ");
}

function App() {
  const [operator, setOperator] = useState<Operator | null>(null);
  const [csrfToken, setCsrfToken] = useState("");
  const [booting, setBooting] = useState(true);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [events, setEvents] = useState<DashboardEvent[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [page, setPage] = useState<"fleet" | "admin">("fleet");
  const [appError, setAppError] = useState("");
  const lastSeq = useRef(0);

  useEffect(() => {
    let active = true;
    void api<{ operator: Operator; csrfToken: string }>("/me")
      .then((result) => {
        if (!active) return;
        setOperator(result.operator);
        setCsrfToken(result.csrfToken);
      })
      .catch(() => {
        if (active) setOperator(null);
      })
      .finally(() => {
        if (active) setBooting(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!operator) {
      setAgents([]);
      setEvents([]);
      setConnection("connecting");
      return;
    }

    let active = true;
    let socket: WebSocket | undefined;
    let reconnectTimer: number | undefined;
    let retry = 0;
    let welcomeHeadSeq = 0;
    let resyncStarted = false;

    const reloadAgents = async (): Promise<void> => {
      const currentAgents = await fetchAgents();
      if (active) setAgents(currentAgents);
    };

    void reloadAgents().catch((error: unknown) => {
      if (active) setAppError(error instanceof Error ? error.message : "Unable to load agents");
    });

    const resync = async (): Promise<void> => {
      if (resyncStarted) return;
      resyncStarted = true;
      setConnection("resyncing");
      try {
        await reloadAgents();
        lastSeq.current = welcomeHeadSeq;
      } catch (error) {
        if (active) setAppError(error instanceof Error ? error.message : "Unable to resync");
      }
      socket?.close(4000, "resync requested");
    };

    const updateAgentFromEvent = (event: DashboardEvent): void => {
      setAgents((current) => current.map((agent) => {
        if (agent.id !== event.event.agentId) return agent;
        const next: Agent = { ...agent };
        if (event.event.type === "agent.online") next.state = "idle";
        else if (event.event.type === "agent.offline") next.state = "offline";
        else if (event.event.type === "task.started") {
          next.state = "working";
          next.current_task_id = event.event.taskId;
          next.current_task_title = typeof event.event.payload.prompt === "string"
            ? event.event.payload.prompt
            : "Current task";
          next.current_task_state = "running";
          next.current_task_cost_usd = null;
        } else if (event.event.type === "task.finished") {
          next.state = "idle";
          next.current_task_id = null;
          next.current_task_title = null;
          next.current_task_state = null;
          next.current_task_cost_usd = typeof event.event.payload.costUsd === "number"
            ? event.event.payload.costUsd
            : next.current_task_cost_usd;
        } else if (event.event.type === "approval.requested") next.state = "waiting_approval";
        else if (event.event.type === "approval.decided") next.state = "working";
        else if (event.event.type === "error" && event.event.payload.retryable === false) next.state = "error";
        else if (event.event.type === "agent.status" && event.event.payload.state === "idle") next.state = "idle";
        next.last_seen_at = event.event.ts;
        return next;
      }));
    };

    const connect = (): void => {
      if (!active) return;
      setConnection(retry === 0 ? "connecting" : "reconnecting");
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(`${protocol}//${window.location.host}/v1/ws`);

      socket.onopen = () => {
        socket?.send(JSON.stringify({ t: "hello", lastSeq: lastSeq.current }));
      };
      socket.onmessage = (message) => {
        let value: unknown;
        try {
          value = JSON.parse(String(message.data));
        } catch {
          return;
        }
        const parsed = DashboardFrameSchema.safeParse(value);
        if (!parsed.success) return;
        const frame: DashboardFrame = parsed.data;
        if (frame.t === "welcome") {
          welcomeHeadSeq = frame.headSeq;
          retry = 0;
          resyncStarted = false;
          setConnection("live");
        } else if (frame.t === "event") {
          if (frame.seq <= lastSeq.current) return;
          lastSeq.current = frame.seq;
          const dashboardEvent: DashboardEvent = { seq: frame.seq, event: frame.event };
          updateAgentFromEvent(dashboardEvent);
          setEvents((current) => [...current, dashboardEvent].slice(-3_000));
        } else if (frame.t === "resync") {
          void resync();
        } else if (frame.t === "ping") {
          socket?.send(JSON.stringify({ t: "pong" }));
        }
      };
      socket.onclose = () => {
        if (!active) return;
        setConnection((current) => current === "resyncing" ? "resyncing" : "reconnecting");
        const baseDelay = reconnectDelays[Math.min(retry, reconnectDelays.length - 1)] ?? 30_000;
        const delay = Math.round(baseDelay * (0.8 + Math.random() * 0.4));
        retry += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      };
      socket.onerror = () => socket?.close();
    };

    connect();
    return () => {
      active = false;
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      socket?.close(1000, "dashboard unmounted");
    };
  }, [operator]);

  const reloadAgents = async (): Promise<void> => {
    try {
      setAgents(await fetchAgents());
      setAppError("");
    } catch (error) {
      setAppError(error instanceof Error ? error.message : "Unable to load agents");
    }
  };

  const signOut = async (): Promise<void> => {
    try {
      await api("/auth/logout", { method: "POST" });
    } finally {
      setOperator(null);
      setCsrfToken("");
      setSelectedAgentId(null);
      setPage("fleet");
      lastSeq.current = 0;
    }
  };

  if (booting) {
    return <main className="grid min-h-screen place-items-center text-sm text-[#52615e]">Connecting to Agent Hub...</main>;
  }
  if (!operator) return <Login onLogin={(user, token) => { setOperator(user); setCsrfToken(token); }} />;

  const selectedAgent = agents.find((agent) => agent.id === selectedAgentId) ?? null;
  const canAdmin = operator.role === "admin";

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-lockup">
          <span className="brand-mark"><Activity size={17} strokeWidth={2.5} /></span>
          <span>Agent Hub</span>
        </div>
        <div className="sidebar-caption">Workspace</div>
        <nav aria-label="Main navigation" className="sidebar-nav">
          <button className={`nav-item ${page === "fleet" ? "nav-active" : ""}`} onClick={() => { setPage("fleet"); setSelectedAgentId(null); }}>
            <Radio size={17} /> Fleet <span className="nav-count">{agents.length}</span>
          </button>
          {canAdmin && (
            <button className={`nav-item ${page === "admin" ? "nav-active" : ""}`} onClick={() => { setPage("admin"); setSelectedAgentId(null); }}>
              <Shield size={17} /> Admin
            </button>
          )}
        </nav>
        <div className="sidebar-footer">
          <div className="operator-avatar">{operator.email.slice(0, 1).toUpperCase()}</div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold">{operator.email}</div>
            <div className="text-xs capitalize text-[#8b9892]">{operator.role}</div>
          </div>
          <button className="icon-button sidebar-signout" onClick={() => void signOut()} title="Sign out" aria-label="Sign out">
            <LogOut size={16} />
          </button>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="mobile-brand"><span className="brand-mark"><Activity size={17} /></span>Agent Hub</div>
          <div className={`connection-state connection-${connection}`} role="status" aria-live="polite">
            <span className="connection-dot" />
            {connection === "live" ? "Live" : connection === "resyncing" ? "Resyncing" : connection === "connecting" ? "Connecting" : "Reconnecting"}
          </div>
          <button className="icon-button topbar-refresh" onClick={() => void reloadAgents()} title="Refresh fleet" aria-label="Refresh fleet">
            <RefreshCw size={16} />
          </button>
        </header>

        {appError && <div className="app-alert" role="alert"><CircleAlert size={16} />{appError}<button onClick={() => setAppError("")} aria-label="Dismiss alert"><X size={15} /></button></div>}

        {page === "admin" && canAdmin ? (
          <AdminPage agents={agents} csrfToken={csrfToken} onChanged={reloadAgents} />
        ) : selectedAgent ? (
          <AgentDetail
            agent={selectedAgent}
            operator={operator}
            csrfToken={csrfToken}
            events={events.filter((item) => item.event.agentId === selectedAgent.id)}
            onBack={() => setSelectedAgentId(null)}
            onChanged={reloadAgents}
          />
        ) : (
          <FleetPage agents={agents} onSelect={setSelectedAgentId} onRefresh={reloadAgents} />
        )}
      </main>
    </div>
  );
}

function Login({ onLogin }: { onLogin: (operator: Operator, csrfToken: string) => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setSubmitting(true);
    setError("");
    try {
      const result = await api<{ operator: Operator; csrfToken: string }>("/auth/login", {
        method: "POST",
        body: JSON.stringify({ email, password, code }),
      });
      onLogin(result.operator, result.csrfToken);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to sign in");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="login-page">
      <section className="login-panel" aria-labelledby="login-title">
        <div className="login-mark"><Activity size={20} /></div>
        <div className="eyebrow">AGENT HUB / OPERATIONS</div>
        <h1 id="login-title">Sign in</h1>
        <p className="login-subtitle">Continue to your agent fleet.</p>
        <form className="login-form" onSubmit={(event) => void submit(event)}>
          <label>Email<input type="email" autoComplete="username" required value={email} onChange={(event) => setEmail(event.target.value)} /></label>
          <label>Password<input type="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} /></label>
          <label>Authenticator code<input type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required value={code} onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))} /></label>
          {error && <div className="form-error" role="alert">{error}</div>}
          <button className="primary-button login-submit" disabled={submitting}>
            {submitting ? "Signing in..." : "Sign in"}<ChevronDown size={16} className="rotate-[-90deg]" />
          </button>
        </form>
        <div className="login-foot"><Shield size={14} /> Secured operator session</div>
      </section>
      <aside className="login-side" aria-hidden="true">
        <div className="signal-rings"><span /><span /><span /><i /></div>
        <div className="login-side-copy"><span className="eyebrow">CONTROL ROOM</span><strong>One view.<br />Every agent.</strong><span>Observe work as it happens.</span></div>
        <div className="login-side-meta"><span>PRIVATE OPERATIONS</span><span>BUILD 01 / CONNECTED SYSTEMS</span></div>
      </aside>
    </main>
  );
}

function FleetPage({ agents, onSelect, onRefresh }: {
  agents: Agent[];
  onSelect: (id: string) => void;
  onRefresh: () => Promise<void>;
}) {
  const [stateFilter, setStateFilter] = useState("all");
  const [laneFilter, setLaneFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const filteredAgents = useMemo(() => agents
    .filter((agent) => stateFilter === "all" || agent.state === stateFilter)
    .filter((agent) => laneFilter === "all" || agent.lane === laneFilter)
    .filter((agent) => `${agent.name} ${agent.kind} ${agent.host_label}`.toLowerCase().includes(query.toLowerCase()))
    .sort((left, right) => stateOrder.indexOf(left.state) - stateOrder.indexOf(right.state) || left.name.localeCompare(right.name)),
  [agents, stateFilter, laneFilter, query]);
  const countOnline = agents.filter((agent) => agent.state !== "offline").length;

  return (
    <section className="page-content">
      <div className="page-heading-row">
        <div>
          <div className="eyebrow">LIVE OPERATIONS</div>
          <h1>Fleet</h1>
          <p className="page-subtitle">{countOnline} online <span className="separator">/</span> {agents.length} registered agents</p>
        </div>
        <button className="secondary-button" onClick={() => void onRefresh()}><RefreshCw size={15} /> Refresh</button>
      </div>

      <div className="fleet-toolbar">
        <label className="search-field"><Search size={16} /><span className="sr-only">Search agents</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search fleet" /></label>
        <label className="filter-control"><Filter size={15} /><span className="sr-only">Filter by state</span><select value={stateFilter} onChange={(event) => setStateFilter(event.target.value)}><option value="all">All states</option>{stateOrder.map((state) => <option key={state} value={state}>{state.replaceAll("_", " ")}</option>)}</select><ChevronDown size={14} /></label>
        <label className="filter-control"><span className="lane-filter-mark">L</span><span className="sr-only">Filter by lane</span><select value={laneFilter} onChange={(event) => setLaneFilter(event.target.value)}><option value="all">All lanes</option><option value="A">Lane A</option><option value="B">Lane B</option><option value="C">Lane C</option></select><ChevronDown size={14} /></label>
        <span className="fleet-sort-note">Priority order <ChevronDown size={13} /></span>
      </div>

      {filteredAgents.length === 0 ? (
        <div className="empty-state">
          <div className="empty-glyph"><Radio size={22} /></div>
          <h2>{agents.length === 0 ? "No agents yet" : "No matching agents"}</h2>
          <p>{agents.length === 0 ? "Connected agents will appear here." : "Try changing the search or filters."}</p>
        </div>
      ) : (
        <div className="fleet-list" aria-label="Agent fleet">
          {filteredAgents.map((agent, index) => (
            <button key={agent.id} className="agent-row" onClick={() => onSelect(agent.id)} style={{ "--row-index": index } as React.CSSProperties}>
              <span className={`agent-glyph state-glyph-${agent.state}`}><Activity size={18} /></span>
              <span className="agent-main">
                <span className="agent-title-line"><strong>{agent.name}</strong><span className="lane-badge">{agent.lane}</span></span>
                <span className="agent-subline">{shortKind(agent.kind)} <span className="separator">/</span> {agent.host_label}</span>
              </span>
              <span className="agent-task">
                <span className="column-caption">CURRENT TASK</span>
                <span className="task-title">{agent.current_task_title || "No active task"}</span>
              </span>
              <span className="agent-cost">
                <span className="column-caption">COST</span>
                <span className="mono-value">{formatCost(agent.current_task_cost_usd)}</span>
              </span>
              <span className="agent-state-block"><StateBadge state={agent.state} /><span className="last-seen">Seen {displayTime(agent.last_seen_at)}</span></span>
              <ArrowDown className="row-chevron" size={16} />
            </button>
          ))}
        </div>
      )}
      <div className="fleet-footnote"><span className="live-dot" /> Updates stream live <span className="footnote-divider" /> Snapshot refreshed {new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(now)}</div>
    </section>
  );
}

function StateBadge({ state }: { state: AgentState }) {
  return <span className={`state-badge state-${state}`}><span className="state-indicator" />{state.replaceAll("_", " ")}</span>;
}

function AgentDetail({ agent, operator, csrfToken, events, onBack, onChanged }: {
  agent: Agent;
  operator: Operator;
  csrfToken: string;
  events: DashboardEvent[];
  onBack: () => void;
  onChanged: () => Promise<void>;
}) {
  const [prompt, setPrompt] = useState("");
  const [message, setMessage] = useState("");
  const [commandError, setCommandError] = useState("");
  const [sending, setSending] = useState(false);
  const [newEvents, setNewEvents] = useState(0);
  const [autoScroll, setAutoScroll] = useState(true);
  const [now, setNow] = useState(Date.now());
  const streamRef = useRef<HTMLDivElement>(null);
  const previousEventSeq = useRef(events.at(-1)?.seq ?? 0);
  const canOperate = operator.role === "admin" || operator.role === "operator";
  const isOffline = agent.state === "offline";
  const isWorking = agent.state === "working" || agent.state === "waiting_approval";

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useLayoutEffect(() => {
    if (!autoScroll) return;
    const container = streamRef.current;
    if (container) container.scrollTop = container.scrollHeight;
  }, [events.length, autoScroll]);

  useEffect(() => {
    const newestSeq = events.at(-1)?.seq ?? 0;
    if (newestSeq > previousEventSeq.current && !autoScroll) {
      const added = events.filter((item) => item.seq > previousEventSeq.current).length;
      setNewEvents((count) => count + Math.max(added, 1));
    }
    previousEventSeq.current = newestSeq;
  }, [events, autoScroll]);

  const onStreamScroll = (event: UIEvent<HTMLDivElement>): void => {
    const element = event.currentTarget;
    const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
    setAutoScroll(atBottom);
    if (atBottom) setNewEvents(0);
  };

  const runCommand = async (path: string, body?: object): Promise<boolean> => {
    setSending(true);
    setCommandError("");
    try {
      await api(path, {
        method: "POST",
        headers: { "X-CSRF-Token": csrfToken },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      await onChanged();
      return true;
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : "Command failed");
      return false;
    } finally {
      setSending(false);
    }
  };

  const startTask = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!prompt.trim()) return;
    if (await runCommand(`/agents/${agent.id}/tasks`, { prompt: prompt.trim() })) setPrompt("");
  };

  const sendMessage = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!message.trim()) return;
    if (await runCommand(`/agents/${agent.id}/messages`, { text: message.trim(), via: "text" })) setMessage("");
  };

  const jumpToLatest = (): void => {
    setAutoScroll(true);
    setNewEvents(0);
    if (streamRef.current) streamRef.current.scrollTop = streamRef.current.scrollHeight;
  };

  const currentTime = now;
  return (
    <section className="detail-page">
      <div className="detail-heading">
        <button className="back-button" onClick={onBack}><ArrowLeft size={17} /> Fleet</button>
        <div className="detail-heading-main">
          <div className="eyebrow">AGENT / {agent.lane}</div>
          <div className="detail-title-row"><h1>{agent.name}</h1><StateBadge state={agent.state} /></div>
          <p className="page-subtitle">{shortKind(agent.kind)} <span className="separator">/</span> {agent.host_label} <span className="separator">/</span> Seen {displayTime(agent.last_seen_at)}</p>
        </div>
        {canOperate && !isOffline && isWorking && (
          <button className="danger-button" disabled={sending} onClick={() => void runCommand(`/agents/${agent.id}/interrupt`)}><Square size={14} fill="currentColor" /> Interrupt</button>
        )}
      </div>

      <div className="detail-grid">
        <section className="stream-panel" aria-label={`Event stream for ${agent.name}`}>
          <div className="stream-header">
            <div><h2>Activity</h2><span className="stream-count">{events.length} events</span></div>
              <button className={`icon-button ${!autoScroll ? "control-active" : ""}`} onClick={() => { if (autoScroll) setAutoScroll(false); else jumpToLatest(); }} title={autoScroll ? "Pause auto-scroll" : "Resume auto-scroll"} aria-label={autoScroll ? "Pause auto-scroll" : "Resume auto-scroll"}>
                {autoScroll ? <Pause size={15} /> : <Play size={15} />}
            </button>
          </div>
          <div className="stream-list" ref={streamRef} onScroll={onStreamScroll}>
            {events.length === 0 ? (
              <div className="stream-empty"><Activity size={20} /><span>No events yet</span></div>
            ) : events.map((item) => <EventRow key={item.seq} item={item} />)}
          </div>
          {!autoScroll && newEvents > 0 && <button className="jump-latest" onClick={jumpToLatest}><ArrowDown size={14} /> {newEvents} new events</button>}
          {!autoScroll && newEvents === 0 && <button className="jump-latest muted-jump" onClick={jumpToLatest}><ArrowDown size={14} /> Jump to latest</button>}
        </section>

        <aside className="detail-rail">
          <section className="rail-section">
            <div className="rail-heading"><h2>Current task</h2><Command size={15} /></div>
            {agent.current_task_title ? (
              <>
                <p className="current-task-title">{agent.current_task_title}</p>
                <div className="task-metadata"><span>{agent.current_task_state || agent.state}</span><strong>{formatCost(agent.current_task_cost_usd)}</strong></div>
              </>
            ) : <p className="rail-empty">No active task</p>}
          </section>
          <section className="rail-section rail-meta">
            <div className="rail-heading"><h2>Agent details</h2></div>
            <dl><div><dt>Lane</dt><dd>{agent.lane}</dd></div><div><dt>Kind</dt><dd>{shortKind(agent.kind)}</dd></div><div><dt>Host</dt><dd>{agent.host_label}</dd></div><div><dt>Last seen</dt><dd>{displayTime(agent.last_seen_at)}</dd></div></dl>
          </section>
          {canOperate ? (
            <section className="composer-section">
              <div className="rail-heading"><h2>{isWorking ? "Send a message" : "Start a task"}</h2><span className="composer-key">{isWorking ? "TEXT" : "PROMPT"}</span></div>
              <form onSubmit={(event) => void (isWorking ? sendMessage(event) : startTask(event))}>
                <label className="sr-only" htmlFor="agent-composer">{isWorking ? "Message" : "Task prompt"}</label>
                <textarea id="agent-composer" value={isWorking ? message : prompt} onChange={(event) => isWorking ? setMessage(event.target.value) : setPrompt(event.target.value)} placeholder={isOffline ? "Agent is offline" : isWorking ? "Write a message..." : "Describe the task..."} disabled={isOffline || sending} rows={4} />
                {isOffline && <p className="disabled-reason">Agent is offline. Commands are unavailable.</p>}
                {agent.state === "waiting_approval" && <p className="disabled-reason">Waiting for an approval decision.</p>}
                <button className="primary-button composer-submit" disabled={isOffline || sending || !(isWorking ? message.trim() : prompt.trim())}>
                  {sending ? "Sending..." : isWorking ? "Send message" : "Start task"}<Send size={15} />
                </button>
              </form>
              {!isOffline && agent.state === "waiting_approval" && <p className="viewer-note">Messages remain available while approval is pending.</p>}
              {commandError && <div className="form-error command-error" role="alert">{commandError}</div>}
            </section>
          ) : (
            <section className="composer-section viewer-composer"><Shield size={17} /><span>Viewer access. Commands are not available.</span></section>
          )}
          <div className="detail-clock">Local time <span>{new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" }).format(currentTime)}</span></div>
        </aside>
      </div>
    </section>
  );
}

function EventRow({ item }: { item: DashboardEvent }) {
  const event = item.event;
  const payload = event.payload as Record<string, unknown>;
  const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" }).format(new Date(event.ts));
  const text = typeof payload.text === "string" ? payload.text : "";
  const label = event.type.replaceAll(".", " ");

  return (
    <article className={`event-row event-${event.type.replaceAll(".", "-")}`}>
      <div className="event-time">{time}</div>
      <div className="event-mark"><span /></div>
      <div className="event-content">
        <div className="event-heading"><strong>{label}</strong>{event.type === "agent.offline" && <span className="event-origin">hub</span>}<span className="event-seq">#{item.seq}</span></div>
        {text && <p className="event-text">{text}</p>}
        {event.type === "task.started" && typeof payload.prompt === "string" && <p className="event-text">{payload.prompt}</p>}
        {event.type === "task.finished" && typeof payload.summary === "string" && <p className="event-text">{payload.summary}</p>}
        {event.type === "error" && <p className="event-error"><strong>{String(payload.code ?? "error")}</strong> {String(payload.message ?? "")}</p>}
        {event.type === "tool.call" && <details className="event-details"><summary>{String(payload.name ?? "Tool")} <ChevronDown size={13} /></summary><pre>{JSON.stringify(payload.input, null, 2)}</pre></details>}
        {event.type === "tool.result" && <details className="event-details"><summary>{payload.ok === true ? "Successful result" : "Failed result"} <ChevronDown size={13} /></summary><pre>{JSON.stringify(payload.outputPreview, null, 2)}</pre></details>}
        {event.type === "agent.offline" && <p className="event-text">{String(payload.reason ?? "Connection lost")}</p>}
      </div>
    </article>
  );
}

function AdminPage({ agents, csrfToken, onChanged }: {
  agents: Agent[];
  csrfToken: string;
  onChanged: () => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState("opencode");
  const [lane, setLane] = useState("A");
  const [host, setHost] = useState("");
  const [notice, setNotice] = useState("");
  const [credentialModal, setCredentialModal] = useState<{ id: string; token: string } | null>(null);
  const [credentials, setCredentials] = useState<Record<string, Credential[]>>({});
  const [activeTab, setActiveTab] = useState<"agents" | "policies" | "audit">("agents");
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditOffset, setAuditOffset] = useState(0);
  const [auditActor, setAuditActor] = useState("all");
  const [auditAction, setAuditAction] = useState("");
  const [auditFrom, setAuditFrom] = useState("");
  const [auditTo, setAuditTo] = useState("");
  const [busy, setBusy] = useState(false);
  const agentIds = agents.map((agent) => agent.id).join(",");

  useEffect(() => {
    let active = true;
    const ids = agentIds ? agentIds.split(",") : [];
    void Promise.all(ids.map(async (agentId) => {
      try {
        const result = await api<{ credentials: Credential[] }>(`/agents/${agentId}/credentials`);
        return [agentId, result.credentials] as const;
      } catch {
        return [agentId, []] as const;
      }
    })).then((entries) => {
      if (active) setCredentials(Object.fromEntries(entries));
    });
    return () => { active = false; };
  }, [agentIds]);

  useEffect(() => {
    if (activeTab !== "policies") return;
    let active = true;
    void api<{ policies: Policy[] }>("/policies")
      .then((result) => { if (active) setPolicies(result.policies); })
      .catch((error: unknown) => { if (active) setNotice(error instanceof Error ? error.message : "Unable to load policies"); });
    return () => { active = false; };
  }, [activeTab]);

  const loadAudit = async (offset = auditOffset): Promise<void> => {
    const params = new URLSearchParams({ limit: "50", offset: String(offset) });
    if (auditActor !== "all") params.set("actor", auditActor);
    if (auditAction.trim()) params.set("action", auditAction.trim());
    if (auditFrom) params.set("from", new Date(auditFrom).toISOString());
    if (auditTo) params.set("to", new Date(auditTo).toISOString());
    const result = await api<{ entries: AuditEntry[]; total: number }>(`/audit?${params}`);
    setAuditEntries(result.entries);
    setAuditTotal(result.total);
    setAuditOffset(offset);
  };

  useEffect(() => {
    if (activeTab !== "audit") return;
    void loadAudit(0).catch((error: unknown) => setNotice(error instanceof Error ? error.message : "Unable to load audit log"));
  }, [activeTab]);

  const createAgent = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setNotice("");
    try {
      await api("/agents", {
        method: "POST",
        headers: { "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ name, kind, lane, host_label: host }),
      });
      setName("");
      setHost("");
      setNotice("Agent created.");
      await onChanged();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to create agent");
    } finally {
      setBusy(false);
    }
  };

  const createCredential = async (agentId: string): Promise<void> => {
    setBusy(true);
    setNotice("");
    try {
      const result = await api<{ id: string; token: string }>(`/agents/${agentId}/credentials`, {
        method: "POST",
        headers: { "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ kind: "connector" }),
      });
      setCredentialModal({ id: result.id, token: result.token });
      const refreshed = await api<{ credentials: Credential[] }>(`/agents/${agentId}/credentials`);
      setCredentials((current) => ({ ...current, [agentId]: refreshed.credentials }));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to create credential");
    } finally {
      setBusy(false);
    }
  };

  const revokeCredential = async (credentialId: string, agentId: string): Promise<void> => {
    setBusy(true);
    try {
      await api(`/credentials/${credentialId}`, {
        method: "DELETE",
        headers: { "X-CSRF-Token": csrfToken },
      });
      const refreshed = await api<{ credentials: Credential[] }>(`/agents/${agentId}/credentials`);
      setCredentials((current) => ({ ...current, [agentId]: refreshed.credentials }));
      setNotice("Credential revoked.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to revoke credential");
    } finally {
      setBusy(false);
    }
  };

  const toggleAgent = async (agent: Agent): Promise<void> => {
    setBusy(true);
    try {
      await api(`/agents/${agent.id}`, {
        method: "PATCH",
        headers: { "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ disabled: !agent.disabled_at }),
      });
      await onChanged();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to update agent");
    } finally {
      setBusy(false);
    }
  };

  const copyToken = async (): Promise<void> => {
    if (!credentialModal) return;
    await navigator.clipboard.writeText(credentialModal.token);
    setNotice("Credential copied.");
  };

  const renameAgent = async (agentId: string): Promise<void> => {
    if (!editingName.trim()) return;
    setBusy(true);
    try {
      await api(`/agents/${agentId}`, {
        method: "PATCH",
        headers: { "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ name: editingName.trim() }),
      });
      setEditingAgentId(null);
      setEditingName("");
      await onChanged();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to rename agent");
    } finally {
      setBusy(false);
    }
  };

  const deleteAgent = async (agent: Agent): Promise<void> => {
    if (!window.confirm(`Delete ${agent.name} and its data?`)) return;
    setBusy(true);
    try {
      await api(`/agents/${agent.id}`, { method: "DELETE", headers: { "X-CSRF-Token": csrfToken } });
      await onChanged();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to delete agent");
    } finally {
      setBusy(false);
    }
  };

  const savePolicies = async (): Promise<void> => {
    setBusy(true);
    try {
      await api("/policies", {
        method: "PUT",
        headers: { "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ policies: policies.map((policy) => ({
          agent_id: policy.agent_id,
          tool_pattern: policy.tool_pattern,
          decision: policy.decision,
          priority: policy.priority,
        })) }),
      });
      setNotice("Policies saved.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to save policies");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="page-content admin-page">
      <div className="page-heading-row"><div><div className="eyebrow">ACCESS / CONFIGURATION</div><h1>Admin</h1><p className="page-subtitle">Manage agents, policies, and audit records.</p></div></div>
      {notice && <div className="admin-notice" role="status">{notice}<button onClick={() => setNotice("")} aria-label="Dismiss"><X size={14} /></button></div>}
      <div className="admin-tabs" role="tablist" aria-label="Admin sections">
        {(["agents", "policies", "audit"] as const).map((tab) => <button key={tab} role="tab" aria-selected={activeTab === tab} className={activeTab === tab ? "admin-tab tab-selected" : "admin-tab"} onClick={() => setActiveTab(tab)}>{tab}</button>)}
      </div>
      {activeTab === "agents" && <div className="admin-grid">
        <section className="admin-section">
          <div className="admin-section-heading"><div><span className="eyebrow">REGISTRY</span><h2>Agents</h2></div><span className="section-count">{agents.length}</span></div>
          <div className="admin-agent-list">
            {agents.map((agent) => <article className="admin-agent" key={agent.id}>
              <div className="admin-agent-main">{editingAgentId === agent.id ? <form className="rename-form" onSubmit={(event) => { event.preventDefault(); void renameAgent(agent.id); }}><input aria-label={`New name for ${agent.name}`} value={editingName} onChange={(event) => setEditingName(event.target.value)} /><button className="icon-button" disabled={busy || !editingName.trim()} title="Save name" aria-label="Save name"><Save size={14} /></button></form> : <><strong>{agent.name}</strong><span>{shortKind(agent.kind)} / Lane {agent.lane} / {agent.host_label}</span></>}</div>
              <StateBadge state={agent.state} />
              <div className="admin-actions">
                <button className="text-button" disabled={busy} onClick={() => { setEditingAgentId(agent.id); setEditingName(agent.name); }}>Rename</button>
                <button className="text-button" disabled={busy} onClick={() => void createCredential(agent.id)}>New token</button>
                <button className="text-button text-danger" disabled={busy} onClick={() => void toggleAgent(agent)}>{agent.disabled_at ? "Enable" : "Disable"}</button>
                <button className="text-button text-danger" disabled={busy} onClick={() => void deleteAgent(agent)}>Delete</button>
              </div>
              {(credentials[agent.id] ?? []).length > 0 && <div className="credential-list">
                {(credentials[agent.id] ?? []).map((credential) => <div className="credential-row" key={credential.id}>
                  <span><strong>{credential.kind}</strong><small>Expires {displayTime(credential.expires_at)}</small></span>
                  <span className={credential.revoked_at ? "credential-revoked" : "credential-active"}>{credential.revoked_at ? "Revoked" : "Active"}</span>
                  {!credential.revoked_at && <button className="text-button text-danger" disabled={busy} onClick={() => void revokeCredential(credential.id, agent.id)}>Revoke</button>}
                </div>)}
              </div>}
            </article>)}
            {agents.length === 0 && <div className="rail-empty">No registered agents</div>}
          </div>
        </section>
        <section className="admin-section create-agent-section">
          <div className="admin-section-heading"><div><span className="eyebrow">NEW RECORD</span><h2>Add agent</h2></div></div>
          <form className="admin-form" onSubmit={(event) => void createAgent(event)}>
            <label>Name<input required value={name} onChange={(event) => setName(event.target.value)} /></label>
            <div className="form-pair"><label>Kind<select value={kind} onChange={(event) => setKind(event.target.value)}><option value="claude_code">Claude Code</option><option value="opencode">OpenCode</option><option value="mcp_generic">MCP generic</option></select></label><label>Lane<select value={lane} onChange={(event) => setLane(event.target.value)}><option>A</option><option>B</option><option>C</option></select></label></div>
            <label>Host label<input required value={host} onChange={(event) => setHost(event.target.value)} /></label>
            <button className="primary-button" disabled={busy || !name.trim() || !host.trim()}>Create agent <Check size={15} /></button>
          </form>
        </section>
      </div>}
      {activeTab === "policies" && <section className="admin-section policy-section">
        <div className="admin-section-heading"><div><span className="eyebrow">TOOL ACCESS</span><h2>Policies</h2></div><button className="primary-button" onClick={() => void savePolicies()} disabled={busy}><Save size={14} /> Save policies</button></div>
        <div className="policy-list">
          <div className="policy-row policy-header"><span>Tool pattern</span><span>Decision</span><span>Scope</span><span>Priority</span><span /></div>
          {policies.map((policy, index) => <div className="policy-row" key={policy.id ?? `new-${index}`}>
            <label className="sr-only" htmlFor={`policy-pattern-${index}`}>Tool pattern</label><input id={`policy-pattern-${index}`} value={policy.tool_pattern} onChange={(event) => setPolicies((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, tool_pattern: event.target.value } : item))} />
            <label className="sr-only" htmlFor={`policy-decision-${index}`}>Decision</label><select id={`policy-decision-${index}`} value={policy.decision} onChange={(event) => setPolicies((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, decision: event.target.value as Policy["decision"] } : item))}><option value="allow">Allow</option><option value="ask">Ask</option><option value="deny">Deny</option></select>
            <label className="sr-only" htmlFor={`policy-scope-${index}`}>Scope</label><select id={`policy-scope-${index}`} value={policy.agent_id ?? "global"} onChange={(event) => setPolicies((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, agent_id: event.target.value === "global" ? null : event.target.value } : item))}><option value="global">Global</option>{agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select>
            <label className="sr-only" htmlFor={`policy-priority-${index}`}>Priority</label><input id={`policy-priority-${index}`} type="number" min="0" max="10000" value={policy.priority} onChange={(event) => setPolicies((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, priority: Number(event.target.value) } : item))} />
            <button className="icon-button text-danger" aria-label={`Remove policy ${policy.tool_pattern}`} title="Remove policy" onClick={() => setPolicies((current) => current.filter((_item, itemIndex) => itemIndex !== index))}><X size={15} /></button>
          </div>)}
          <button className="text-button add-policy" onClick={() => setPolicies((current) => [...current, { id: null, agent_id: null, tool_pattern: "", decision: "ask", priority: 100 }])}><Plus size={14} /> Add policy</button>
        </div>
      </section>}
      {activeTab === "audit" && <section className="admin-section audit-section">
        <div className="admin-section-heading"><div><span className="eyebrow">TRACEABILITY</span><h2>Audit log</h2></div><span className="section-count">{auditTotal}</span></div>
        <form className="audit-filters" onSubmit={(event) => { event.preventDefault(); void loadAudit(0); }}>
          <label>Actor<select value={auditActor} onChange={(event) => setAuditActor(event.target.value)}><option value="all">All actors</option><option value="operator">Operator</option><option value="agent">Agent</option><option value="system">System</option></select></label>
          <label>Action<input value={auditAction} onChange={(event) => setAuditAction(event.target.value)} placeholder="Exact action" /></label>
          <label>From<input type="datetime-local" value={auditFrom} onChange={(event) => setAuditFrom(event.target.value)} /></label>
          <label>To<input type="datetime-local" value={auditTo} onChange={(event) => setAuditTo(event.target.value)} /></label>
          <button className="secondary-button"><Filter size={14} /> Apply</button>
        </form>
        <div className="audit-table-wrap"><table className="audit-table"><thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Target</th><th>Details</th></tr></thead><tbody>
          {auditEntries.map((entry) => <tr key={entry.id}><td>{new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" }).format(new Date(entry.ts))}</td><td>{entry.actor_kind}</td><td>{entry.action}</td><td>{entry.target ?? "--"}</td><td><details><summary>View</summary><pre>{JSON.stringify(entry.detail, null, 2)}</pre></details></td></tr>)}
          {auditEntries.length === 0 && <tr><td colSpan={5} className="audit-empty">No audit records match these filters.</td></tr>}
        </tbody></table></div>
        <div className="audit-pagination"><span>{auditOffset + (auditEntries.length ? 1 : 0)}-{auditOffset + auditEntries.length} of {auditTotal}</span><button className="secondary-button" disabled={auditOffset === 0} onClick={() => void loadAudit(Math.max(0, auditOffset - 50))}>Previous</button><button className="secondary-button" disabled={auditOffset + 50 >= auditTotal} onClick={() => void loadAudit(auditOffset + 50)}>Next</button></div>
      </section>}
      {credentialModal && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setCredentialModal(null); }}>
        <section className="token-modal" role="dialog" aria-modal="true" aria-labelledby="token-title">
          <button className="icon-button modal-close" onClick={() => setCredentialModal(null)} aria-label="Close"><X size={17} /></button>
          <div className="token-icon"><Shield size={19} /></div>
          <div className="eyebrow">ONE-TIME DISPLAY</div>
          <h2 id="token-title">Connector credential</h2>
          <p>Copy and store this token now. It will not be shown again.</p>
          <code className="token-value">{credentialModal.token}</code>
          <button className="primary-button" onClick={() => void copyToken()}><Copy size={15} /> Copy token</button>
        </section>
      </div>}
    </section>
  );
}

export default App;
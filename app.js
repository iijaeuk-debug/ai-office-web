(function () {
  const SESSION_KEY = "ai_office_session";
  const MODE_KEY = "ai_office_room_mode";
  const TURNS_KEY = "ai_office_meeting_turns_v2";
  const GEMINI_KEY = "ai_office_include_gemini";
  const CLAUDE_KEY = "ai_office_include_claude";
  const OPENAI_KEY = "ai_office_include_openai_v2";
  const HIDDEN_IDS_KEY = "ai_office_hidden_ids";

  const cfg = window.AI_OFFICE_CONFIG || {};
  const BASE_URL = (cfg.RELAY_BASE_URL || "").replace(/\/+$/, "");
  const CLIENT_ID = cfg.GOOGLE_CLIENT_ID || "";

  let directiveTarget = "agent-room";
  let roomMode = sessionStorage.getItem(MODE_KEY) === "meeting" ? "meeting" : "single";
  const savedGemini = sessionStorage.getItem(GEMINI_KEY);
  let includeGemini = savedGemini === null ? true : savedGemini === "true";
  const savedClaude = sessionStorage.getItem(CLAUDE_KEY);
  let includeClaude = savedClaude === null ? true : savedClaude === "true";
  const savedOpenai = sessionStorage.getItem(OPENAI_KEY);
  let includeOpenai = savedOpenai === null ? true : savedOpenai === "true";
  let meetingTurns = Number(sessionStorage.getItem(TURNS_KEY) || "10");
  if (![5, 10, 15].includes(meetingTurns)) meetingTurns = 10;

  let hiddenIds = new Set(JSON.parse(sessionStorage.getItem(HIDDEN_IDS_KEY) || "[]"));
  let latestFeedItems = [];
  let directiveItems = [];
  let directiveTimer = null;
  let feedTimer = null;

  const $ = (id) => document.getElementById(id);

  function getSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function setSession(data) {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(data));
  }

  function clearSession() {
    sessionStorage.removeItem(SESSION_KEY);
  }

  function stopPolling() {
    if (directiveTimer) clearInterval(directiveTimer);
    if (feedTimer) clearInterval(feedTimer);
    directiveTimer = null;
    feedTimer = null;
  }

  function showLogin(errMsg) {
    stopPolling();
    clearSession();
    $("dashboard").classList.add("hidden");
    $("login-gate").classList.remove("hidden");
    const errEl = $("login-error");
    if (errMsg) {
      errEl.textContent = errMsg;
      errEl.classList.remove("hidden");
    } else {
      errEl.classList.add("hidden");
    }
  }

  function showDashboard(session) {
    $("login-gate").classList.add("hidden");
    $("dashboard").classList.remove("hidden");
    $("user-email").textContent = session.email || "";
    syncComposerUI();
    startPolling();
  }

  async function apiFetch(path, options) {
    const session = getSession();
    if (!session || !session.token) {
      showLogin();
      throw new Error("No session");
    }
    const headers = Object.assign(
      { "Content-Type": "application/json", Authorization: `Bearer ${session.token}` },
      (options && options.headers) || {}
    );
    const resp = await fetch(`${BASE_URL}${path}`, Object.assign({}, options, { headers }));
    if (resp.status === 401) {
      showLogin("세션이 만료되었습니다. 다시 로그인해 주세요.");
      throw new Error("Unauthorized");
    }
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`HTTP ${resp.status}: ${text}`);
    }
    return resp.json();
  }

  async function handleGoogleCredential(response) {
    try {
      const resp = await fetch(`${BASE_URL}/api/auth/google`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id_token: response.credential }),
      });
      if (!resp.ok) {
        const text = await resp.text();
        showLogin(`로그인 실패 (${resp.status}): ${text}`);
        return;
      }
      const data = await resp.json();
      setSession({ token: data.token, email: data.email, expires_at: data.expires_at });
      showDashboard(data);
    } catch (err) {
      showLogin(`서버 연결 실패: ${err.message}`);
    }
  }

  function initGoogleSignIn() {
    if (!window.google || !window.google.accounts || !CLIENT_ID) return;
    window.google.accounts.id.initialize({
      client_id: CLIENT_ID,
      callback: handleGoogleCredential,
    });
    const el = $("g_id_signin");
    el.innerHTML = "";
    window.google.accounts.id.renderButton(el, {
      theme: "outline",
      size: "large",
      width: 280,
    });
  }

  // Tabs
  function switchTab(tab) {
    const isDir = tab === "directive";
    $("tab-directive").classList.toggle("active", isDir);
    $("tab-room").classList.toggle("active", !isDir);
    $("panel-directive").classList.toggle("hidden", !isDir);
    $("panel-room").classList.toggle("hidden", isDir);
  }

  // Directive Tab (25s polling + immediate ack)
  async function pollDirectiveReplies() {
    try {
      const data = await apiFetch("/api/muse-chat/replies?unacked_only=true");
      const newItems = (data.items || []).filter((it) => !it.meeting_id);
      if (newItems.length > 0) {
        const existingIds = new Set(directiveItems.map((x) => x.id));
        const added = [];
        for (const it of newItems) {
          if (!existingIds.has(it.id)) {
            directiveItems.unshift(it);
            added.push(it.id);
          }
        }
        renderDirectiveList();
        if (added.length > 0) {
          await apiFetch("/api/muse-chat/ack", {
            method: "POST",
            body: JSON.stringify({ ids: added }),
          });
        }
      }
    } catch {
      // handled in apiFetch
    }
  }

  function renderDirectiveList() {
    const list = $("directive-list");
    if (directiveItems.length === 0) {
      list.innerHTML = '<div class="empty-state">아직 수신된 1회 지시 답변이 없습니다.</div>';
      return;
    }
    list.innerHTML = "";
    for (const it of directiveItems) {
      const card = document.createElement("div");
      card.className = "directive-card";
      const who =
        it.source === "pickle"
          ? "피클 AI"
          : it.source === "gemini"
            ? "제미나이"
            : it.source === "claude"
              ? "클로드"
              : it.source === "openai"
                ? "아스트라"
                : "메타 뮤즈";
      card.innerHTML = `
        <div class="directive-card-head">
          <span>${who}</span>
          <span>${formatTime(it.replied_at || it.created_at)}</span>
        </div>
        <div class="directive-q"></div>
        <div class="directive-a"></div>
      `;
      card.querySelector(".directive-q").textContent = it.message;
      card.querySelector(".directive-a").textContent = it.reply || "";
      list.appendChild(card);
    }
  }

  // Agent Room Tab (28s polling)
  function stripMeetingPrefix(text) {
    return String(text || "").replace(/^\[자동 회의 \d+\/\d+\]\s*주제:\s*/u, "");
  }

  function formatTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
  }

  function createBubbleRow({ role, name, avatar, text, badge, time, isUser }) {
    const row = document.createElement("div");
    row.className = `msg-row ${isUser ? "is-user" : ""}`;

    const av = document.createElement("div");
    av.className = `avatar avatar-${role}`;
    av.textContent = avatar;

    const col = document.createElement("div");
    col.className = "msg-col";

    const head = document.createElement("div");
    head.className = "sender-row";
    const nameEl = document.createElement("span");
    nameEl.className = "sender-name";
    nameEl.textContent = name;
    head.appendChild(nameEl);

    if (badge) {
      const badgeEl = document.createElement("span");
      badgeEl.className = "turn-badge";
      badgeEl.textContent = badge;
      head.appendChild(badgeEl);
    }

    const bubble = document.createElement("div");
    bubble.className = `bubble bubble-${role}`;
    bubble.textContent = text;

    const timeEl = document.createElement("div");
    timeEl.className = "msg-time";
    timeEl.textContent = time || "";

    col.appendChild(head);
    col.appendChild(bubble);
    col.appendChild(timeEl);

    row.appendChild(av);
    row.appendChild(col);
    return row;
  }

  function renderChatFeed() {
    const feedEl = $("chat-feed");
    const visible = latestFeedItems.filter((it) => !hiddenIds.has(it.id));
    $("restore-view-btn").classList.toggle("hidden", hiddenIds.size === 0);

    const hasPending = latestFeedItems.some((it) => it.status === "pending");
    $("room-status").textContent = hasPending
      ? "다음 답변을 기다려요"
      : `총 ${visible.length}건 · 28초마다 동기화`;

    if (visible.length === 0) {
      feedEl.innerHTML = '<div class="empty-state">표시할 대화가 없습니다.</div>';
      return;
    }

    feedEl.innerHTML = "";
    for (const it of visible) {
      const isMeeting = Boolean(it.meeting_id) || Number(it.max_turns) > 1;
      const turnBadge = isMeeting ? `회의 ${it.turn_index}/${it.max_turns}` : "";

      if (isMeeting && Number(it.turn_index) >= 2) {
        const targetLabel =
          it.source === "pickle"
            ? "피클 AI에게 전달 중"
            : it.source === "gemini"
              ? "제미나이에게 전달 중"
              : it.source === "claude"
                ? "클로드에게 전달 중"
                : it.source === "openai"
                  ? "아스트라에게 전달 중"
                  : "메타 뮤즈에게 전달 중";
        const badgeRow = document.createElement("div");
        badgeRow.className = "relay-badge-row";
        const badge = document.createElement("span");
        badge.className = "relay-badge";
        badge.textContent = `🤝 회의 ${it.turn_index}/${it.max_turns} · ${targetLabel}`;
        badgeRow.appendChild(badge);
        feedEl.appendChild(badgeRow);
      } else {
        const cleanText = Number(it.turn_index) === 1 && isMeeting
          ? stripMeetingPrefix(it.message)
          : it.message;
        feedEl.appendChild(
          createBubbleRow({
            role: "user",
            name: "나",
            avatar: "나",
            text: cleanText,
            badge: turnBadge,
            time: formatTime(it.created_at),
            isUser: true,
          })
        );
      }

      if (it.status === "done" && it.reply) {
        const role =
          it.source === "pickle"
            ? "pickle"
            : it.source === "gemini"
              ? "gemini"
              : it.source === "claude"
                ? "claude"
                : it.source === "openai"
                  ? "openai"
                  : "muse";
        const name =
          role === "pickle"
            ? "피클 AI"
            : role === "gemini"
              ? "제미나이"
              : role === "claude"
                ? "클로드"
                : role === "openai"
                  ? "아스트라"
                  : "메타 뮤즈";
        const avatar =
          role === "pickle"
            ? "피"
            : role === "gemini"
              ? "제"
              : role === "claude"
                ? "클"
                : role === "openai"
                  ? "아"
                  : "뮤";
        feedEl.appendChild(
          createBubbleRow({
            role,
            name,
            avatar,
            text: it.reply,
            badge: turnBadge,
            time: formatTime(it.replied_at),
            isUser: false,
          })
        );
      }
    }
    feedEl.scrollTop = feedEl.scrollHeight;
  }

  async function pollFeed() {
    try {
      const data = await apiFetch("/api/agent-chat/feed");
      latestFeedItems = data.items || [];
      renderChatFeed();
    } catch {
      // handled in apiFetch
    }
  }

  function syncComposerUI() {
    const isMeeting = roomMode === "meeting";
    $("mode-single").classList.toggle("active", !isMeeting);
    $("mode-meeting").classList.toggle("active", isMeeting);
    $("gemini-toggle").classList.toggle("hidden", !isMeeting);
    $("gemini-toggle").classList.toggle("active", includeGemini);
    $("gemini-toggle").setAttribute("aria-pressed", String(includeGemini));
    $("claude-toggle").classList.toggle("hidden", !isMeeting);
    $("claude-toggle").classList.toggle("active", includeClaude);
    $("claude-toggle").setAttribute("aria-pressed", String(includeClaude));
    $("openai-toggle").classList.toggle("hidden", !isMeeting);
    $("openai-toggle").classList.toggle("active", includeOpenai);
    $("openai-toggle").setAttribute("aria-pressed", String(includeOpenai));
    $("turn-pills").classList.toggle("hidden", !isMeeting);

    document.querySelectorAll("#turn-pills .pill").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.turns) === meetingTurns);
    });

    if (isMeeting) {
      const names = ["뮤즈"];
      if (includeGemini) names.push("제미나이");
      if (includeClaude) names.push("클로드");
      if (includeOpenai) names.push("아스트라");
      names.push("피클");
      $("composer-guide").textContent = `자동 회의 ${meetingTurns}턴 · ${names.join("→")} 순서로 ${meetingTurns}턴 논의합니다.`;
      $("room-input").placeholder = `자동 회의(${meetingTurns}턴) 주제를 입력하세요...`;
    } else {
      $("composer-guide").textContent = "1회 질문 모드 · 에이전트 채팅방에 한 번 물어봅니다.";
      $("room-input").placeholder = "에이전트에게 보낼 메시지를 입력하세요...";
    }
  }

  function startPolling() {
    stopPolling();
    pollDirectiveReplies();
    pollFeed();
    directiveTimer = setInterval(pollDirectiveReplies, 25000);
    feedTimer = setInterval(pollFeed, 28000);
  }

  // Event bindings
  $("tab-directive").addEventListener("click", () => switchTab("directive"));
  $("tab-room").addEventListener("click", () => switchTab("room"));
  $("logout-btn").addEventListener("click", () => showLogin());
  $("refresh-replies-btn").addEventListener("click", () => pollDirectiveReplies());

  document.querySelectorAll("#directive-target-group .pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      directiveTarget = btn.dataset.target;
      document.querySelectorAll("#directive-target-group .pill").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
    });
  });

  $("directive-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("directive-input");
    const msg = input.value.trim();
    if (!msg) return;
    await apiFetch("/api/muse-chat/send", {
      method: "POST",
      body: JSON.stringify({ message: msg, source: directiveTarget, meeting_turns: 1 }),
    });
    input.value = "";
    pollDirectiveReplies();
    pollFeed();
  });

  $("mode-single").addEventListener("click", () => {
    roomMode = "single";
    sessionStorage.setItem(MODE_KEY, roomMode);
    syncComposerUI();
  });

  $("mode-meeting").addEventListener("click", () => {
    roomMode = "meeting";
    sessionStorage.setItem(MODE_KEY, roomMode);
    syncComposerUI();
  });

  $("gemini-toggle").addEventListener("click", () => {
    includeGemini = !includeGemini;
    sessionStorage.setItem(GEMINI_KEY, String(includeGemini));
    syncComposerUI();
  });

  $("claude-toggle").addEventListener("click", () => {
    includeClaude = !includeClaude;
    sessionStorage.setItem(CLAUDE_KEY, String(includeClaude));
    syncComposerUI();
  });

  $("openai-toggle").addEventListener("click", () => {
    includeOpenai = !includeOpenai;
    if (includeOpenai && ![5, 10, 15].includes(meetingTurns)) {
      meetingTurns = 10;
      sessionStorage.setItem(TURNS_KEY, String(meetingTurns));
    }
    sessionStorage.setItem(OPENAI_KEY, String(includeOpenai));
    syncComposerUI();
  });

  document.querySelectorAll("#turn-pills .pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      meetingTurns = Number(btn.dataset.turns);
      sessionStorage.setItem(TURNS_KEY, String(meetingTurns));
      syncComposerUI();
    });
  });

  $("room-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("room-input");
    const msg = input.value.trim();
    if (!msg) return;
    const turns = roomMode === "meeting" ? meetingTurns : 1;
    await apiFetch("/api/muse-chat/send", {
      method: "POST",
      body: JSON.stringify({
        message: msg,
        source: "agent-room",
        meeting_turns: turns,
        include_gemini: roomMode === "meeting" ? includeGemini : false,
        include_claude: roomMode === "meeting" ? includeClaude : false,
        include_openai: roomMode === "meeting" ? includeOpenai : false,
      }),
    });
    input.value = "";
    await pollFeed();
  });

  $("clear-view-btn").addEventListener("click", () => {
    for (const it of latestFeedItems) hiddenIds.add(it.id);
    sessionStorage.setItem(HIDDEN_IDS_KEY, JSON.stringify(Array.from(hiddenIds)));
    renderChatFeed();
  });

  $("restore-view-btn").addEventListener("click", () => {
    hiddenIds.clear();
    sessionStorage.removeItem(HIDDEN_IDS_KEY);
    renderChatFeed();
  });

  // Boot
  window.addEventListener("load", () => {
    initGoogleSignIn();
    const session = getSession();
    if (session && session.token) {
      showDashboard(session);
    } else {
      showLogin();
    }
  });
})();

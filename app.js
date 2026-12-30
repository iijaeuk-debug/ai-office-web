(function () {
  const SESSION_KEY = "ai_office_session";
  const MODE_KEY = "ai_office_room_mode";
  const TURNS_KEY = "ai_office_meeting_turns_v3";
  const GEMINI_KEY = "ai_office_include_gemini";
  const CLAUDE_KEY = "ai_office_include_claude";
  const OPENAI_KEY = "ai_office_include_openai_v2";
  const PRE_SEARCH_KEY = "ai_office_pre_search";
  const HIDDEN_IDS_KEY = "ai_office_hidden_ids";

  const MAX_IMAGES = 4;
  const MAX_IMAGE_SIDE = 1600;
  const IMAGE_JPEG_QUALITY = 0.85;

  const cfg = window.AI_OFFICE_CONFIG || {};
  const BASE_URL = (cfg.RELAY_BASE_URL || "").replace(/\/+$/, "");
  const CLIENT_ID = cfg.GOOGLE_CLIENT_ID || "";

  let directiveTarget = "kimi";
  let roomMode = sessionStorage.getItem(MODE_KEY) === "meeting" ? "meeting" : "single";
  const savedGemini = sessionStorage.getItem(GEMINI_KEY);
  let includeGemini = savedGemini === null ? true : savedGemini === "true";
  const savedClaude = sessionStorage.getItem(CLAUDE_KEY);
  let includeClaude = savedClaude === null ? true : savedClaude === "true";
  const savedOpenai = sessionStorage.getItem(OPENAI_KEY);
  let includeOpenai = savedOpenai === null ? true : savedOpenai === "true";
  // 회의 전 웹 사전조사(Perplexity Sonar)는 기본 ON, 체크박스로 OFF 가능
  const savedPreSearch = sessionStorage.getItem(PRE_SEARCH_KEY);
  let preSearch = savedPreSearch === null ? true : savedPreSearch === "true";
  let meetingTurns = Number(sessionStorage.getItem(TURNS_KEY) || "5");
  if (![5, 10, 15].includes(meetingTurns)) meetingTurns = 5;

  let hiddenIds = new Set(JSON.parse(sessionStorage.getItem(HIDDEN_IDS_KEY) || "[]"));
  let latestFeedItems = [];
  let directiveItems = [];
  let directiveTimer = null;
  let feedTimer = null;
  let pendingImages = [];
  let isSendingRoom = false;
  // item id -> array of {mime_type, data} (fetched once per item; polling doesn't re-download photos)
  const imageCache = new Map();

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

  // 옛 회의록(2026-12-30 이전)에 남아 있는 뮤즈 턴 표시 호환. 활성 멤버·선택지에서는 빠졌다.
  function isLegacyMuseSource(source) {
    return source === "muse" || source === "agent-room" || source === "web";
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
    imageCache.clear();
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
                : it.source === "kimi"
                  ? "키미"
                  : isLegacyMuseSource(it.source)
                    ? "뮤즈 (인수인계)"
                    : "비서";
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

  function createBubbleRow({ role, name, avatar, text, badge, time, isUser, images, imageCount }) {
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

    const imageList = Array.isArray(images) ? images : [];
    if (imageList.length > 0) {
      const grid = document.createElement("div");
      grid.className = `bubble-images${imageList.length === 1 ? " single" : ""}`;
      for (const img of imageList) {
        if (!img || !img.mime_type || !img.data) continue;
        const src = `data:${img.mime_type};base64,${img.data}`;
        const imgEl = document.createElement("img");
        imgEl.className = "bubble-image";
        imgEl.src = src;
        imgEl.alt = "첨부 사진";
        imgEl.loading = "lazy";
        imgEl.addEventListener("click", () => openImageModal(src));
        grid.appendChild(imgEl);
      }
      if (grid.childNodes.length > 0) bubble.appendChild(grid);
    } else if (Number(imageCount) > 0) {
      const note = document.createElement("div");
      note.className = "bubble-attach-note";
      note.textContent = `🖼️ 사진 ${imageCount}장 (미리보기 보관 만료)`;
      bubble.appendChild(note);
    }

    const textEl = document.createElement("div");
    textEl.className = "bubble-text";
    textEl.textContent = text;
    bubble.appendChild(textEl);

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

  function appendLinkifiedText(parent, text) {
    const src = String(text || "");
    const re = /https?:\/\/[^\s<>"'()\[\]{}]+/g;
    let last = 0;
    let match;
    while ((match = re.exec(src)) !== null) {
      const raw = match[0];
      const url = raw.replace(/[.,;:!?。、]+$/u, "");
      if (!url) continue;
      if (match.index > last) {
        parent.appendChild(document.createTextNode(src.slice(last, match.index)));
      }
      const link = document.createElement("a");
      link.href = url;
      link.textContent = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.className = "bubble-link";
      parent.appendChild(link);
      const trailing = raw.slice(url.length);
      if (trailing) parent.appendChild(document.createTextNode(trailing));
      last = match.index + raw.length;
    }
    if (last < src.length) parent.appendChild(document.createTextNode(src.slice(last)));
  }

  // 사전조사 말풍선 본문 렌더링: 텍스트는 DOM 텍스트 노드로만 넣어 XSS를 막고,
  // `**강조**`는 <strong>으로, URL은 링크로 바꾼다.
  function renderPreflightText(el, text) {
    const src = String(text || "");
    el.textContent = "";
    const boldRe = /\*\*([^\n]+?)\*\*/g;
    let last = 0;
    let match;
    while ((match = boldRe.exec(src)) !== null) {
      if (match.index > last) appendLinkifiedText(el, src.slice(last, match.index));
      const strong = document.createElement("strong");
      appendLinkifiedText(strong, match[1]);
      el.appendChild(strong);
      last = match.index + match[0].length;
    }
    if (last < src.length) appendLinkifiedText(el, src.slice(last));
  }

  // 본문에 중복으로 섞인 `출처:` 줄·모델 자체 출처 헤더는 하단 [출처] 목록과 겹치므로 정리한다.
  function cleanPreflightBody(lines) {
    const inlineSourceRe = /^\s*(?:[-•*·]\s*)?(?:\*\*)?\s*\[?\s*출처\s*\]?\s*(?:\*\*)?\s*[:：]/;
    const bareSourceHeaderRe = /^\s*(?:#{1,6}\s*)?(?:\*\*)?\s*출처\s*(?:\*\*)?\s*$/;
    const out = [];
    for (const raw of lines) {
      const line = String(raw || "");
      const trimmed = line.trim();
      if (inlineSourceRe.test(trimmed) || bareSourceHeaderRe.test(trimmed)) continue;
      if (trimmed === "" && out.length > 0 && out[out.length - 1].trim() === "") continue;
      out.push(line);
    }
    while (out.length > 0 && out[out.length - 1].trim() === "") out.pop();
    return out.join("\n").trim();
  }

  // 이전 배포 때 시작 메시지 안에 붙어 저장된 사전조사 블록은 빼고 안건만 보여준다.
  function stripInlinePreflight(text, block) {
    const s = String(text || "");
    if (!block) return s;
    const idx = s.indexOf(String(block));
    if (idx === -1) return s;
    return (s.slice(0, idx) + s.slice(idx + String(block).length)).trim();
  }

  // 0번 사전조사(Perplexity Sonar) 전용 말풍선: 시작 말풍선 옆의 별도 카드로 그린다.
  function createPerplexityPreflightRow(block, time) {
    const lines = String(block || "").split("\n");
    let badge = "0번 사전조사";
    if (lines.length > 0 && /^\[0번 사전조사/.test(lines[0])) {
      const dateMatch = lines[0].match(/(\d{4}-\d{2}-\d{2})/);
      if (dateMatch) badge = `0번 사전조사 · ${dateMatch[1]}`;
      lines.shift();
    }
    const bodyText = cleanPreflightBody(lines) || String(block || "").trim();
    const row = createBubbleRow({
      role: "perplexity",
      name: "Perplexity Sonar",
      avatar: "🔍",
      text: bodyText,
      badge,
      time: time || "",
      isUser: false,
    });
    const textEl = row.querySelector(".bubble-text");
    if (textEl) renderPreflightText(textEl, bodyText);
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
                  : it.source === "kimi"
                    ? "키미에게 전달 중"
                    : isLegacyMuseSource(it.source)
                      ? "뮤즈 (인수인계)에게 전달 중"
                      : "참여자에게 전달 중";
        const badgeRow = document.createElement("div");
        badgeRow.className = "relay-badge-row";
        const badge = document.createElement("span");
        badge.className = "relay-badge";
        badge.textContent = `🤝 회의 ${it.turn_index}/${it.max_turns} · ${targetLabel}`;
        badgeRow.appendChild(badge);
        feedEl.appendChild(badgeRow);
      } else {
        const rawCleanText = it.user_message ||
          (Number(it.turn_index) === 1 && isMeeting
            ? stripMeetingPrefix(it.message)
            : it.message);
        const cleanText = isMeeting
          ? stripInlinePreflight(rawCleanText, it.preflight_block)
          : rawCleanText;
        feedEl.appendChild(
          createBubbleRow({
            role: "user",
            name: "나",
            avatar: "나",
            text: cleanText,
            badge: turnBadge,
            time: formatTime(it.created_at),
            isUser: true,
            images: it.has_images ? imageCache.get(it.id) || [] : it.images,
            imageCount: it.has_images ? 0 : it.image_count,
          })
        );
      }

      // 회의 1턴 시작 말풍선 바로 아래(1번 참여자 답변 앞)에 0번 사전조사 전용 말풍선을 하나만 띄운다.
      // (2턴 이후 항목에도 컨텍스트용 preflight_block이 복사되므로 1턴에서만 렌더링)
      if (isMeeting && Number(it.turn_index) === 1 && it.preflight_block) {
        feedEl.appendChild(
          createPerplexityPreflightRow(it.preflight_block, formatTime(it.created_at))
        );
      }

      if (it.status === "done" && it.reply) {
        const legacyMuse = isLegacyMuseSource(it.source);
        const role =
          it.source === "pickle"
            ? "pickle"
            : it.source === "gemini"
              ? "gemini"
              : it.source === "claude"
                ? "claude"
                : it.source === "openai"
                  ? "openai"
                  : it.source === "kimi"
                    ? "kimi"
                    : legacyMuse
                      ? "muse"
                      : "other";
        const name =
          role === "pickle"
            ? "피클 AI"
            : role === "gemini"
              ? "제미나이"
              : role === "claude"
                ? "클로드"
                : role === "openai"
                  ? "아스트라"
                  : role === "kimi"
                    ? "키미"
                    : role === "muse"
                      ? "뮤즈 (인수인계)"
                      : "비서";
        const avatar =
          role === "pickle"
            ? "피"
            : role === "gemini"
              ? "제"
              : role === "claude"
                ? "클"
                : role === "openai"
                  ? "아"
                  : role === "kimi"
                    ? "키"
                    : role === "muse"
                      ? "뮤"
                      : "비";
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
      const data = await apiFetch("/api/agent-chat/feed?include_images=false");
      latestFeedItems = data.items || [];
      const liveIds = new Set(latestFeedItems.map((it) => it.id));
      for (const id of Array.from(imageCache.keys())) {
        if (!liveIds.has(id)) imageCache.delete(id);
      }
      for (const it of latestFeedItems) {
        if (!it.has_images || imageCache.has(it.id)) continue;
        try {
          const res = await apiFetch(`/api/agent-chat/items/${encodeURIComponent(it.id)}/images`);
          imageCache.set(it.id, res.images || []);
        } catch {
          imageCache.set(it.id, []);
        }
      }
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
    $("presearch-row").classList.toggle("hidden", !isMeeting);
    $("kimi-note").classList.toggle("hidden", !isMeeting);
    $("presearch-row").classList.toggle("off", !preSearch);
    $("presearch-checkbox").checked = preSearch;

    document.querySelectorAll("#turn-pills .pill").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.turns) === meetingTurns);
    });

    if (isMeeting) {
      // 고정 발언 순서(2026-12-30 개편): 키미 → 네온 → 아스트라 레드팀 → 오푸스 최종안 → 피클
      const names = ["키미"];
      if (includeGemini) names.push("네온");
      if (includeOpenai) names.push("아스트라");
      if (includeClaude) names.push("오푸스");
      names.push("피클");
      const rounds = meetingTurns >= 15 ? 3 : meetingTurns >= 6 ? 2 : 1;
      const plan5way = { 1: "5턴", 2: "10턴", 3: "15턴" }[rounds];
      const preSearchLabel = preSearch ? "사전조사 ON (Perplexity Sonar)" : "사전조사 OFF";
      $("composer-guide").textContent = `자동 회의 ${meetingTurns}턴 프리셋 · ${rounds}라운드(5자 기준 실제 ${plan5way} · 키미 전 라운드 참여) · ${names.join("→")} 순서 · 매 라운드 오푸스 최종안→피클 마감 · ${preSearchLabel}`;
      $("room-input").placeholder = `자동 회의(${meetingTurns}턴 프리셋) 주제를 입력하세요...`;
    } else {
      $("composer-guide").textContent = "1회 질문 모드 · 키미에게 한 번 물어봅니다.";
      $("room-input").placeholder = "에이전트에게 보낼 메시지를 입력하세요...";
    }
  }

  // --- Photo attachments (picker, paste, preview, resize) ---
  function showComposerMessage(text) {
    const el = $("composer-message");
    if (!text) {
      el.textContent = "";
      el.classList.add("hidden");
      return;
    }
    el.textContent = text;
    el.classList.remove("hidden");
  }

  function loadImageFromFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("이미지를 불러오지 못했습니다."));
      };
      img.src = url;
    });
  }

  async function fileToResizedDataUrl(file) {
    const img = await loadImageFromFile(file);
    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) throw new Error("이미지 크기를 읽지 못했습니다.");
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(srcW, srcH));
    const outW = Math.max(1, Math.round(srcW * scale));
    const outH = Math.max(1, Math.round(srcH * scale));
    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    // JPEG has no alpha channel: fill white so transparent PNGs don't turn black.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(img, 0, 0, outW, outH);
    return canvas.toDataURL("image/jpeg", IMAGE_JPEG_QUALITY);
  }

  async function addImageFiles(fileList) {
    const files = Array.from(fileList || []).filter(
      (f) => f && f.type && f.type.startsWith("image/")
    );
    if (files.length === 0) return;
    showComposerMessage("");
    let skipped = 0;
    for (const file of files) {
      if (pendingImages.length >= MAX_IMAGES) {
        skipped += 1;
        continue;
      }
      try {
        const dataUrl = await fileToResizedDataUrl(file);
        if (pendingImages.length >= MAX_IMAGES) {
          skipped += 1;
          continue;
        }
        pendingImages.push({ dataUrl });
      } catch (err) {
        showComposerMessage(`사진을 첨부하지 못했어요: ${file.name || "이미지"}`);
      }
    }
    if (skipped > 0) {
      showComposerMessage(`사진은 최대 ${MAX_IMAGES}장까지 첨부할 수 있어요.`);
    }
    renderAttachPreview();
  }

  function renderAttachPreview() {
    const wrap = $("attach-preview");
    wrap.innerHTML = "";
    if (pendingImages.length === 0) {
      wrap.classList.add("hidden");
      return;
    }
    wrap.classList.remove("hidden");
    pendingImages.forEach((img, idx) => {
      const item = document.createElement("div");
      item.className = "attach-item";
      const thumb = document.createElement("img");
      thumb.src = img.dataUrl;
      thumb.alt = `첨부 사진 ${idx + 1}`;
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "attach-remove";
      rm.setAttribute("aria-label", `사진 ${idx + 1} 제거`);
      rm.textContent = "×";
      rm.addEventListener("click", () => {
        pendingImages.splice(idx, 1);
        renderAttachPreview();
        showComposerMessage("");
      });
      item.appendChild(thumb);
      item.appendChild(rm);
      wrap.appendChild(item);
    });
    const count = document.createElement("span");
    count.className = "attach-count";
    count.textContent = `${pendingImages.length}/${MAX_IMAGES}`;
    wrap.appendChild(count);
  }

  function openImageModal(src) {
    $("image-modal-img").src = src;
    $("image-modal").classList.remove("hidden");
  }

  function closeImageModal() {
    $("image-modal").classList.add("hidden");
    $("image-modal-img").src = "";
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
      meetingTurns = 5;
      sessionStorage.setItem(TURNS_KEY, String(meetingTurns));
    }
    sessionStorage.setItem(OPENAI_KEY, String(includeOpenai));
    syncComposerUI();
  });

  $("presearch-checkbox").addEventListener("change", (e) => {
    preSearch = Boolean(e.target.checked);
    sessionStorage.setItem(PRE_SEARCH_KEY, String(preSearch));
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
    if (isSendingRoom) return;
    const input = $("room-input");
    const msg = input.value.trim();
    if (!msg && pendingImages.length === 0) {
      showComposerMessage("메시지나 사진을 첨부해 주세요.");
      return;
    }
    const turns = roomMode === "meeting" ? meetingTurns : 1;
    const payload = {
      message: msg || "첨부한 사진을 확인해 주세요.",
      source: "kimi",
      meeting_turns: turns,
      include_gemini: roomMode === "meeting" ? includeGemini : false,
      include_claude: roomMode === "meeting" ? includeClaude : false,
      include_openai: roomMode === "meeting" ? includeOpenai : false,
      pre_search: roomMode === "meeting" ? preSearch : false,
    };
    if (pendingImages.length > 0) {
      payload.images = pendingImages.map((img) => img.dataUrl);
    }
    const sendBtn = $("room-send-btn");
    isSendingRoom = true;
    sendBtn.disabled = true;
    showComposerMessage("");
    try {
      await apiFetch("/api/muse-chat/send", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      input.value = "";
      pendingImages = [];
      renderAttachPreview();
      await pollFeed();
    } catch (err) {
      showComposerMessage(`전송 실패: ${err.message}`);
    } finally {
      isSendingRoom = false;
      sendBtn.disabled = false;
    }
  });

  $("room-file-input").addEventListener("change", (e) => {
    const files = e.target.files;
    addImageFiles(files);
    e.target.value = "";
  });

  $("room-input").addEventListener("paste", (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    const files = [];
    for (const item of items) {
      if (item.kind === "file" && item.type && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      addImageFiles(files);
    }
  });

  $("image-modal").addEventListener("click", closeImageModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("image-modal").classList.contains("hidden")) {
      closeImageModal();
    }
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

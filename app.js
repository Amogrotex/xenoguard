/* XenoChat — client logic
   Realtime via WebSocket with automatic long-poll fallback (so the chat works
   even behind proxies that don't tunnel WS). All user content is rendered
   with textContent — never innerHTML. */

(() => {
  'use strict';

  // Set by config.js (created at deploy time) when the frontend is served from
  // a different origin than the backend (e.g. GitHub Pages + Codespaces).
  const CFG = (typeof window.XENO_CONFIG !== 'undefined' && window.XENO_CONFIG) || {};
  const API = CFG.API_BASE || '';
  const TOKEN_KEY = 'xeno_token';
  const getToken = () => { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (_) { return ''; } };
  const setToken = (t) => { try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); } catch (_) {} };
  const mediaUrl = (u) => (u && u.startsWith('/uploads/') && API ? API + u : u);

  const $ = (s, el = document) => el.querySelector(s);
  const EMOJIS = ['😀','😂','🤣','😊','😍','😘','😎','🤔','🥳','😅','😭','😡','😱','🫡','😴','🙃','👍','👎','👏','🙏','💪','🔥','❤️','💔','🎉','✨','🌹','☕','🍕','⚽','🎮','🎵','🤖','👻','🤯','💯','🚀','🌈','🎁','💡','🏆','📞','😜','🤩','🆒','🍀','😇','🤝','💬','⭐'];

  const el = {
    authOverlay: $('#authOverlay'), loginForm: $('#loginForm'), signupForm: $('#signupForm'),
    tabLogin: $('#tabLogin'), tabSignup: $('#tabSignup'),
    authError: $('#authError'), suError: $('#suError'),
    app: $('#app'),
    myAvatar: $('#myAvatar'), myName: $('#myName'),
    logoutBtn: $('#logoutBtn'), searchInput: $('#searchInput'), newChannelBtn: $('#newChannelBtn'),
    channelList: $('#channelList'), onlineList: $('#onlineList'), onlineCount: $('#onlineCount'),
    menuToggle: $('#menuToggle'), sidebar: $('#sidebar'),
    chatTitle: $('#chatTitle'), chatSub: $('#chatSub'), typingIndicator: $('#typingIndicator'),
    messages: $('#messages'), loadEarlier: $('#loadEarlier'),
    replyBar: $('#replyBar'), replyText: $('#replyText'), replyCancel: $('#replyCancel'),
    imgPreview: $('#imgPreview'), imgPreviewThumb: $('#imgPreviewThumb'), imgPreviewCancel: $('#imgPreviewCancel'),
    emojiBtn: $('#emojiBtn'), emojiPop: $('#emojiPop'),
    attachBtn: $('#attachBtn'), fileInput: $('#fileInput'),
    input: $('#input'), sendBtn: $('#sendBtn'),
    channelModal: $('#channelModal'), channelForm: $('#channelForm'),
    channelName: $('#channelName'), channelError: $('#channelError'), channelCancel: $('#channelCancel'),
    toast: $('#toast'),
  };

  const state = {
    user: null,
    channels: [],
    active: null,          // channel object
    msgs: [],              // rendered messages (active channel, asc)
    hasMore: false,
    seen: new Set(),       // message ids already handled
    unread: new Map(),     // channelId -> count
    lastSeq: 0,
    ws: null,
    pollTimer: null,
    wsMode: 'ws',
    online: [],
    typing: new Map(),     // userId -> { display, timer }
    replyTo: null,
    pendingUpload: null,
    lastTypingSent: 0,
    search: '',
    toastTimer: null,
  };

  /* ------------------------------- utils ------------------------------- */

  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', credentials: 'same-origin' };
    init.headers = {};
    const token = getToken();
    if (token) init.headers.Authorization = 'Bearer ' + token;
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    const res = await fetch(API + path, init);
    let data = {};
    try { data = await res.json(); } catch (_) {}
    if (!res.ok) {
      if (res.status === 401 && path.startsWith('/api/') && !path.startsWith('/api/auth/')) {
        setToken('');
        showAuth();
      }
      throw new Error(data.error || 'Request failed.');
    }
    return data;
  }

  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.toast.classList.add('hidden'), 2600);
  }

  const dayKey = (ts) => new Date(ts).toDateString();
  function dayLabel(ts) {
    const d = new Date(ts), t = new Date();
    const y = new Date(t); y.setDate(t.getDate() - 1);
    if (dayKey(ts) === dayKey(t.getTime())) return 'Today';
    if (dayKey(ts) === dayKey(y.getTime())) return 'Yesterday';
    return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
  }
  const timeFmt = (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const preview = (m) => {
    if (!m) return '';
    if (m.type === 'image') return '📷 Photo' + (m.text ? ' · ' + m.text : '');
    return m.text;
  };

  function avatarEl(person, cls = '') {
    const a = document.createElement('div');
    a.className = 'avatar ' + cls;
    a.style.background = person.color || '#3f5566';
    a.textContent = (person.display || person.username || '?')[0] || '?';
    return a;
  }

  function scrollBottom(force) {
    const m = el.messages;
    if (force || m.scrollHeight - m.scrollTop - m.clientHeight < 160) {
      m.scrollTop = m.scrollHeight;
    }
  }

  /* ------------------------------- auth ------------------------------- */

  function showAuth() {
    el.authOverlay.classList.remove('hidden');
    el.app.classList.add('hidden');
  }

  async function onAuthed(data) {
    if (data.token) setToken(data.token);
    state.user = data.user;
    state.channels = data.channels || [];
    renderSelf();
    renderChannelList();
    renderOnline(data.online || []);
    el.authOverlay.classList.add('hidden');
    el.app.classList.remove('hidden');
    if (state.channels.length) await selectChannel(state.channels[0].id);
    connectWS();
  }

  function renderSelf() {
    if (!state.user) return;
    el.myAvatar.replaceChildren(avatarEl(state.user));
    el.myName.textContent = state.user.display;
  }

  function setAuthError(msg) { el.authError.textContent = msg; el.suError.textContent = msg; }

  el.tabLogin.onclick = () => {
    el.tabLogin.classList.add('active'); el.tabSignup.classList.remove('active');
    el.loginForm.classList.remove('hidden'); el.signupForm.classList.add('hidden');
    setAuthError('');
  };
  el.tabSignup.onclick = () => {
    el.tabSignup.classList.add('active'); el.tabLogin.classList.remove('active');
    el.signupForm.classList.remove('hidden'); el.loginForm.classList.add('hidden');
    setAuthError('');
  };

  el.loginForm.onsubmit = async (e) => {
    e.preventDefault();
    setAuthError('');
    try {
      const data = await api('/api/auth/login', {
        method: 'POST',
        body: { username: $('#loginUsername').value.trim(), password: $('#loginPassword').value },
      });
      await onAuthed(data);
    } catch (err) { setAuthError(err.message); }
  };

  el.signupForm.onsubmit = async (e) => {
    e.preventDefault();
    setAuthError('');
    const p1 = $('#suPassword').value, p2 = $('#suPassword2').value;
    if (p1 !== p2) { setAuthError('Passwords do not match.'); return; }
    try {
      const data = await api('/api/auth/register', {
        method: 'POST',
        body: {
          username: $('#suUsername').value.trim(),
          password: p1,
          display: $('#suDisplay').value.trim() || undefined,
        },
      });
      await onAuthed(data);
    } catch (err) { setAuthError(err.message); }
  };

  el.logoutBtn.onclick = async () => {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch (_) {}
    setToken('');
    location.reload();
  };

  /* --------------------------- channel list --------------------------- */

  function renderChannelList() {
    const q = state.search.toLowerCase();
    el.channelList.replaceChildren();
    for (const ch of state.channels) {
      if (q && !ch.name.toLowerCase().includes(q)) continue;
      const item = document.createElement('div');
      item.className = 'ch-item' + (state.active && ch.id === state.active.id ? ' active' : '');

      const ph = ch.lastMessage;
      const avatar = document.createElement('div');
      avatar.className = 'avatar sm';
      avatar.style.background = 'hsl(' + (hashOf(ch.name) % 360) + ', 45%, 40%)';
      avatar.textContent = ch.name[0].toUpperCase();

      const meta = document.createElement('div');
      meta.className = 'ch-meta';
      const name = document.createElement('div');
      name.className = 'ch-name'; name.textContent = ch.name; name.dir = 'auto';
      const p = document.createElement('div');
      p.className = 'ch-preview'; p.dir = 'auto';
      p.textContent = ph ? (ph.userId === (state.user && state.user.id) ? 'You: ' + preview(ph) : (ph.display + ': ' + preview(ph))) : 'No messages yet';
      meta.append(name, p);

      const side = document.createElement('div');
      side.className = 'ch-side';
      if (ph) {
        const t = document.createElement('div');
        t.className = 'ch-time'; t.textContent = timeFmt(ph.ts);
        side.appendChild(t);
      }
      const unread = state.unread.get(ch.id) || 0;
      if (unread > 0) {
        const b = document.createElement('div');
        b.className = 'badge'; b.textContent = unread > 99 ? '99+' : String(unread);
        side.appendChild(b);
      }

      item.append(avatar, meta, side);
      item.onclick = () => selectChannel(ch.id);
      el.channelList.appendChild(item);
    }
  }

  function hashOf(s) {
    let h = 0;
    for (const c of String(s)) h = (h * 31 + c.codePointAt(0)) >>> 0;
    return h;
  }

  el.searchInput.oninput = () => { state.search = el.searchInput.value.trim(); renderChannelList(); };

  el.newChannelBtn.onclick = () => {
    el.channelModal.classList.remove('hidden');
    el.channelName.value = '';
    el.channelError.textContent = '';
    el.channelName.focus();
  };
  el.channelCancel.onclick = () => el.channelModal.classList.add('hidden');
  el.channelForm.onsubmit = async (e) => {
    e.preventDefault();
    el.channelError.textContent = '';
    try {
      const data = await api('/api/channels', { method: 'POST', body: { name: el.channelName.value.trim() } });
      el.channelModal.classList.add('hidden');
      if (!state.channels.find(c => c.id === data.channel.id)) {
        state.channels.push(data.channel);
        renderChannelList();
      }
      await selectChannel(data.channel.id);
    } catch (err) { el.channelError.textContent = err.message; }
  };

  /* ----------------------------- messages ----------------------------- */

  async function selectChannel(id) {
    const ch = state.channels.find(c => c.id === id);
    if (!ch) return;
    state.active = ch;
    state.unread.delete(ch.id);
    state.typing.clear(); renderTyping();
    state.replyTo = null; renderReplyBar();
    clearImgPreview();
    state.msgs = [];
    state.hasMore = false;
    el.messages.querySelectorAll('.msg-row, .day-divider').forEach(n => n.remove());
    el.loadEarlier.classList.add('hidden');

    renderChannelList();
    renderChatHead();
    if (state.ws && state.ws.readyState === 1) {
      state.ws.send(JSON.stringify({ type: 'subscribe', channelId: ch.id }));
    }
    try {
      const d = await api(`/api/channels/${ch.id}/messages`);
      state.hasMore = d.hasMore;
      for (const m of d.messages) appendMessage(m, { noScroll: true });
      el.loadEarlier.classList.toggle('hidden', !d.hasMore);
      scrollBottom(true);
    } catch (err) { toast(err.message); }
  }

  function renderChatHead() {
    if (!state.active) return;
    el.chatTitle.textContent = state.active.name;
    const n = state.online.length;
    el.chatSub.textContent = n === 1 ? '1 member online' : `${n} members online`;
  }

  function buildRow(m, divPrev, groupPrev) {
    const frag = document.createDocumentFragment();

    const isOwn = m.userId === state.user.id;
    if (m.type === 'system') {
      const row = document.createElement('div');
      row.className = 'sys-msg';
      const s = document.createElement('span');
      s.textContent = m.text;
      row.appendChild(s);
      frag.appendChild(row);
      return frag;
    }

    if (!divPrev || dayKey(m.ts) !== dayKey(divPrev.ts)) {
      const d = document.createElement('div');
      d.className = 'day-divider';
      const sp = document.createElement('span');
      sp.textContent = dayLabel(m.ts);
      d.appendChild(sp);
      frag.appendChild(d);
    }

    const grouped = !!(groupPrev && groupPrev.userId === m.userId && m.ts - groupPrev.ts < 5 * 60000 && groupPrev.type === m.type);

    const row = document.createElement('div');
    row.className = 'msg-row ' + (isOwn ? 'own' : 'other');
    row.dataset.id = m.id;

    if (!grouped) row.appendChild(avatarEl(m));

    const stack = document.createElement('div');
    stack.className = 'bubble-stack';

    if (!grouped) {
      const sender = document.createElement('div');
      sender.className = 'sender';
      sender.textContent = isOwn ? 'You' : m.display;
      sender.dir = 'auto';
      sender.style.color = m.color;
      stack.appendChild(sender);
    }

    const bubble = document.createElement('div');
    bubble.className = 'bubble' + (grouped ? '' : (isOwn ? ' tail-own' : ' tail-other'));

    if (m.replyTo) {
      const rq = document.createElement('div');
      rq.className = 'reply-quote';
      const rn = document.createElement('span');
      rn.className = 'rq-name'; rn.textContent = m.replyTo.display;
      const rt = document.createElement('span');
      rt.className = 'rq-text'; rt.textContent = m.replyTo.text; rt.dir = 'auto';
      rq.append(rn, rt);
      bubble.appendChild(rq);
    }

    if (m.type === 'image' && m.image) {
      const wrap = document.createElement('div');
      wrap.className = 'msg-img-wrap';
      const a = document.createElement('a');
      a.href = mediaUrl(m.image); a.target = '_blank'; a.rel = 'noopener noreferrer';
      const img = document.createElement('img');
      img.className = 'msg-img'; img.src = mediaUrl(m.image); img.alt = ''; img.loading = 'lazy';
      a.appendChild(img);
      wrap.appendChild(a);
      bubble.appendChild(wrap);
    }
    if (m.text) {
      const t = document.createElement('div');
      t.className = 'text'; t.textContent = m.text; t.dir = 'auto';
      bubble.appendChild(t);
    }
    const time = document.createElement('span');
    time.className = 'time'; time.textContent = timeFmt(m.ts);
    bubble.appendChild(time);
    stack.appendChild(bubble);

    const rc = Object.keys(m.reactions || {}).length;
    if (rc) stack.appendChild(buildReactions(m.reactions, m.id));

    // hover actions: reply, quick reactions, delete(own)
    const actions = document.createElement('div');
    actions.className = 'msg-actions';
    const mk = (label, title, fn) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'act-btn'; b.textContent = label; b.title = title;
      b.onclick = fn;
      return b;
    };
    actions.appendChild(mk('↩', 'Reply', () => setReply(m)));
    const quick = ['👍', '❤️', '🔥', '😂', '😮', '😢'];
    for (const e of quick) {
      const b = mk(e, 'React ' + e, () => toggleReaction(m.id, e));
      b.classList.add('act-react');
      actions.appendChild(b);
    }
    if (isOwn) {
      const del = mk('🗑', 'Delete for everyone', () => deleteMessage(m));
      actions.appendChild(del);
    }
    stack.appendChild(actions);

    row.appendChild(stack);
    frag.appendChild(row);
    return frag;
  }

  function buildReactions(reactions, msgId) {
    const rc = document.createElement('div');
    rc.className = 'reactions';
    for (const [emoji, ids] of Object.entries(reactions)) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'reaction-chip';
      chip.textContent = emoji + (ids.length > 1 ? ' ' + ids.length : '');
      chip.onclick = () => toggleReaction(msgId, emoji);
      rc.appendChild(chip);
    }
    return rc;
  }

  function appendMessage(m, opts = {}) {
    if (!m || state.seen.has(m.id) || m.channelId !== (state.active && state.active.id)) return false;
    state.seen.add(m.id);
    const prev = opts.prev !== undefined ? opts.prev : state.msgs[state.msgs.length - 1];
    const frag = buildRow(m, prev, prev);
    el.messages.appendChild(frag);
    if (m.type !== 'system') {
      state.msgs.push(m);
      // keep the sidebar preview fresh
      const ch = state.channels.find(c => c.id === m.channelId);
      if (ch && ch.lastMessage && ch.lastMessage.id !== m.id) { ch.lastMessage = m; renderChannelList(); }
    }
    if (!opts.noScroll) scrollBottom(false);
    return true;
  }

  function prependBatch(batch) {
    if (!batch.length) return;
    const existingFirst = state.msgs[0] || null;
    const frag = document.createDocumentFragment();
    let prevDiv = existingFirst, prevGroup = null;
    for (const m of batch) {
      if (state.seen.has(m.id)) continue;
      state.seen.add(m.id);
      frag.appendChild(buildRow(m, prevDiv, prevGroup));
      prevDiv = m; prevGroup = m;
    }
    const firstRow = el.messages.querySelector('.msg-row, .day-divider');
    if (firstRow) el.messages.insertBefore(frag, firstRow);
    else el.messages.appendChild(frag);
    state.msgs = [...batch, ...state.msgs];
    const old = el.messages.scrollHeight;
    el.messages.scrollTop += el.messages.scrollHeight - old;
  }

  el.loadEarlier.onclick = async () => {
    if (!state.active || !state.msgs.length) return;
    const before = state.msgs[0].id;
    el.loadEarlier.disabled = true;
    try {
      const d = await api(`/api/channels/${state.active.id}/messages?before=${before}&limit=50`);
      prependBatch(d.messages);
      state.hasMore = d.hasMore;
      el.loadEarlier.classList.toggle('hidden', !d.hasMore);
    } catch (err) { toast(err.message); }
    finally { el.loadEarlier.disabled = false; }
  };

  function removeRow(id) {
    const row = el.messages.querySelector(`.msg-row[data-id="${CSS.escape(id)}"]`);
    if (row) row.remove();
    const idx = state.msgs.findIndex(m => m.id === id);
    if (idx >= 0) state.msgs.splice(idx, 1);
    el.messages.querySelectorAll('.day-divider').forEach((d) => {
      if (d.nextElementSibling === null || d.nextElementSibling.classList.contains('day-divider')) d.remove();
    });
  }

  function updateReactionsDom(id, reactions) {
    const row = el.messages.querySelector(`.msg-row[data-id="${CSS.escape(id)}"]`);
    if (!row) return;
    const stack = row.querySelector('.bubble-stack');
    if (!stack) return;
    const old = stack.querySelector('.reactions');
    if (old) old.remove();
    const actions = stack.querySelector('.msg-actions');
    const rc = Object.keys(reactions || {}).length;
    if (rc) {
      const el2 = buildReactions(reactions, id);
      if (actions) stack.insertBefore(el2, actions); else stack.appendChild(el2);
    }
  }

  /* ------------------------------ actions ------------------------------ */

  function setReply(m) {
    state.replyTo = { id: m.id, display: m.display, text: m.text || '[photo]' };
    renderReplyBar();
    el.input.focus();
  }
  function renderReplyBar() {
    if (state.replyTo) {
      el.replyText.textContent = state.replyTo.display + ': ' + state.replyTo.text;
      el.replyBar.classList.remove('hidden');
    } else el.replyBar.classList.add('hidden');
  }
  el.replyCancel.onclick = () => { state.replyTo = null; renderReplyBar(); };

  async function toggleReaction(id, emoji) {
    try { await api(`/api/messages/${id}/reaction`, { method: 'POST', body: { emoji } }); }
    catch (err) { toast(err.message); }
  }

  async function deleteMessage(m) {
    if (!confirm('Delete this message for everyone?')) return;
    try { await api(`/api/messages/${m.id}`, { method: 'DELETE' }); }
    catch (err) { toast(err.message); }
  }

  /* ------------------------------ sending ------------------------------ */

  function autosize() {
    el.input.style.height = 'auto';
    el.input.style.height = Math.min(el.input.scrollHeight, 150) + 'px';
  }

  el.input.addEventListener('input', () => {
    autosize();
    const t = Date.now();
    if (t - state.lastTypingSent > 1600 && state.ws && state.ws.readyState === 1 && state.active) {
      state.lastTypingSent = t;
      state.ws.send(JSON.stringify({ type: 'typing', channelId: state.active.id }));
    }
  });
  el.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendCurrent(); }
  });
  el.sendBtn.onclick = sendCurrent;

  async function sendCurrent() {
    const ch = state.active;
    if (!ch) return;
    const text = el.input.value.trim();
    const img = state.pendingUpload ? state.pendingUpload.url : null;
    if (!text && !img) return;
    const payload = { text, replyToId: state.replyTo ? state.replyTo.id : null };
    if (img) payload.image = img;
    try {
      const d = await api(`/api/channels/${ch.id}/messages`, { method: 'POST', body: payload });
      appendMessage(d.message); // instant; broadcast/replay deduped by id
    } catch (err) {
      toast(err.message);
      return;
    }
    el.input.value = ''; autosize();
    state.replyTo = null; renderReplyBar();
    clearImgPreview();
    scrollBottom(true);
  }

  /* ------------------------------ uploads ------------------------------ */

  el.attachBtn.onclick = () => el.fileInput.click();
  el.fileInput.onchange = async () => {
    const file = el.fileInput.files[0];
    el.fileInput.value = '';
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { toast('Image must be under 5 MB.'); return; }
    const fd = new FormData();
    fd.append('file', file);
    try {
      const headers = {};
      const token = getToken();
      if (token) headers.Authorization = 'Bearer ' + token;
      const res = await fetch(API + '/api/upload', { method: 'POST', credentials: 'same-origin', headers, body: fd });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Upload failed.');
      state.pendingUpload = { url: data.url };
      el.imgPreviewThumb.src = mediaUrl(data.url);
      el.imgPreview.classList.remove('hidden');
    } catch (err) { toast(err.message); }
  };
  function clearImgPreview() {
    state.pendingUpload = null;
    el.imgPreview.classList.add('hidden');
    el.imgPreviewThumb.src = '';
  }
  el.imgPreviewCancel.onclick = clearImgPreview;

  /* ------------------------------- emoji ------------------------------- */

  el.emojiBtn.onclick = (e) => {
    e.stopPropagation();
    el.emojiPop.classList.toggle('hidden');
    if (!el.emojiPop.childElementCount) {
      for (const emoji of EMOJIS) {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = emoji;
        b.onclick = () => {
          const s = el.input.selectionStart || el.input.value.length;
          el.input.value = el.input.value.slice(0, s) + emoji + el.input.value.slice(el.input.selectionEnd || s);
          el.input.focus();
          el.input.selectionStart = el.input.selectionEnd = s + emoji.length;
          autosize();
        };
        el.emojiPop.appendChild(b);
      }
    }
  };
  document.addEventListener('click', (e) => {
    if (!el.emojiPop.classList.contains('hidden') && !el.emojiPop.contains(e.target) && e.target !== el.emojiBtn) {
      el.emojiPop.classList.add('hidden');
    }
  });

  /* ----------------------------- typing UI ----------------------------- */

  function showTyping(payload) {
    if (payload.userId === state.user.id) return;
    const entry = state.typing.get(payload.userId);
    if (entry) clearTimeout(entry.timer);
    state.typing.set(payload.userId, {
      display: payload.display,
      timer: setTimeout(() => { state.typing.delete(payload.userId); renderTyping(); }, 4000),
    });
    renderTyping();
  }
  function clearTyping(userId) {
    const entry = state.typing.get(userId);
    if (entry) clearTimeout(entry.timer);
    state.typing.delete(userId);
    renderTyping();
  }
  function renderTyping() {
    const names = [...state.typing.values()].map(t => t.display);
    if (names.length) {
      el.typingIndicator.textContent = names.join(', ') + (names.length > 1 ? ' are typing…' : ' is typing…');
      el.typingIndicator.classList.remove('hidden');
    } else {
      el.typingIndicator.textContent = '';
      el.typingIndicator.classList.add('hidden');
    }
  }

  /* ------------------------------ presence ----------------------------- */

  function renderOnline(list) {
    state.online = list || [];
    el.onlineCount.textContent = String(state.online.length);
    el.onlineList.replaceChildren();
    for (const u of state.online) {
      const pill = document.createElement('div');
      pill.className = 'online-pill';
      const dot = document.createElement('span');
      dot.className = 'dot';
      const name = document.createElement('span');
      name.textContent = u.display; name.dir = 'auto';
      pill.append(dot, name);
      el.onlineList.appendChild(pill);
    }
    renderChatHead();
  }

  /* -------------------------- realtime (WS+POLL) ----------------------- */

  function handleEvent(ev) {
    switch (ev.type) {
      case 'hello': {
        state.channels = ev.channels || state.channels;
        renderChannelList();
        if (!state.active && state.channels.length) selectChannel(state.channels[0].id);
        renderOnline(ev.online || []);
        break;
      }
      case 'message': {
        const m = ev.payload.message;
        if (ev.ch !== (state.active && state.active.id)) {
          state.unread.set(ev.ch, (state.unread.get(ev.ch) || 0) + 1);
          const ch = state.channels.find(c => c.id === ev.ch);
          if (ch) { ch.lastMessage = m; renderChannelList(); }
          break;
        }
        clearTyping(m.userId);
        appendMessage(m);
        break;
      }
      case 'delete': removeRow(ev.payload.id); break;
      case 'reaction': updateReactionsDom(ev.payload.id, ev.payload.reactions); break;
      case 'typing':
        if (ev.ch === (state.active && state.active.id)) showTyping(ev.payload);
        break;
      case 'presence': renderOnline(ev.payload.online); break;
      case 'channel':
        if (!state.channels.find(c => c.id === ev.payload.channel.id)) {
          state.channels.push(ev.payload.channel);
          renderChannelList();
        }
        break;
    }
  }

  function applySync(d) {
    const start = state.lastSeq;
    state.lastSeq = Math.max(state.lastSeq, d.lastSeq || 0);
    for (const ev of d.events || []) if (ev.seq > start) handleEvent(ev);
    renderOnline(d.online || []);
  }

  function wsBase() {
    if (API) {
      const u = new URL(API);
      return (u.protocol === 'https:' ? 'wss://' : 'ws://') + u.host + '/ws';
    }
    return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
  }

  function connectWS() {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
    state.wsMode = 'ws';
    let ws;
    try { ws = new WebSocket(wsBase() + '?token=' + encodeURIComponent(getToken())); }
    catch (_) { startPolling(); return; }
    state.ws = ws;
    ws.onopen = () => {
      if (state.active) ws.send(JSON.stringify({ type: 'subscribe', channelId: state.active.id }));
    };
    ws.onmessage = (e) => {
      let ev;
      try { ev = JSON.parse(e.data); } catch (_) { return; }
      if (ev.seq > state.lastSeq) state.lastSeq = ev.seq;
      handleEvent(ev);
    };
    ws.onclose = () => {
      state.ws = null;
      startPolling();
    };
    ws.onerror = () => { try { ws.close(); } catch (_) {} };
  }

  function startPolling() {
    if (state.pollTimer) return;
    state.wsMode = 'poll';
    state.pollTimer = setInterval(async () => {
      try { applySync(await api('/api/sync?after=' + state.lastSeq)); }
      catch (_) { /* retry next tick */ }
    }, 2000);
    // one immediate tick
    api('/api/sync?after=' + state.lastSeq).then(applySync).catch(() => {});
  }

  /* ------------------------------ sidebar ------------------------------ */

  el.menuToggle.onclick = () => el.sidebar.classList.toggle('open');
  document.addEventListener('click', (e) => {
    if (window.innerWidth <= 860 && !el.sidebar.contains(e.target) && !el.menuToggle.contains(e.target)) {
      el.sidebar.classList.remove('open');
    }
  });

  /* --------------------------------- boot ------------------------------- */

  (async function boot() {
    try {
      const me = await api('/api/me');
      await onAuthed(me);
    } catch (_) {
      showAuth();
    }
  })();
})();

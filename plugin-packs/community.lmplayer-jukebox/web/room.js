'use strict';
(function () {
  const $ = id => document.getElementById(id);
  const wanMatch = location.pathname.match(/^(.*)\/r\/([A-Za-z0-9_-]+)\/?$/);
  const isWan = !!wanMatch;
  const roomId = wanMatch ? wanMatch[2] : '';
  const apiBase = wanMatch ? (wanMatch[1] + '/g/' + encodeURIComponent(roomId)) : '';
  const storageKey = isWan ? ('lm-room-' + roomId) : 'lm-room';
  const code = location.hash.slice(1);
  let session = '', room, closed = false, busy = false, pending = null, activeTab = 'pick';
  let pickView = 'home', plBackTarget = 'home';
  let results = [], page = 0, seq = 0, scope = 'all', hasOnline = false;
  let playlists = [], playlistsLoaded = false;
  let currentPlaylist = null, plSongs = [], plPage = 0, plSeq = 0;
  let searchTimer, toastTimer, pollTimer, volTimer;
  let searchAbort = null;
  let pollBusy = false, toggleBusy = false, composing = false, seeking = false, draggingVol = false;
  let localPosMs = 0, lastSyncAt = 0;

  // 封面缓存、受控 2 并发队列（预留 4 条浏览器连接给 /state /add /find，彻底杜绝封面抢占导致断连）
  const images = new Map();
  const coverInFlight = new Set();
  const coverFails = new Map();
  const coverQueue = [];
  let activeCovers = 0;
  let coverPumpTimer = 0;
  let netFails = 0;
  const MAX_COVER_CONCURRENCY = 2;
  const pad = n => String(n).padStart(2, '0');

  // 使用视口级 root:null 规避微信 X5 / iOS WKWebView 自定义滚动容器首次不触发回调问题
  const coverObserver = window.IntersectionObserver
    ? new IntersectionObserver(entries => {
        entries.forEach(entry => {
          if (!entry.isIntersecting) return;
          const node = entry.target;
          coverObserver.unobserve(node);
          const ref = node.dataset.ref;
          if (ref) enqueueCover(ref, false);
        });
      }, { root: null, rootMargin: '240px 0px' })
    : null;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function placeholderSvg(favorite) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'art-ph');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute(
      'd',
      favorite
        ? 'M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z'
        : 'M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z'
    );
    svg.appendChild(path);
    return svg;
  }

  function fmtTime(ms) {
    const sec = Math.max(0, Math.floor((ms || 0) / 1000));
    return pad(Math.floor(sec / 60)) + ':' + pad(sec % 60);
  }

  function modeText(m) {
    return m === 'shuffle' ? '随机' : m === 'repeat' ? '单曲' : '循环';
  }

  function isGranted() {
    return room && room.controlState === 'granted';
  }

  function syncToastPos() {
    $('notice').classList.toggle('raised', !$('rank').hidden);
  }

  function tell(message, number) {
    if (!message) return;
    clearTimeout(toastTimer);
    $('noticeText').textContent = message;
    $('undo').hidden = !number;
    $('undo').onclick = () => send('/remove', { number });
    syncToastPos();
    $('notice').hidden = false;
    toastTimer = setTimeout(() => { $('notice').hidden = true; }, number ? 4500 : 2600);
  }

  function resetCovers() {
    if (coverObserver) coverObserver.disconnect();
    clearTimeout(coverPumpTimer);
    coverPumpTimer = 0;
    coverQueue.length = 0;
    coverInFlight.clear();
    coverFails.clear();
    images.forEach(url => { if (url) URL.revokeObjectURL(url); });
    images.clear();
    $('ambientArt').textContent = '';
  }

  function end(message) {
    closed = true;
    session = '';
    clearTimeout(pollTimer);
    if (searchAbort) { searchAbort.abort(); searchAbort = null; }
    try { sessionStorage.removeItem(storageKey); } catch (_) {}
    ['content', 'offline', 'notice', 'dockBar', 'sheet', 'nickSheet', 'clearSheet', 'guest', 'rules', 'searchWarn', 'plSection'].forEach(id => {
      $(id).hidden = true;
    });
    $('app').classList.remove('is-remote');
    $('liveDot').classList.remove('is-wan', 'is-warn');
    $('liveDot').classList.add('is-off');
    $('intro').hidden = false;
    $('headline').textContent = message;
    $('hint').textContent = isWan
      ? '请重新扫描大屏或车机上的点歌二维码'
      : '请确认手机与大屏连接同一局域网后重新扫码';
    $('host').textContent = '已断开';
    resetCovers();
    room = undefined; results = []; pending = null;
    playlists = []; playlistsLoaded = false; currentPlaylist = null; plSongs = [];
    ['waiting', 'results', 'plRail', 'plGrid', 'plSongs', 'art', 'rcArt', 'title', 'by'].forEach(id => { $(id).textContent = ''; });
    $('q').value = '';
    $('clearQ').hidden = true;
  }

  const SAFE_RETRY_PATHS = new Set(['/state', '/find', '/playlists', '/playlist', '/cover']);

  async function api(path, body, externalSignal, retriedNet) {
    const control = window.AbortController ? new AbortController() : null;
    const ms = path === '/find' ? (isWan ? 14000 : 12000) : path === '/cover' ? (isWan ? 13000 : 11000) : (path === '/playlists' || path === '/playlist') ? (isWan ? 12500 : 10000) : (isWan ? 11500 : 9500);
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; if (control) control.abort(); }, ms);
    const onExternalAbort = () => { if (control) control.abort(); };
    if (externalSignal) {
      if (externalSignal.aborted) { clearTimeout(timeout); throw Object.assign(Error('aborted'), { aborted: true }); }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    try {
      const res = await fetch(apiBase + path, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json', 'X-Room': session },
        signal: control ? control.signal : undefined,
        body: JSON.stringify(body || {})
      });
      if (res.status === 401 || res.status === 410) {
        if (res.status === 410 || path === '/join' || path === '/state') {
          end(res.status === 410 ? '本次点歌已结束' : '请重新扫码');
        } else {
          schedulePoll(200);
        }
        throw Object.assign(Error('会话校验中'), { status: res.status });
      }
      if (res.status === 504) {
        const j = await res.json().catch(() => ({}));
        throw Object.assign(Error(j.error || '设备网络波动，正在重连…'), { status: 504, deviceOffline: !!j.deviceOffline });
      }
      if (path === '/cover') return res.ok ? await res.blob() : null;
      if (res.status === 403) {
        const j = await res.json().catch(() => ({}));
        throw Error(j.error || '尚未获得播放控制权限');
      }
      if (res.status === 429) throw Object.assign(Error('操作太快，请稍后再试'), { status: 429 });
      if (!res.ok) throw Object.assign(Error('请求失败'), { status: res.status });
      return await res.json();
    } catch (err) {
      if (externalSignal && externalSignal.aborted && !timedOut) {
        throw Object.assign(Error('aborted'), { aborted: true });
      }
      // 浏览器复用空闲 Keep-Alive 连接遇到对端刚好关闭时，POST 不会自动重发；只读接口静默重试一次
      if (!retriedNet && !timedOut && !closed && SAFE_RETRY_PATHS.has(path) && !(err && err.status)) {
        clearTimeout(timeout);
        if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
        return api(path, body, externalSignal, true);
      }
      throw err;
    } finally {
      clearTimeout(timeout);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  function mountImg(box, url) {
    box.textContent = '';
    const img = el('img');
    img.src = url;
    img.alt = '';
    box.appendChild(img);
  }

  function setAmbient(url) {
    const wrap = $('ambientArt');
    wrap.textContent = '';
    if (!url) return;
    const img = el('img');
    img.src = url;
    img.alt = '';
    wrap.appendChild(img);
  }

  function applyCoverToDom(ref, url) {
    if (!url || closed) return;
    const boxes = document.querySelectorAll('.art[data-ref]');
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].dataset.ref === ref) mountImg(boxes[i], url);
    }
    if (room?.current?.ref === ref) setAmbient(url);
  }

  function isRefStillNeeded(ref) {
    if (room?.current?.ref === ref) return true;
    const boxes = document.querySelectorAll('.art[data-ref]');
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].dataset.ref === ref) return true;
    }
    return false;
  }

  function scheduleCoverPump(ms) {
    if (closed) return;
    if (coverPumpTimer && !ms) return;
    if (ms && coverPumpTimer) clearTimeout(coverPumpTimer);
    coverPumpTimer = setTimeout(() => {
      coverPumpTimer = 0;
      pumpCoverQueue();
    }, ms || 0);
  }

  function enqueueCover(ref, priority) {
    if (!ref || closed || images.has(ref) || coverInFlight.has(ref)) return;
    if ((coverFails.get(ref) || 0) >= 4) return;
    coverInFlight.add(ref);
    if (priority) coverQueue.unshift(ref);
    else coverQueue.push(ref);
    // 异步延后到当前 DOM 批次挂载完成后再派发，彻底避免节点未入 DOM 时被误判丢弃
    scheduleCoverPump(0);
  }

  function pumpCoverQueue() {
    if (closed || !coverQueue.length) return;
    // 用户正在点歌/播控或尚未完成首连握手时，礼让给控制请求，260ms 后自动续拉封面
    if (busy || !room) {
      scheduleCoverPump(260);
      return;
    }
    while (!closed && activeCovers < MAX_COVER_CONCURRENCY && coverQueue.length > 0) {
      const ref = coverQueue.shift();
      if (images.has(ref)) {
        coverInFlight.delete(ref);
        applyCoverToDom(ref, images.get(ref));
        continue;
      }
      if (!isRefStillNeeded(ref)) {
        coverInFlight.delete(ref);
        continue;
      }
      activeCovers++;
      api('/cover', { ref }).then(blob => {
        if (closed) return;
        if (blob && blob.size > 0) {
          if (images.size > 160) {
            for (const oldKey of images.keys()) {
              if (oldKey !== room?.current?.ref) {
                URL.revokeObjectURL(images.get(oldKey));
                images.delete(oldKey);
                break;
              }
            }
          }
          const url = URL.createObjectURL(blob);
          images.set(ref, url);
          coverFails.delete(ref);
          applyCoverToDom(ref, url);
        } else {
          scheduleCoverRetry(ref);
        }
      }).catch(() => {
        scheduleCoverRetry(ref);
      }).finally(() => {
        coverInFlight.delete(ref);
        activeCovers--;
        scheduleCoverPump(0);
      });
    }
  }

  function scheduleCoverRetry(ref) {
    if (closed) return;
    const tries = (coverFails.get(ref) || 0) + 1;
    coverFails.set(ref, tries);
    if (tries <= 3) {
      const backoff = tries === 1 ? 900 : tries === 2 ? 2200 : 4200;
      setTimeout(() => {
        if (!closed && !images.has(ref) && isRefStillNeeded(ref)) {
          enqueueCover(ref, room?.current?.ref === ref);
        }
      }, backoff);
    }
  }

  function artwork(item, opts) {
    const hero = !!(opts && opts.hero);
    const eager = !!(opts && opts.eager);
    const favorite = !!(opts && opts.favorite);
    const box = el('div', 'art' + (favorite ? ' is-fav' : ''));
    box.appendChild(placeholderSvg(favorite));
    if (!item || !item.cover || !item.ref) return box;
    box.dataset.ref = item.ref;
    const cached = images.get(item.ref);
    if (cached) {
      mountImg(box, cached);
      if (hero && room?.current?.ref === item.ref) setAmbient(cached);
    } else if (hero || eager || !coverObserver) {
      enqueueCover(item.ref, hero);
    } else {
      coverObserver.observe(box);
    }
    return box;
  }

  function showSkeleton(targetId, count) {
    const target = $(targetId || 'results');
    target.textContent = '';
    const n = count || 4;
    for (let i = 0; i < n; i++) {
      const s = el('div', 'skel');
      const lines = el('div', 'skel-lines');
      lines.append(el('div', 'skel-l1'), el('div', 'skel-l2'));
      s.append(el('div', 'skel-box'), lines);
      target.appendChild(s);
    }
  }

  function showRetryBox(target, message, onRetry) {
    target.textContent = '';
    const box = el('div', 'retry-box');
    box.appendChild(el('p', '', message));
    const btn = el('button', 'retry-btn', '重新加载');
    btn.type = 'button';
    btn.onclick = onRetry;
    box.appendChild(btn);
    target.appendChild(box);
  }

  function songRow(song, index, listMode) {
    const row = el('div', 'row' + (listMode ? ' queue-row' : '') + (listMode && index === 0 ? ' first' : ''));
    if (listMode) row.appendChild(el('span', 'index', pad(index + 1)));

    const copy = el('div', 'copy');
    const titleLine = el('div', 'title-line');
    titleLine.appendChild(el('span', 'title-text', song.title));
    if (listMode && index === 0) titleLine.appendChild(el('span', 'next-tag', '下一首'));
    if (song.online) titleLine.appendChild(el('span', 'online-tag', '在线'));

    const sub = listMode
      ? [song.artist, (song.guestName || ('访客 ' + pad(song.guest))) + '点播'].filter(Boolean).join(' · ')
      : [song.artist, song.album].filter(Boolean).join(' · ');
    copy.append(titleLine, el('div', 'sub-text', sub));
    // 首屏前 10 首直接入队加载封面，规避 WebView IntersectionObserver 首屏延迟
    row.append(artwork(song, { eager: index < 10 }), copy);

    if (listMode) {
      if (isGranted()) {
        const actions = el('div', 'row-actions');
        if (index > 0) {
          const pinBtn = el('button', 'btn-mini', '置顶');
          pinBtn.type = 'button';
          pinBtn.disabled = busy;
          pinBtn.onclick = () => runControl({ action: 'pin', number: song.number });
          actions.appendChild(pinBtn);
        }
        const delBtn = el('button', 'btn-mini danger', '删除');
        delBtn.type = 'button';
        delBtn.disabled = busy;
        delBtn.onclick = () => runControl({ action: 'remove', number: song.number });
        actions.appendChild(delBtn);
        row.appendChild(actions);
      } else if (song.mine) {
        const undoBtn = el('button', 'add-btn undo', '撤回');
        undoBtn.type = 'button';
        undoBtn.disabled = busy || !!pending;
        undoBtn.onclick = () => send('/remove', { number: song.number });
        row.appendChild(undoBtn);
      }
      return row;
    }

    const n = room.waiting.findIndex(s => s.ref === song.ref);
    const mineItem = n >= 0 && room.waiting[n].mine ? room.waiting[n] : null;
    const isMine = !!mineItem;
    const reason = n >= 0 ? '第 ' + (n + 1) + ' 位' : room.current?.ref === song.ref ? '播放中' :
      room.blocked ? '已暂停' : ['刚播过', '已安排'].includes(song.label) ? song.label : '';
    const label = isMine ? '撤回' : (reason || '点歌');
    const cls = 'add-btn' + (isMine ? ' undo' : (reason ? ' muted' : ''));
    const button = el('button', cls, label);
    button.type = 'button';
    button.disabled = busy || !!pending || (!isMine && !!reason);
    button.setAttribute('aria-label', label + ' ' + song.title);
    button.onclick = () => isMine
      ? send('/remove', { number: mineItem.number })
      : send('/add', { ref: song.ref });
    row.appendChild(button);
    return row;
  }

  function drawPlaylistSongs() {
    if (!room || closed || !currentPlaylist) return;
    const target = $('plSongs');
    target.textContent = '';
    plSongs.forEach((song, i) => target.appendChild(songRow(song, i, false)));
    if (!plSongs.length) {
      target.appendChild(el('p', 'list-foot', '该歌单暂无可点播歌曲'));
    }
  }

  function drawRows() {
    if (!room || closed || activeTab === 'remote') return;
    if (activeTab === 'queue') {
      const target = $('waiting');
      target.textContent = '';
      room.waiting.forEach((song, i) => target.appendChild(songRow(song, i, true)));
      if (!room.waiting.length) {
        target.appendChild(el('p', 'list-foot', '暂无待播歌曲，去点歌页选一首吧'));
      }
      return;
    }
    if (pickView === 'playlistDetail') {
      drawPlaylistSongs();
      return;
    }
    const target = $('results');
    target.textContent = '';
    results.forEach((song, i) => target.appendChild(songRow(song, i, false)));
    if (!results.length) {
      const q = $('q').value.trim();
      const emptyMsg = q ? '未找到匹配歌曲' : '输入歌名、歌手或专辑搜索歌曲';
      target.appendChild(el('p', 'list-foot', emptyMsg));
    }
  }

  function setPickView(nextView) {
    pickView = nextView;
    $('pickHome').hidden = nextView !== 'home';
    $('plAllPane').hidden = nextView !== 'allPlaylists';
    $('plDetailPane').hidden = nextView !== 'playlistDetail';
    if (nextView === 'allPlaylists') renderPlaylistGrid();
    else if (nextView === 'playlistDetail') drawPlaylistSongs();
    else if (room) drawRows();
    $('scroller').scrollTop = 0;
  }

  function renderPlaylistRail() {
    const q = $('q').value.trim();
    const showRail = !q && playlists.length > 0;
    $('plSection').hidden = !showRail;
    if (!showRail) return;
    $('plAllBtn').textContent = '全部 ' + playlists.length + ' ›';
    const rail = $('plRail');
    rail.textContent = '';
    playlists.slice(0, 12).forEach((pl, i) => {
      const card = el('button', 'pl-card');
      card.type = 'button';
      const wrap = el('div', 'pl-art-wrap');
      wrap.appendChild(artwork(pl, { eager: i < 6, favorite: pl.favorite }));
      if (pl.count > 0) wrap.appendChild(el('span', 'pl-count-badge', String(pl.count)));
      card.append(wrap, el('div', 'pl-name', pl.name));
      card.onclick = () => openPlaylist(pl, 'home');
      rail.appendChild(card);
    });
  }

  function renderPlaylistGrid() {
    $('plAllCap').textContent = '全部歌单 · ' + playlists.length;
    const grid = $('plGrid');
    grid.textContent = '';
    if (!playlists.length) {
      grid.appendChild(el('p', 'list-foot', '暂无曲库歌单'));
      return;
    }
    playlists.forEach((pl, i) => {
      const card = el('button', 'pl-grid-card');
      card.type = 'button';
      const artWrap = el('div', 'pl-grid-art');
      artWrap.appendChild(artwork(pl, { eager: i < 8, favorite: pl.favorite }));
      card.append(
        artWrap,
        el('div', 'pl-grid-title', pl.name),
        el('div', 'pl-grid-sub', (pl.count || 0) + ' 首歌曲')
      );
      card.onclick = () => openPlaylist(pl, 'allPlaylists');
      grid.appendChild(card);
    });
  }

  async function loadPlaylists() {
    if (!room || closed || playlistsLoaded) return;
    try {
      const data = await api('/playlists', {});
      if (closed) return;
      playlists = data.items || [];
      playlistsLoaded = true;
      renderPlaylistRail();
      if (pickView === 'allPlaylists') renderPlaylistGrid();
    } catch (_) {
      // 歌单加载失败不打断主点歌体验
    }
  }

  async function openPlaylist(pl, backTo, append) {
    if (!room || closed || !pl) return;
    const id = ++plSeq;
    if (!append) {
      currentPlaylist = pl;
      plBackTarget = backTo || 'home';
      plSongs = [];
      plPage = 0;
      $('plDetArt').textContent = '';
      $('plDetArt').appendChild(artwork(pl, { eager: true, favorite: pl.favorite }));
      $('plDetTitle').textContent = pl.name;
      $('plDetMeta').textContent = (pl.count > 0 ? (pl.count + ' 首 · ') : '') + '曲库歌单';
      $('plMore').hidden = true;
      setPickView('playlistDetail');
      showSkeleton('plSongs', 5);
    }
    const next = append ? plPage + 1 : 0;
    try {
      const data = await api('/playlist', { ref: pl.ref, page: next });
      if (id !== plSeq || closed) return;
      plSongs = append ? plSongs.concat(data.items || []) : (data.items || []);
      plPage = next;
      if (data.count > 0) {
        pl.count = data.count;
        $('plDetMeta').textContent = data.count + ' 首 · 曲库歌单';
      }
      if (data.cover && !pl.cover) {
        pl.cover = true;
        coverFails.delete(pl.ref);
        $('plDetArt').textContent = '';
        $('plDetArt').appendChild(artwork(pl, { eager: true, favorite: pl.favorite }));
        renderPlaylistRail();
      }
      $('plMore').hidden = !data.more;
      if (activeTab === 'pick' && pickView === 'playlistDetail') drawPlaylistSongs();
    } catch (e) {
      if (id !== plSeq || closed) return;
      if (append) {
        tell('加载更多失败，请重试');
      } else {
        showRetryBox($('plSongs'), '加载歌单歌曲失败，请稍后重试', () => openPlaylist(pl, backTo, false));
      }
    }
  }

  function syncProgressUi(posMs, durMs) {
    const safeDur = Math.max(1000, durMs || 0);
    const safePos = Math.max(0, Math.min(safeDur, posMs || 0));
    $('npProg').max = safeDur;
    $('npProg').value = durMs > 0 ? safePos : 0;
    if (!seeking) {
      $('rcSeek').max = String(safeDur);
      $('rcSeek').value = String(safePos);
      $('rcSeekFill').max = safeDur;
      $('rcSeekFill').value = durMs > 0 ? safePos : 0;
      $('rcPos').textContent = fmtTime(safePos);
    }
  }

  function setPlayBtnState(playing) {
    const on = !!playing;
    const btn = $('rcPlay');
    btn.classList.toggle('is-playing', on);
    btn.setAttribute('aria-label', on ? '暂停' : '播放');
    $('rcArt').classList.toggle('is-paused', !on);
  }

  function setMuteBtnState(muted) {
    const off = !!muted;
    const btn = $('rcMute');
    btn.classList.toggle('is-muted', off);
    btn.setAttribute('aria-label', off ? '取消静音' : '静音');
  }

  function paintRemote(data) {
    const granted = data.controlState === 'granted';
    $('ctrlDot').hidden = !granted;
    $('rcArt').classList.toggle('is-paused', !data.playing);
    $('rcTitle').textContent = data.current?.title || '暂未播放';
    const subParts = [];
    if (data.current?.artist) subParts.push(data.current.artist);
    if (data.currentGuest) subParts.push(data.currentGuest + '点播');
    $('rcSub').textContent = subParts.join(' · ') || '选择歌曲开始播放';

    const dur = Math.max(0, Number(data.durationMs) || 0);
    if (!seeking) {
      localPosMs = Math.max(0, Math.min(dur, Number(data.positionMs) || 0));
      lastSyncAt = Date.now();
    }
    syncProgressUi(localPosMs, dur);
    $('rcDur').textContent = fmtTime(dur);
    $('rcSeek').disabled = !granted || dur <= 0;

    $('rcUnlocked').hidden = !granted;
    $('rcLocked').hidden = granted;

    if (granted) {
      setPlayBtnState(!!data.playing);
      $('rcMode').textContent = modeText(data.playMode);
      $('rcQueueJump').textContent = '已点 ' + data.waiting.length;
      const muted = !!data.muted || (Number(data.volume) || 0) === 0;
      setMuteBtnState(muted);
      if (!draggingVol) {
        const vol = muted ? 0 : Math.max(0, Math.min(100, Number(data.volume) || 0));
        $('rcVol').value = String(vol);
        $('rcVolFill').value = vol;
        $('rcVolText').textContent = vol + '%';
      }
    } else {
      const btn = $('rcRequestBtn');
      if (data.controlState === 'pending') {
        const left = Math.max(1, Number(data.pendingLeftSec) || 1);
        $('rcLockTitle').textContent = '等待房主在大屏确认';
        $('rcLockHint').textContent = '大屏顶部已弹出确认提示，房主同意后立即解锁（' + left + 's）';
        btn.textContent = '等待房主同意 · ' + left + 's';
        btn.disabled = true;
      } else if ((Number(data.cooldownSec) || 0) > 0) {
        $('rcLockTitle').textContent = '暂未获得控制权';
        $('rcLockHint').textContent = '房主暂未同意，请稍后再尝试申请控制权限。';
        btn.textContent = '请 ' + data.cooldownSec + ' 秒后再试';
        btn.disabled = true;
      } else if (data.controlState === 'occupied' && data.controllerName) {
        $('rcLockTitle').textContent = '「' + data.controllerName + '」正在控制大屏';
        $('rcLockHint').textContent = '可向房主申请接管播放控制权（需房主同意）。';
        btn.textContent = '申请播控权限';
        btn.disabled = false;
      } else {
        $('rcLockTitle').textContent = '申请大屏播放控制权';
        $('rcLockHint').textContent = '需房主在大屏顶部同意后，方可控制切歌、音量及置顶删除待播歌曲。';
        btn.textContent = '申请播控权限';
        btn.disabled = false;
      }
    }
  }

  function updateScopeUi() {
    const q = $('q').value.trim();
    $('scopeBar').hidden = !q || (!hasOnline && scope === 'all');
    document.querySelectorAll('.scope-chip').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.scope === scope));
    });
  }

  function formatHostLabel(data) {
    if (activeTab === 'remote' && data.controlState === 'granted') return '大屏播控已授权';
    const wanMode = isWan || data.transport === 'wan';
    if (wanMode && data.deviceOnline === false) return data.room + '信号较弱 · 等待恢复';
    const base = wanMode ? (data.room + ' · 外网') : data.room;
    return data.online > 0 ? (base + ' · ' + data.online + '人在线') : base;
  }

  function showOfflineBar(text) {
    $('offlineText').textContent = text;
    $('offline').hidden = false;
  }

  function paint(data) {
    if (closed || (room && data.version < room.version)) return;
    netFails = 0;
    const old = room;
    const prevGranted = old && old.controlState === 'granted';
    room = data;
    const granted = data.controlState === 'granted';
    const wanMode = isWan || data.transport === 'wan';
    const devWeak = wanMode && data.deviceOnline === false;

    $('intro').hidden = true;
    $('content').hidden = $('guest').hidden = $('rules').hidden = $('dockBar').hidden = false;
    $('liveDot').classList.remove('is-off', 'is-wan', 'is-warn');
    if (devWeak) {
      $('liveDot').classList.add('is-warn');
      showOfflineBar('设备信号较弱，正在自动重连（已点队列已保留）');
    } else {
      $('offline').hidden = true;
      if (wanMode) $('liveDot').classList.add('is-wan');
    }
    $('now').hidden = activeTab === 'remote';

    $('host').textContent = formatHostLabel(data);
    $('guestLabel').textContent = data.guestName || ('访客 ' + pad(data.guest));

    $('title').textContent = data.current?.title || '暂未播放';
    $('by').textContent = [data.current?.artist, data.current?.album].filter(Boolean).join(' · ') || '在下方搜索并点播歌曲';
    $('status').textContent = data.blocked ? '已暂停' : data.preparing ? '即将播放' : data.playing ? '正在播放' : '已暂停';
    $('npEq').classList.toggle('paused', !data.playing || data.blocked);
    $('npGuest').hidden = !data.currentGuest;
    if (data.currentGuest) $('npGuest').textContent = data.currentGuest + '点播';

    if (!old || old.current?.ref !== data.current?.ref) {
      $('art').textContent = '';
      $('rcArt').textContent = '';
      setAmbient(null);
      $('art').appendChild(artwork(data.current, { hero: true }));
      $('rcArt').appendChild(artwork(data.current, { hero: true }));
    }

    const mineCount = data.waiting.filter(s => s.mine).length;
    const maxMine = data.maxMine || 3;
    const firstMine = data.waiting.findIndex(s => s.mine);
    $('count').textContent = String(data.waiting.length);
    $('count').hidden = data.waiting.length === 0;
    $('waitingCap').textContent = '待播队列 · ' + data.waiting.length + ' 首';
    $('authBadge').hidden = !granted;
    $('mine').hidden = granted;
    $('mine').textContent = '我的 ' + mineCount + '/' + maxMine;
    $('clearQueueBtn').hidden = !granted || data.waiting.length === 0;

    $('rank').hidden = activeTab !== 'pick' || data.waiting.length === 0;
    $('rankText').textContent = firstMine >= 0
      ? '我排第 ' + (firstMine + 1) + ' 位 · 待播 ' + data.waiting.length + ' 首'
      : '待播 ' + data.waiting.length + ' 首';
    $('tail').textContent = data.waiting.length ? '全部播完后自动接回大屏原歌单' : '';
    syncToastPos();

    paintRemote(data);

    if (prevGranted !== granted) {
      if (granted) tell('房主已同意，已解锁播控与队列管理');
      else if (prevGranted) tell('播控权限已收回');
    }

    if (!old || old.current?.ref !== data.current?.ref || data.blocked !== old.blocked ||
        prevGranted !== granted || JSON.stringify(old.waiting) !== JSON.stringify(data.waiting)) {
      drawRows();
    }
  }

  function failure(e, opts) {
    if (closed || (e && e.aborted)) return;
    if (e && e.deviceOffline) {
      $('liveDot').classList.remove('is-wan', 'is-off');
      $('liveDot').classList.add('is-warn');
      showOfflineBar('设备信号较弱，正在自动重连（已点队列已保留）');
      return;
    }
    if (e && e.message && (e.message.includes('稍后') || e.message.includes('权限'))) {
      tell(e.message);
      return;
    }
    const msg = isWan ? '暂时联系不上中转服务，请检查手机网络' : '暂时联系不上大屏，请检查同一局域网';
    if (opts && opts.soft) {
      netFails++;
      // 单次网络抖动静默快重试，连续 2 次失联再提示离线条，避免误报闪烁
      if (netFails >= 2) showOfflineBar(msg);
      return;
    }
    showOfflineBar(msg);
  }

  function mergeUniqueSongs(base, extra) {
    const seenRef = new Set(base.map(s => s.ref));
    const seenKey = new Set(base.filter(s => !s.online).map(s => (s.title || '').trim().toLowerCase() + '|' + (s.artist || '').trim().toLowerCase()));
    const merged = base.slice();
    (extra || []).forEach(s => {
      if (seenRef.has(s.ref)) return;
      if (!s.online) {
        const k = (s.title || '').trim().toLowerCase() + '|' + (s.artist || '').trim().toLowerCase();
        if (seenKey.has(k)) return;
        seenKey.add(k);
      }
      seenRef.add(s.ref);
      merged.push(s);
    });
    return merged;
  }

  async function find(append, retried429) {
    if (!room || closed) return;
    if (searchAbort) { searchAbort.abort(); searchAbort = null; }
    const ctrl = window.AbortController ? new AbortController() : null;
    searchAbort = ctrl;

    const id = ++seq;
    const q = $('q').value.trim();
    const next = append ? page + 1 : 0;
    $('clearQ').hidden = !q;
    $('batch').hidden = !!q;
    $('searchWarn').hidden = true;
    renderPlaylistRail();
    $('caption').textContent = q ? '搜索中…' : '曲库推荐';
    if (!append) {
      $('more').hidden = true;
      showSkeleton('results', 4);
    }
    try {
      // 两阶段本地优先搜索：先 0 延迟秒出大屏本地曲库与本地缓存封面，再后台静默补充在线音源，彻底消除搜索卡顿
      if (q && !append && scope === 'all') {
        const localData = await api('/find', { q, page: 0, scope: 'local' }, ctrl ? ctrl.signal : undefined);
        if (id !== seq || closed) return;
        const localItems = localData.items || [];
        results = localItems;
        page = 0;
        hasOnline = false;
        $('more').hidden = !localData.more;
        updateScopeUi();
        if (localItems.length > 0) {
          $('caption').textContent = '本地曲库 · ' + localItems.length + ' · 正在补充在线…';
          if (activeTab === 'pick' && pickView === 'home') drawRows();
        } else {
          $('caption').textContent = '正在查询在线曲库…';
        }
        try {
          const onlineData = await api('/find', { q, page: 0, scope: 'online' }, ctrl ? ctrl.signal : undefined);
          if (id !== seq || closed) return;
          const onlineItems = onlineData.items || [];
          results = mergeUniqueSongs(localItems, onlineItems);
          hasOnline = !!onlineData.hasOnline || onlineItems.length > 0;
          $('caption').textContent = '搜索结果 · ' + results.length;
          $('more').hidden = !(localData.more || onlineData.more);
          if (onlineData.partialNotice) {
            $('searchWarnText').textContent = onlineData.partialNotice;
            $('searchWarn').hidden = false;
          } else {
            $('searchWarn').hidden = true;
          }
          updateScopeUi();
          if (activeTab === 'pick' && pickView === 'home') drawRows();
        } catch (oe) {
          if (id !== seq || closed || (oe && oe.aborted)) return;
          $('caption').textContent = '搜索结果 · ' + results.length;
          if (results.length > 0) {
            $('searchWarnText').textContent = '在线音源响应较慢，已展示本地曲库';
            $('searchWarn').hidden = false;
          } else {
            showRetryBox($('results'), '暂时无法连接在线曲库，请稍后重试', () => find(false, false));
          }
        }
        return;
      }

      const data = await api('/find', { q, page: next, scope }, ctrl ? ctrl.signal : undefined);
      if (id !== seq || closed) return;
      results = append ? mergeUniqueSongs(results, data.items || []) : (data.items || []);
      page = next;
      if (!append && scope === 'all') hasOnline = !!data.hasOnline;
      else if (data.hasOnline) hasOnline = true;
      $('caption').textContent = q ? ('搜索结果 · ' + results.length) : '曲库推荐';
      $('more').hidden = !data.more;
      if (data.partialNotice) {
        $('searchWarnText').textContent = data.partialNotice;
        $('searchWarn').hidden = false;
      } else {
        $('searchWarn').hidden = true;
      }
      updateScopeUi();
      if (activeTab === 'pick' && pickView === 'home') drawRows();
    } catch (e) {
      if (id !== seq || closed || (e && e.aborted)) return;
      // 偶发 429 限流静默重试一次，避免误报「搜索失败」
      if (e && e.status === 429 && !retried429) {
        setTimeout(() => { if (id === seq && !closed) find(append, true); }, 260);
        return;
      }
      if (append) {
        $('caption').textContent = q ? ('搜索结果 · ' + results.length) : '曲库推荐';
        tell('加载更多失败，请稍后重试');
      } else {
        $('caption').textContent = q ? '搜索暂不可用' : '曲库推荐';
        showRetryBox(
          $('results'),
          isWan ? '暂时无法连接大屏搜索，请稍后重试' : '暂时无法连接大屏搜索，请确认在同一局域网',
          () => find(false, false)
        );
      }
    } finally {
      if (searchAbort === ctrl) searchAbort = null;
    }
  }

  async function send(path, body, retry) {
    if (busy || closed || (pending && !retry)) return;
    if (!retry) {
      body.request = Date.now().toString(36) + Math.random().toString(36).slice(2);
      pending = { path, body };
    }
    busy = true;
    drawRows();
    tell(path === '/add' ? '正在加入…' : '正在撤回…');
    try {
      const data = await api(path, body);
      if (closed) return;
      pending = null;
      paint(data);
      const undoId = data.waiting.some(x => x.mine && x.number === data.number) ? data.number : null;
      tell(data.notice, undoId);
    } catch (e) {
      if (!closed) { tell('正在确认，请稍候'); failure(e); }
    } finally {
      busy = false;
      drawRows();
    }
  }

  async function runControl(payload) {
    if (closed) return;
    try {
      const data = await api('/control', payload);
      if (closed) return;
      paint(data);
      if (data.notice) tell(data.notice);
    } catch (e) {
      failure(e);
    }
  }

  async function requestControl() {
    if (closed) return;
    $('rcRequestBtn').disabled = true;
    try {
      const data = await api('/control/request', {});
      if (closed) return;
      paint(data);
      if (data.notice) tell(data.notice);
      schedulePoll(1000);
    } catch (e) {
      failure(e);
    }
  }

  async function releaseControl() {
    if (closed) return;
    try {
      const data = await api('/control/release', {});
      if (closed) return;
      paint(data);
      if (data.notice) tell(data.notice);
    } catch (e) {
      failure(e);
    }
  }

  async function saveNickname() {
    const raw = $('nickInput').value.trim();
    $('nickSheet').hidden = true;
    try {
      const data = await api('/nick', { name: raw });
      if (closed) return;
      paint(data);
      if (data.notice) tell(data.notice);
    } catch (e) {
      failure(e);
    }
  }

  function schedulePoll(ms) {
    clearTimeout(pollTimer);
    if (closed) return;
    const baseWait = isWan ? 3000 : 2500;
    const wait = ms != null ? ms : (!room ? 1200 : room.controlState === 'pending' ? 1200 : baseWait);
    pollTimer = setTimeout(update, wait);
  }

  async function update() {
    if (closed || (room && document.hidden) || pollBusy || busy) {
      schedulePoll();
      return;
    }
    pollBusy = true;
    try {
      if (!session) {
        if (!code) { end('请扫描大屏上的二维码'); return; }
        const joined = await api('/join', { code });
        session = joined.session;
        try { sessionStorage.setItem(storageKey, session); } catch (_) {}
        history.replaceState(null, '', location.pathname);
      }
      const fresh = !room;
      paint(await api('/state'));
      if (fresh) {
        find(false);
        loadPlaylists();
      }
      if (pending) await send(pending.path, pending.body, true);
    } catch (e) {
      failure(e, { soft: true });
    } finally {
      pollBusy = false;
      schedulePoll(netFails === 1 ? 900 : undefined);
    }
  }

  function switchTab(nextTab) {
    if (nextTab === 'pick' && activeTab === 'pick' && pickView !== 'home') {
      setPickView('home');
      return;
    }
    activeTab = nextTab;
    $('app').classList.toggle('is-remote', nextTab === 'remote');
    $('search').hidden = nextTab !== 'pick';
    $('ordered').hidden = nextTab !== 'queue';
    $('remotePane').hidden = nextTab !== 'remote';
    $('now').hidden = !room || nextTab === 'remote';
    $('rank').hidden = nextTab !== 'pick' || !room || !room.waiting.length;
    $('pick').setAttribute('aria-pressed', String(nextTab === 'pick'));
    $('list').setAttribute('aria-pressed', String(nextTab === 'queue'));
    $('remoteTab').setAttribute('aria-pressed', String(nextTab === 'remote'));
    if (room) {
      $('host').textContent = formatHostLabel(room);
    }
    $('notice').hidden = true;
    syncToastPos();
    if (nextTab !== 'remote') drawRows();
    else if (room) paintRemote(room);
    $('scroller').scrollTop = 0;
  }

  function bindScrimDismiss(id) {
    $(id).onclick = e => { if (e.target === $(id)) $(id).hidden = true; };
  }

  $('pick').onclick = () => switchTab('pick');
  $('list').onclick = $('rank').onclick = $('rcQueueJump').onclick = () => switchTab('queue');
  $('remoteTab').onclick = () => switchTab('remote');
  $('now').onclick = () => switchTab('remote');
  $('now').onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); switchTab('remote'); } };

  $('plAllBtn').onclick = () => setPickView('allPlaylists');
  $('plBackHome').onclick = () => setPickView('home');
  $('plBackDetail').onclick = () => setPickView(plBackTarget);
  $('plMore').onclick = () => { if (currentPlaylist) openPlaylist(currentPlaylist, plBackTarget, true); };

  $('rules').onclick = () => { $('sheet').hidden = false; $('ok').focus(); };
  $('ok').onclick = () => { $('sheet').hidden = true; };
  bindScrimDismiss('sheet');

  $('guest').onclick = () => {
    const cur = (room && room.guestName && !room.guestName.startsWith('访客 ')) ? room.guestName : '';
    $('nickInput').value = cur;
    $('nickCounter').textContent = Array.from(cur).length + '/8';
    $('nickSheet').hidden = false;
    $('nickInput').focus();
  };
  $('nickInput').oninput = () => {
    const len = Array.from($('nickInput').value).length;
    $('nickCounter').textContent = Math.min(len, 8) + '/8';
  };
  $('nickInput').onkeydown = e => { if (e.key === 'Enter') saveNickname(); };
  $('nickCancel').onclick = () => { $('nickSheet').hidden = true; };
  $('nickSave').onclick = saveNickname;
  bindScrimDismiss('nickSheet');

  $('clearQueueBtn').onclick = () => { $('clearSheet').hidden = false; };
  $('clearCancel').onclick = () => { $('clearSheet').hidden = true; };
  $('clearConfirm').onclick = () => {
    $('clearSheet').hidden = true;
    runControl({ action: 'clear' });
  };
  bindScrimDismiss('clearSheet');

  $('rcRequestBtn').onclick = requestControl;
  $('rcRelease').onclick = releaseControl;
  $('rcPlay').onclick = async () => {
    if (closed || toggleBusy || !room) return;
    toggleBusy = true;
    const prevPlaying = !!room.playing;
    setPlayBtnState(!prevPlaying);
    try {
      await runControl({ action: 'toggle' });
    } finally {
      toggleBusy = false;
      if (room && !closed) setPlayBtnState(!!room.playing);
    }
  };
  $('rcPrev').onclick = () => runControl({ action: 'prev' });
  $('rcNext').onclick = () => runControl({ action: 'next' });
  $('rcMode').onclick = () => runControl({ action: 'mode' });
  $('rcMute').onclick = () => {
    const currentlyMuted = !!(room && (room.muted || Number(room.volume) === 0));
    runControl({ action: 'volume', mute: !currentlyMuted });
  };

  $('rcSeek').oninput = () => {
    seeking = true;
    localPosMs = Number($('rcSeek').value) || 0;
    $('rcSeekFill').value = localPosMs;
    $('npProg').value = localPosMs;
    $('rcPos').textContent = fmtTime(localPosMs);
  };
  $('rcSeek').onchange = () => {
    const targetMs = Number($('rcSeek').value) || 0;
    seeking = false;
    localPosMs = targetMs;
    lastSyncAt = Date.now();
    $('rcSeekFill').value = targetMs;
    $('npProg').value = targetMs;
    runControl({ action: 'seek', positionMs: targetMs });
  };

  $('rcVol').oninput = () => {
    draggingVol = true;
    const v = Number($('rcVol').value) || 0;
    $('rcVolFill').value = v;
    $('rcVolText').textContent = v + '%';
    setMuteBtnState(v === 0);
    clearTimeout(volTimer);
    volTimer = setTimeout(() => runControl({ action: 'volume', level: v }), 120);
  };
  $('rcVol').onchange = () => {
    draggingVol = false;
    clearTimeout(volTimer);
    const v = Number($('rcVol').value) || 0;
    $('rcVolFill').value = v;
    runControl({ action: 'volume', level: v });
  };

  $('more').onclick = () => find(true);
  $('batch').onclick = () => find(false);
  $('searchWarnRetry').onclick = () => find(false);
  $('again').onclick = () => {
    netFails = 0;
    coverFails.clear();
    $('offline').hidden = true;
    update();
    if (room && activeTab === 'pick' && pickView === 'home') find(false);
    document.querySelectorAll('.art[data-ref]').forEach(node => {
      const ref = node.dataset.ref;
      if (ref && !images.has(ref)) enqueueCover(ref, room?.current?.ref === ref);
    });
  };
  $('clearQ').onclick = () => {
    $('q').value = '';
    scope = 'all';
    hasOnline = false;
    updateScopeUi();
    find(false);
    $('q').focus();
  };
  document.querySelectorAll('.scope-chip').forEach(btn => {
    btn.onclick = () => {
      if (scope === btn.dataset.scope) return;
      scope = btn.dataset.scope;
      updateScopeUi();
      find(false);
    };
  });
  $('q').oncompositionstart = () => { composing = true; };
  $('q').oncompositionend = () => { composing = false; $('q').oninput(); };
  $('q').oninput = () => {
    seq++;
    scope = 'all';
    hasOnline = false;
    $('clearQ').hidden = !$('q').value.trim();
    renderPlaylistRail();
    clearTimeout(searchTimer);
    if (!composing) searchTimer = setTimeout(() => find(false), 360);
  };

  // 本地 1 秒平滑推算进度条（同步顶部浮卡极细进度条与遥控页滑块）
  setInterval(() => {
    if (closed || !room || !room.playing || seeking) return;
    const dur = Math.max(0, Number(room.durationMs) || 0);
    if (dur <= 0) return;
    const elapsed = Math.max(0, Date.now() - lastSyncAt);
    const est = Math.min(dur, localPosMs + elapsed);
    syncProgressUi(Math.floor(est), dur);
  }, 1000);

  if (isWan) {
    $('hint').textContent = '正在通过外网中转连接大屏，请稍候';
  }
  try { if (!code) session = sessionStorage.getItem(storageKey) || ''; } catch (_) {}
  document.addEventListener('visibilitychange', () => { if (!document.hidden) update(); });
  window.addEventListener('online', () => {
    if (closed) return;
    netFails = 0;
    coverFails.clear();
    update();
    scheduleCoverPump(150);
  });
  update();
})();

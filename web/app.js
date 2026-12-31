/* ==========================================================================
   五灵神庙 · 妖魔大逃杀 —— 精绘仙侠人物/妖魔 + 双排行榜 + 房主拨款 + 极速60fps
   ========================================================================== */

(() => {
  'use strict';

  const HERO_ROLES = [
    { idx: 0, name: '青竹剑修', sword: '#7df5c7', asset: '/assets/hero_0.webp' },
    { idx: 1, name: '玄水灵女', sword: '#72d4ff', asset: '/assets/hero_1.webp' },
    { idx: 2, name: '赤焰战修', sword: '#ff9c6e', asset: '/assets/hero_2.webp' },
    { idx: 3, name: '紫微道尊', sword: '#d6a4ff', asset: '/assets/hero_3.webp' },
  ];

  const DEFAULT_NAMES = ['玄墨道友', '青衣剑客', '扶摇散人', '太虚游侠', '栖霞灵修', '星河居士'];

  // 精准对齐 bg_sanctuary.webp 五座八角石台
  const TEMPLE_LAYOUT = [
    { id: 0, cx: 0.286, cy: 0.315, hitR: 0.105, spriteScale: 0.225 },
    { id: 1, cx: 0.500, cy: 0.222, hitR: 0.105, spriteScale: 0.225 },
    { id: 2, cx: 0.714, cy: 0.315, hitR: 0.105, spriteScale: 0.225 },
    { id: 3, cx: 0.220, cy: 0.695, hitR: 0.115, spriteScale: 0.245 },
    { id: 4, cx: 0.780, cy: 0.695, hitR: 0.115, spriteScale: 0.245 },
  ];

  const PLAZA_CENTER = { cx: 0.500, cy: 0.525 };
  const PORTAL_POS = { cx: 0.500, cy: 0.905 };

  // 预加载全量超轻量 WebP 美术资产
  const artAssets = {
    bg: new Image(),
    demonSprite: new Image(),
    temples: [new Image(), new Image(), new Image(), new Image(), new Image()],
    heroes: [new Image(), new Image(), new Image(), new Image()],
  };
  artAssets.bg.src = '/assets/bg_sanctuary.webp';
  artAssets.demonSprite.src = '/assets/demon_sprite.webp';
  ['/assets/temple_gold.webp', '/assets/temple_wood.webp', '/assets/temple_water.webp', '/assets/temple_fire.webp', '/assets/temple_earth.webp'].forEach((u, i) => {
    artAssets.temples[i].src = u;
  });
  HERO_ROLES.forEach((h, i) => {
    artAssets.heroes[i].src = h.asset;
  });

  const AUTH_TOKEN_KEY = 'wuling_auth_token';
  const GUEST_TOKEN_KEY = 'wuling_guest_token';

  const identity = {
    pid: '',
    token: localStorage.getItem(AUTH_TOKEN_KEY) || '',
    username: null,
    isGuest: false,
    nick: '载入中',
    avatar: 0,
  };
  let regSelectedAvatar = 0;

  function applyAccountObj(acc, token) {
    if (token) {
      identity.token = token;
      localStorage.setItem(AUTH_TOKEN_KEY, token);
      if (acc.is_guest) localStorage.setItem(GUEST_TOKEN_KEY, token);
    }
    identity.pid = acc.account_id;
    identity.username = acc.username || null;
    identity.isGuest = Boolean(acc.is_guest);
    identity.nick = acc.nickname;
    identity.avatar = (acc.avatar_idx || 0) % HERO_ROLES.length;
    $('myNickname').textContent = identity.nick;
    $('myAvatarImg').src = HERO_ROLES[identity.avatar].asset;
    $('myBalance').textContent = acc.balance;
    refreshAccountModalStatus();
  }

  function refreshAccountModalStatus() {
    const card = $('accountStatusCard');
    const txt = $('accountStatusText');
    const bindBox = $('guestBindBox');
    if (!card || !txt || !bindBox) return;
    if (identity.isGuest) {
      card.className = 'account-status-card guest';
      txt.textContent = `当前为游客身份（已在本设备保存资产）。绑定正式账号后，换手机/电脑登录也能保留全部星穹石！`;
      bindBox.classList.remove('hidden');
    } else if (identity.username) {
      card.className = 'account-status-card';
      txt.textContent = `✓ 已登录正式账号「${identity.username}」· 星穹石与胜率战绩自动云端保存`;
      bindBox.classList.add('hidden');
    }
  }

  async function apiPost(url, body) {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return resp.json();
  }

  async function bootstrapAuth() {
    if (identity.token) {
      try {
        const resp = await fetch(`/api/auth/me?token=${encodeURIComponent(identity.token)}`);
        const data = await resp.json();
        if (data.ok && data.account) {
          applyAccountObj(data.account, identity.token);
          closeModal('authModal');
          connectWS();
          return;
        }
      } catch {
        // 网络抖动时保留 token，等手动重连或重新弹出登录框
      }
      localStorage.removeItem(AUTH_TOKEN_KEY);
      identity.token = '';
    }
    openModal('authModal');
  }
  const urlParams = new URLSearchParams(window.location.search);
  let targetRoomCode = (urlParams.get('room') || '8888').trim();

  // 运行态
  let ws = null;
  let reconnectTimer = null;
  let serverState = null;
  let stateReceivedAt = performance.now();
  let selectedChip = 50;
  let activeBoardMode = 'profit'; // 'profit' | 'winrate'
  let showEV = true;
  let soundEnabled = true;
  let hoveredTemple = -1;
  let publicInviteUrl = null;
  let lanUrls = [];
  let lastPhaseKey = '';
  let lastCountdownSec = -1;
  let bossCutInUntil = 0;

  // 轻量化特效对象池
  const visualActors = new Map();
  const floatingEmotes = [];
  const rewardParticles = [];
  const demonTrail = [];
  const swordSparks = [];
  const shockwaves = [];
  const fireflies = Array.from({ length: 18 }, () => ({
    x: Math.random(),
    y: Math.random(),
    r: 1.4 + Math.random() * 1.8,
    vx: (Math.random() - 0.5) * 0.01,
    vy: -0.005 - Math.random() * 0.01,
    phase: Math.random() * Math.PI * 2,
    gold: Math.random() > 0.35,
  }));

  let screenShake = 0;
  let strikeFlash = 0;
  let bloodMoonAlpha = 0;
  let lightningBolts = [];
  let demonVisual = { x: PORTAL_POS.cx, y: PORTAL_POS.cy, scale: 0, alpha: 0 };

  const $ = (id) => document.getElementById(id);
  const canvas = $('arenaCanvas');
  const ctx = canvas.getContext('2d', { alpha: false });

  // ==================== 音效 ====================
  let audioCtx = null;
  function getAudio() {
    if (!soundEnabled) return null;
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) audioCtx = new AC();
    }
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  }

  function playTone(freq, duration = 0.14, type = 'sine', gainVal = 0.08, slideTo = null) {
    const ac = getAudio();
    if (!ac) return;
    const now = ac.currentTime;
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, now + duration);
    gain.gain.setValueAtTime(gainVal, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + duration);
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start(now);
    osc.stop(now + duration);
  }

  const SFX = {
    swoosh() { playTone(460, 0.11, 'triangle', 0.07, 800); },
    tick(urgent) { playTone(urgent ? 300 : 190, 0.08, 'sine', urgent ? 0.11 : 0.05, 110); },
    lock() {
      playTone(170, 0.3, 'sawtooth', 0.08, 88);
      setTimeout(() => playTone(392, 0.24, 'triangle', 0.08, 293.66), 80);
    },
    bossAppear() { playTone(110, 0.5, 'sawtooth', 0.11, 56); },
    strike() {
      playTone(145, 0.52, 'sawtooth', 0.15, 38);
      setTimeout(() => playTone(82, 0.44, 'square', 0.11, 32), 60);
    },
    coin() {
      playTone(659.25, 0.12, 'triangle', 0.08);
      setTimeout(() => playTone(987.77, 0.18, 'triangle', 0.08), 80);
    },
    win() {
      [523.25, 659.25, 783.99, 1046.5].forEach((f, idx) => {
        setTimeout(() => playTone(f, 0.2, 'triangle', 0.08), idx * 70);
      });
    },
    lose() {
      [330, 293.66, 220].forEach((f, idx) => {
        setTimeout(() => playTone(f, 0.22, 'sawtooth', 0.06), idx * 100);
      });
    },
  };

  // ==================== 工具 ====================
  function toast(message, level = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${level}`;
    el.textContent = message;
    $('toastContainer').appendChild(el);
    setTimeout(() => el.remove(), 2700);
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getMyPlayer() {
    if (!serverState) return null;
    return serverState.players.find((p) => p.id === identity.pid) || null;
  }

  function computeStakeAmount() {
    const me = getMyPlayer();
    const avail = me ? me.balance + me.bet : 2000;
    if (selectedChip === 'all') return Math.max(10, avail);
    if (selectedChip === 'half') return Math.max(10, Math.floor(avail / 2));
    return Math.min(avail, Number(selectedChip) || 50);
  }

  function getCurrentRemainingMs() {
    if (!serverState) return 0;
    return Math.max(0, serverState.round.remaining_ms - (performance.now() - stateReceivedAt));
  }

  function sendWS(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  function getBestShareUrl() {
    const code = serverState ? serverState.room.code : targetRoomCode;
    // 若已部署在正式云端 HTTPS 域名（如 Render / Zeabur / 自有域名），直接以当前公网域名为首选邀请地址
    if (window.location.protocol === 'https:') {
      return `${window.location.origin}/?room=${encodeURIComponent(code)}`;
    }
    if (publicInviteUrl) return publicInviteUrl;
    if (serverState && serverState.public_url) {
      return `${serverState.public_url}/?room=${encodeURIComponent(code)}`;
    }
    return window.location.href;
  }

  // ==================== WebSocket ====================
  function connectWS() {
    if (!identity.token) {
      openModal('authModal');
      return;
    }
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      try { ws.close(); } catch {}
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${window.location.host}/ws`);

    ws.onopen = () => {
      $('connDot').className = 'status-dot online';
      sendWS({
        type: 'join',
        room_code: targetRoomCode,
        auth_token: identity.token,
      });
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      handleServerMessage(msg);
    };

    ws.onclose = () => {
      $('connDot').className = 'status-dot offline';
      if (!identity.token) return;
      $('netModeBadge').textContent = '重连中';
      reconnectTimer = setTimeout(connectWS, 1800);
    };
    ws.onerror = () => { $('connDot').className = 'status-dot offline'; };
  }

  function handleServerMessage(msg) {
    if (msg.type === 'auth_required') {
      localStorage.removeItem(AUTH_TOKEN_KEY);
      identity.token = '';
      toast(msg.message || '请先登录账号', 'warn');
      openModal('authModal');
      return;
    }

    if (msg.type === 'welcome') {
      if (msg.account) applyAccountObj(msg.account, identity.token);
      else identity.pid = msg.player_id;
      targetRoomCode = msg.room_code;
      publicInviteUrl = msg.public_url || null;
      lanUrls = msg.lan_urls || [];
      window.history.replaceState({}, '', `${window.location.pathname}?room=${encodeURIComponent(msg.room_code)}`);
      renderInviteInfo();
      return;
    }

    if (msg.type === 'error') {
      toast(msg.message || '操作失败', 'error');
      if (targetRoomCode !== '8888') {
        targetRoomCode = '8888';
        sendWS({ type: 'join', room_code: '8888', auth_token: identity.token });
      }
      return;
    }

    if (msg.type === 'toast') {
      toast(msg.message, msg.level || 'info');
      if (msg.message && msg.message.includes('拨款')) SFX.coin();
      return;
    }

    if (msg.type === 'fund_request_alert') {
      SFX.coin();
      toast(`🔔 「${msg.nickname}」向你申请拨款 ${msg.amount} 星穹石！`, 'warn');
      return;
    }

    if (msg.type === 'rooms_list') {
      renderRoomsList(msg.rooms || []);
      return;
    }

    if (msg.type === 'chat' && msg.entry) {
      if (serverState) {
        serverState.chat.push(msg.entry);
        renderChat(serverState.chat);
      }
      return;
    }

    if (msg.type === 'emote') {
      floatingEmotes.push({
        playerId: msg.player_id,
        text: msg.text,
        createdAt: performance.now(),
        duration: 2300,
      });
      return;
    }

    if (msg.type === 'state') {
      onNewServerState(msg);
    }
  }

  function onNewServerState(nextState) {
    const prevPhaseKey = lastPhaseKey;
    serverState = nextState;
    stateReceivedAt = performance.now();

    if (nextState.public_url) {
      publicInviteUrl = `${nextState.public_url}/?room=${encodeURIComponent(nextState.room.code)}`;
    }

    const phaseKey = `${nextState.room.code}:${nextState.round.num}:${nextState.round.phase}`;
    if (phaseKey !== prevPhaseKey) {
      lastPhaseKey = phaseKey;
      onPhaseChanged(nextState);
    }

    syncVisualActors(nextState.players);
    renderUI(nextState);
  }

  function spawnLightning(tx, ty) {
    lightningBolts = [];
    for (let b = 0; b < 3; b++) {
      const pts = [{ x: tx + (Math.random() - 0.5) * 0.14, y: 0 }];
      for (let i = 1; i < 8; i++) {
        const f = i / 8;
        pts.push({ x: pts[0].x + (tx - pts[0].x) * f + (Math.random() - 0.5) * 0.05, y: ty * f });
      }
      pts.push({ x: tx, y: ty });
      lightningBolts.push({ pts, life: 1.0 });
    }
  }

  function onPhaseChanged(st) {
    const phase = st.round.phase;
    if (phase === 'betting') {
      strikeFlash = 0;
      demonTrail.length = 0;
      rewardParticles.length = 0;
      shockwaves.length = 0;
      lightningBolts = [];
      demonVisual = { x: PORTAL_POS.cx, y: PORTAL_POS.cy, scale: 0, alpha: 0 };
    } else if (phase === 'locking') {
      SFX.lock();
      TEMPLE_LAYOUT.forEach((box) => {
        shockwaves.push({ x: box.cx, y: box.cy, r: 0.02, maxR: 0.12, color: '#f4c96b', life: 1.0 });
      });
    } else if (phase === 'patrol') {
      demonTrail.length = 0;
      bossCutInUntil = performance.now() + 1350;
      SFX.bossAppear();
    } else if (phase === 'result') {
      screenShake = 16;
      strikeFlash = 1.0;
      SFX.strike();
      const targetBox = TEMPLE_LAYOUT[st.round.demon_target];
      if (targetBox) {
        spawnLightning(targetBox.cx, targetBox.cy);
        shockwaves.push({ x: targetBox.cx, y: targetBox.cy, r: 0.02, maxR: 0.22, color: '#ff4b3a', life: 1.0 });
      }
      spawnRewardParticles(st);

      const res = st.last_result;
      const myOut = res && res.outcomes ? res.outcomes[identity.pid] : null;
      if (myOut) {
        setTimeout(() => { if (myOut.survived) SFX.win(); else SFX.lose(); }, 300);
      }
    }
  }

  function spawnRewardParticles(st) {
    const res = st.last_result;
    if (!res || res.distributable <= 0) return;
    const src = TEMPLE_LAYOUT[res.target];
    if (!src) return;
    const survivors = TEMPLE_LAYOUT.filter((t, i) => i !== res.target && st.temples[i].pool > 0);
    survivors.forEach((dst) => {
      for (let k = 0; k < 10; k++) {
        rewardParticles.push({
          x: src.cx + (Math.random() - 0.5) * 0.04,
          y: src.cy + (Math.random() - 0.5) * 0.04,
          tx: dst.cx + (Math.random() - 0.5) * 0.05,
          ty: dst.cy + (Math.random() - 0.5) * 0.05,
          progress: -k * 0.045,
          speed: 1.0 + Math.random() * 0.35,
          color: k % 2 === 0 ? '#ffe07d' : '#6ef5c2',
        });
      }
    });
  }

  // ==================== 角色坐标计算 ====================
  function getActorTargetPos(player) {
    const s = player.slot_seed || 0.5;
    const angle = s * Math.PI * 2;
    const ring = 0.52 + ((s * 5.31) % 1) * 0.44;

    if (player.temple_id !== null && player.temple_id !== undefined && TEMPLE_LAYOUT[player.temple_id]) {
      const box = TEMPLE_LAYOUT[player.temple_id];
      const arcAngle = Math.PI * 0.12 + s * Math.PI * 0.76;
      return {
        tx: box.cx + Math.cos(arcAngle) * 0.078 * ring,
        ty: box.cy + 0.050 + Math.sin(arcAngle) * 0.046 * ring,
      };
    }
    return {
      tx: PLAZA_CENTER.cx + Math.cos(angle * 1.7) * 0.088 * ring,
      ty: PLAZA_CENTER.cy + Math.sin(angle * 1.7) * 0.054 * ring,
    };
  }

  function syncVisualActors(players) {
    const aliveIds = new Set();
    players.forEach((p) => {
      aliveIds.add(p.id);
      const { tx, ty } = getActorTargetPos(p);
      let actor = visualActors.get(p.id);
      if (!actor) {
        actor = {
          x: PLAZA_CENTER.cx + (Math.random() - 0.5) * 0.08,
          y: PLAZA_CENTER.cy + (Math.random() - 0.5) * 0.05,
          tx,
          ty,
          bobOffset: Math.random() * Math.PI * 2,
          data: p,
        };
        visualActors.set(p.id, actor);
      } else {
        actor.tx = tx;
        actor.ty = ty;
        actor.data = p;
      }
    });
    for (const id of visualActors.keys()) {
      if (!aliveIds.has(id)) visualActors.delete(id);
    }
  }

  // ==================== UI 渲染 ====================
  function renderUI(st) {
    const me = getMyPlayer();
    const isHost = st.room.host_id === identity.pid;

    const isPublicOnline = Boolean(st.public_url) || window.location.protocol === 'https:';
    const netBadge = $('netModeBadge');
    netBadge.textContent = isPublicOnline ? '公网直连' : '联机在线';
    netBadge.className = `badge-net${isPublicOnline ? ' public' : ''}`;

    $('roomTitle').textContent = st.room.name;
    $('roomCodeBadge').textContent = `房号 ${st.room.code}`;
    $('onlineCount').textContent = `全服 ${st.global_online || st.room.real_online} 人 · 本房 ${st.room.real_online} 真人 / ${st.room.bot_count} 灵偶`;

    const myHeroIdx = (me ? me.avatar_idx : identity.avatar) % HERO_ROLES.length;
    $('myNickname').textContent = me ? me.nickname : identity.nick;
    $('myAvatarImg').src = HERO_ROLES[myHeroIdx].asset;
    $('myBalance').textContent = me ? me.balance : 0;
    $('myHostTag').classList.toggle('hidden', !isHost);

    const streak = me ? me.win_streak : 0;
    $('myStreakTag').classList.toggle('hidden', streak < 2);
    if (streak >= 2) $('myStreakTag').textContent = `🔥 ${streak}连胜`;

    // 好友没币时显示「找房主拨款」，房主余额不足时显示「房主自充」
    const totalAsset = me ? me.balance + me.bet : 2000;
    $('btnRequestFunds').classList.toggle('hidden', isHost || totalAsset >= 300);
    $('btnHostTopUp').classList.toggle('hidden', !isHost || totalAsset >= 300);
    $('btnEarlyLock').classList.toggle('hidden', !(isHost && st.round.phase === 'betting'));

    // 房主顶部待批拨款提醒栏
    const reqs = st.fund_requests || [];
    const reqBadge = $('fundReqBadge');
    reqBadge.textContent = String(reqs.length);
    reqBadge.classList.toggle('hidden', !(isHost && reqs.length > 0));
    renderHostFundAlertBar(st, isHost, reqs);
    renderFundManagement(st, isHost, reqs);

    // 房主规则滑块
    $('hostSettingTip').textContent = isHost ? '你是房主（可修改）' : '仅房主可调';
    ['setBettingSec', 'setBotCount', 'setFeeRate', 'setEmptyBounty', 'btnApplySettings'].forEach((id) => {
      $(id).disabled = !isHost;
    });
    if (document.activeElement !== $('setBettingSec')) {
      $('setBettingSec').value = st.room.betting_sec;
      $('valBettingSec').textContent = st.room.betting_sec;
    }
    if (document.activeElement !== $('setBotCount')) {
      $('setBotCount').value = st.room.bot_count;
      $('valBotCount').textContent = st.room.bot_count;
    }
    const feePct = Math.round(st.room.fee_rate * 100);
    if (document.activeElement !== $('setFeeRate')) {
      $('setFeeRate').value = feePct;
      $('valFeeRate').textContent = `${feePct}%`;
    }
    const bountyPct = Math.round((st.room.empty_bounty_rate ?? 0.2) * 100);
    if (document.activeElement !== $('setEmptyBounty')) {
      $('setEmptyBounty').value = bountyPct;
      $('valEmptyBounty').textContent = `${bountyPct}%`;
    }

    $('roundLabel').textContent = `第 ${st.round.num} 局`;
    const phaseMeta = {
      betting: { text: '备战支援', cls: 'phase-betting', desc: '点击五座神庙任意建筑御剑支援，倒计时结束前可随时极限换房' },
      locking: { text: '封阵锁门', cls: 'phase-locking', desc: '五灵封印已落锁，禁止换房，静待妖魔降临！' },
      patrol: { text: '妖魔巡视', cls: 'phase-patrol', desc: '血月降临！妖魔尊主正环伺五灵神庙，即将破阵攻伐其中一座...' },
      result: { text: '战果结算', cls: 'phase-result', desc: '成功守卫神庙的道友已按比例获得瓜分或镇魔赏金' },
      idle: { text: '静候开局', cls: 'phase-betting', desc: '正在开启新一轮守卫战' },
    }[st.round.phase] || { text: st.round.phase, cls: 'phase-betting', desc: '' };

    const badge = $('phaseBadge');
    badge.textContent = phaseMeta.text;
    badge.className = `phase-badge ${phaseMeta.cls}`;
    $('phaseDesc').textContent = phaseMeta.desc;

    const shortHash = st.round.commit_hash ? `${st.round.commit_hash.slice(0, 8)}...${st.round.commit_hash.slice(-6)}` : '等待开局';
    $('commitHashShort').textContent = `真随机指纹: ${shortHash}`;
    $('totalPoolNum').textContent = st.temples.reduce((acc, t) => acc + t.pool, 0);

    if (me && me.bet > 0 && me.temple_id !== null) {
      $('myCurrentBetHint').textContent = `已驻守【${st.temples[me.temple_id]?.name || ''}】 · 投入 ${me.bet} 星穹石`;
    } else {
      $('myCurrentBetHint').textContent = '当前在八卦广场（点击神庙即御剑支援）';
    }

    renderInviteInfo();
    renderResultOverlay(st, me);
    renderTempleQuickBar(st, me);
    renderHistory(st);
    renderLeaderboard(st);
    renderChat(st.chat);
  }

  function renderHostFundAlertBar(st, isHost, reqs) {
    const bar = $('hostFundAlertBar');
    if (!isHost || !reqs.length) {
      bar.classList.add('hidden');
      return;
    }
    const req = reqs[0];
    bar.classList.remove('hidden');
    bar.innerHTML = `
      <div>🔔 好友 <strong>「${escapeHtml(req.nickname)}」</strong> 星穹石不足（剩余 ${req.balance}），正向你申请拨款 <strong>${req.amount} 星穹石</strong>${reqs.length > 1 ? `（另有 ${reqs.length - 1} 人等待）` : ''}</div>
      <div class="fund-alert-actions">
        <button class="btn btn-gold btn-sm" data-grant-id="${escapeHtml(req.player_id)}" data-grant-amt="${req.amount}">一键拨款 +${req.amount}</button>
        <button class="btn btn-emerald btn-sm" data-grant-id="${escapeHtml(req.player_id)}" data-grant-amt="2000">豪爽 +2000</button>
        <button class="btn btn-glass btn-sm" data-dismiss-id="${escapeHtml(req.player_id)}">忽略</button>
      </div>
    `;
    bar.querySelectorAll('[data-grant-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        sendWS({ type: 'grant_funds', target_id: btn.dataset.grantId, amount: parseInt(btn.dataset.grantAmt, 10) });
      });
    });
    bar.querySelectorAll('[data-dismiss-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        sendWS({ type: 'dismiss_fund_request', target_id: btn.dataset.dismissId });
      });
    });
  }

  function renderFundManagement(st, isHost, reqs) {
    $('bankerRoleBadge').textContent = isHost ? '你是房主（可随时拨款）' : '找房主申请拨款';
    $('guestFundRequestBox').classList.toggle('hidden', isHost);

    const list = $('hostGrantList');
    list.innerHTML = '';
    if (!isHost) return;

    const reqMap = new Map(reqs.map((r) => [r.player_id, r]));
    const humans = st.online_humans || [];
    if (!humans.length) {
      list.innerHTML = '<div class="empty-tip">暂无在线真人成员</div>';
      return;
    }

    humans.forEach((h) => {
      const pending = reqMap.get(h.id);
      const row = document.createElement('div');
      row.className = `grant-row${pending ? ' pending' : ''}`;
      const isMe = h.id === identity.pid;
      row.innerHTML = `
        <div class="grant-top">
          <div class="grant-user">
            <img class="board-hero-mini" src="${HERO_ROLES[h.avatar_idx % HERO_ROLES.length].asset}" alt="" />
            <span>${escapeHtml(h.nickname)}${isMe ? '（我）' : ''}</span>
            ${pending ? `<span class="grant-req-tag">求拨 +${pending.amount}</span>` : ''}
          </div>
          <span style="color:#ffe094;font-weight:700;">✦ ${h.balance}</span>
        </div>
        <div class="grant-btns">
          <button class="btn btn-emerald btn-xs" data-amt="500">+500</button>
          <button class="btn btn-gold btn-xs" data-amt="1000">+1000</button>
          <button class="btn btn-gold btn-xs" data-amt="2000">+2000</button>
          <button class="btn btn-glass btn-xs" data-custom="1">自定义</button>
        </div>
      `;
      row.querySelectorAll('[data-amt]').forEach((btn) => {
        btn.addEventListener('click', () => {
          sendWS({ type: 'grant_funds', target_id: h.id, amount: parseInt(btn.dataset.amt, 10) });
        });
      });
      row.querySelector('[data-custom]').addEventListener('click', () => {
        const raw = window.prompt(`请输入要向「${h.nickname}」拨款的星穹石数量（1 ~ 100000）：`, pending ? String(pending.amount) : '1000');
        const val = parseInt(raw || '', 10);
        if (val > 0) sendWS({ type: 'grant_funds', target_id: h.id, amount: val });
      });
      list.appendChild(row);
    });
  }

  function renderInviteInfo() {
    if (serverState) {
      $('inviteRoomCode').textContent = serverState.room.code;
      $('inviteRoomName').textContent = serverState.room.name;
    }
    const shareUrl = getBestShareUrl();
    $('publicInviteInput').value = shareUrl;
    const isCloudHttps = window.location.protocol === 'https:' && !window.location.hostname.endsWith('.trycloudflare.com');
    const isPub = shareUrl.startsWith('https://') || Boolean(publicInviteUrl);
    $('inviteNetStatus').textContent = isCloudHttps
      ? '✓ 云端 24 小时永久公网服：任意好友手机/电脑随时点开即玩！'
      : isPub
      ? '✓ 公网加密通道已就绪：全国异地好友、手机 4G/5G 点开即刻同房开黑！'
      : '当前为本地直连模式，部署至 Render/Zeabur 或运行 start-online.bat 即可公网联机';

    // 云端 HTTPS 托管环境下隐藏容器内网 IP 备用地址，避免干扰好友
    const lanBox = $('lanFallbackBox');
    if (lanBox) lanBox.classList.toggle('hidden', window.location.protocol === 'https:');

    const box = $('lanUrlsList');
    box.innerHTML = '';
    const list = lanUrls.length ? lanUrls : [window.location.href];
    list.forEach((u) => {
      const row = document.createElement('div');
      row.className = 'lan-url-row';
      row.innerHTML = `<span>${escapeHtml(u)}</span>`;
      const btn = document.createElement('button');
      btn.className = 'btn btn-glass btn-sm';
      btn.textContent = '复制';
      btn.addEventListener('click', () => copyText(u, '备用地址已复制'));
      row.appendChild(btn);
      box.appendChild(row);
    });
  }

  function renderResultOverlay(st, me) {
    const overlay = $('resultOverlay');
    if (st.round.phase !== 'result' || !st.last_result) {
      overlay.classList.add('hidden');
      return;
    }
    overlay.classList.remove('hidden');
    const res = st.last_result;
    const myOut = res.outcomes ? res.outcomes[identity.pid] : null;

    $('resultHeadline').textContent = `妖魔攻破了【${res.target_name}】！`;
    $('resFailedPool').textContent = `${res.failed_pool}`;
    $('resDistLabel').textContent = res.bounty_triggered ? '镇魔赏金池' : '幸存瓜分池';
    $('resDistPool').textContent = `${res.distributable}`;

    const badge = $('resultBadge');
    const netEl = $('resMyNet');
    if (!myOut) {
      badge.textContent = '本局观战';
      badge.className = 'result-badge spectate';
      netEl.textContent = '0';
      netEl.style.color = '#b9c5bc';
      $('resDetailText').textContent = res.bounty_triggered
        ? `妖魔扑空！${res.survivor_count} 位守卫者获得 +${res.bounty_rate_pct}% 空房镇魔赏金。`
        : `共 ${res.failed_count} 人失守，${res.survivor_count} 人成功守卫并瓜分奖池（抽水 ${res.fee_amount}）。`;
    } else if (myOut.survived) {
      badge.textContent = '守卫成功！';
      badge.className = 'result-badge win';
      netEl.textContent = `+${myOut.net}`;
      netEl.style.color = '#6df0bc';
      if (res.bounty_triggered) {
        $('resDetailText').textContent = `妖魔攻破了无人驻守的【${res.target_name}】，触发空房镇魔赏金（+${res.bounty_rate_pct}%），本金返还并额外获赏 +${myOut.net} 星穹石！`;
      } else if (myOut.net > 0) {
        $('resDetailText').textContent = `本金 ${myOut.bet} 完好返还，按投入比例额外瓜分失守者奖池 +${myOut.net} 星穹石！`;
      } else {
        $('resDetailText').textContent = `无人驻守【${res.target_name}】（当前空房赏金为 0%），本金 ${myOut.bet} 全额返还。`;
      }
    } else {
      badge.textContent = '建筑失守';
      badge.className = 'result-badge lose';
      netEl.textContent = `${myOut.net}`;
      netEl.style.color = '#ff7d70';
      $('resDetailText').textContent = `你支援的【${res.target_name}】遭妖魔突袭，损失 ${myOut.bet} 星穹石！${me && me.balance < 50 ? '星穹石告急可找房主申请拨款。' : '下局再战！'}`;
    }
  }

  function renderTempleQuickBar(st, me) {
    const bar = $('templeQuickBar');
    bar.innerHTML = '';
    st.temples.forEach((t, idx) => {
      const isSelected = me && me.temple_id === t.id && me.bet > 0;
      const isBreached = st.round.phase === 'result' && st.round.demon_target === t.id;
      const btn = document.createElement('button');
      btn.className = `temple-btn${isSelected ? ' selected' : ''}${isBreached ? ' breached' : ''}`;
      let evHtml = '';
      if (showEV && t.ev_pct !== null) {
        const cls = t.ev_pct >= 0 ? 'pos' : 'neg';
        const sign = t.ev_pct >= 0 ? '+' : '';
        evHtml = `<div class="temple-ev ${cls}">期望 ${sign}${t.ev_pct}%</div>`;
      }
      btn.innerHTML = `
        <img class="temple-thumb" src="${t.asset}" alt="${t.name}" />
        <div class="temple-btn-body">
          <div class="temple-btn-top">
            <span>${idx + 1}. ${t.name}</span>
            <span class="temple-elem-tag" style="background:${t.color}">${t.element}</span>
          </div>
          <div class="temple-btn-meta">
            <span>${t.count}人</span>
            <strong>✦ ${t.pool}</strong>
          </div>
          ${evHtml}
        </div>
      `;
      btn.addEventListener('click', () => chooseTemple(t.id));
      bar.appendChild(btn);
    });
  }

  function renderHistory(st) {
    const hist = st.history || [];
    $('historyCount').textContent = `(近 ${hist.length} 局)`;
    const counts = [0, 0, 0, 0, 0];
    hist.forEach((h) => { if (h.target >= 0 && h.target < 5) counts[h.target]++; });
    const maxC = Math.max(1, ...counts);

    const bars = $('freqBars');
    bars.innerHTML = '';
    st.temples.forEach((t, i) => {
      const pct = hist.length ? Math.round((counts[i] / hist.length) * 100) : 0;
      const col = document.createElement('div');
      col.className = 'freq-col';
      col.innerHTML = `
        <div class="freq-col-name" style="color:${t.color}">${t.element}灵</div>
        <div class="freq-bar-bg"><div class="freq-bar-fill" style="width:${(counts[i] / maxC) * 100}%;background:${t.color}"></div></div>
        <div class="freq-col-val">${counts[i]}次 ${pct}%</div>
      `;
      bars.appendChild(col);
    });

    const beads = $('historyBeads');
    beads.innerHTML = '';
    if (!hist.length) {
      beads.innerHTML = '<span class="empty-tip">暂无历史战报，首局结算后自动记录</span>';
      return;
    }
    hist.forEach((h) => {
      const t = st.temples[h.target];
      const b = document.createElement('span');
      b.className = 'bead';
      b.style.background = t.color;
      b.textContent = t.element;
      b.title = `第 ${h.round_num} 局：妖魔攻破【${h.target_name}】| 点击核验真随机`;
      b.addEventListener('click', () => openFairModalWithRecord(h));
      beads.appendChild(b);
    });
  }

  function renderLeaderboard(st) {
    const box = $('boardList');
    box.innerHTML = '';
    const rows = activeBoardMode === 'winrate' ? (st.leaderboard_winrate || []) : (st.leaderboard_profit || []);
    if (!rows.length) {
      box.innerHTML = '<div class="empty-tip">暂无排行数据</div>';
      return;
    }

    rows.forEach((p, idx) => {
      const row = document.createElement('div');
      const isMe = p.id === identity.pid;
      const isHost = p.id === st.room.host_id;
      const hero = HERO_ROLES[p.avatar_idx % HERO_ROLES.length];
      row.className = `board-row${isMe ? ' me' : ''}`;

      let rightHtml = '';
      if (activeBoardMode === 'winrate') {
        const rateTxt = p.rounds_played > 0 ? `${p.win_rate.toFixed(1)}%` : '--';
        rightHtml = `
          <div class="board-primary gold">胜率 ${rateTxt}</div>
          <div class="board-sub">${p.wins}胜 / ${p.rounds_played}局 ${p.win_streak >= 2 ? `· 🔥${p.win_streak}连胜` : ''}</div>
        `;
      } else {
        const sign = p.total_profit >= 0 ? '+' : '';
        const cls = p.total_profit >= 0 ? 'pos' : 'neg';
        rightHtml = `
          <div class="board-primary ${cls}">盈利 ${sign}${p.total_profit}</div>
          <div class="board-sub">余额 ✦${p.balance} · ${p.rounds_played}局</div>
        `;
      }

      row.innerHTML = `
        <div class="board-left">
          <span class="board-rank">${idx + 1}</span>
          <img class="board-hero-mini" src="${hero.asset}" alt="" />
          <span class="board-name">${escapeHtml(p.nickname)}</span>
          ${isHost ? '<span class="tag-host">房主</span>' : ''}
          ${p.is_bot ? '<span class="bot-tag">灵偶</span>' : ''}
        </div>
        <div class="board-right">${rightHtml}</div>
      `;
      box.appendChild(row);
    });
  }

  let lastChatLen = 0;
  function renderChat(entries) {
    const list = $('chatList');
    const shouldStickBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    if (entries.length === lastChatLen && list.children.length > 0) return;
    lastChatLen = entries.length;
    list.innerHTML = '';
    entries.forEach((e) => {
      const div = document.createElement('div');
      div.className = `chat-item${e.is_system ? ' system' : ''}`;
      if (e.is_system) div.textContent = `【${e.nickname}】${e.text}`;
      else div.innerHTML = `<span class="chat-nick">${escapeHtml(e.nickname)}：</span>${escapeHtml(e.text)}`;
      list.appendChild(div);
    });
    if (shouldStickBottom) list.scrollTop = list.scrollHeight;
  }

  function renderRoomsList(rooms) {
    const box = $('roomsListBox');
    box.innerHTML = '';
    if (!rooms.length) {
      box.innerHTML = '<div class="empty-tip">暂无其他房间</div>';
      return;
    }
    rooms.forEach((r) => {
      const item = document.createElement('div');
      item.className = 'room-item';
      const isCurrent = serverState && serverState.room.code === r.code;
      item.innerHTML = `
        <div>
          <div class="room-item-title">${escapeHtml(r.name)} <span class="badge-code">#${r.code}</span></div>
          <div class="room-item-sub">在线真人 ${r.real_online} · 灵偶 ${r.bot_count} · 倒计时 ${r.betting_sec}s · 抽水 ${Math.round(r.fee_rate * 100)}%</div>
        </div>
      `;
      const btn = document.createElement('button');
      btn.className = isCurrent ? 'btn btn-glass btn-sm' : 'btn btn-emerald btn-sm';
      btn.textContent = isCurrent ? '当前房间' : '进入';
      btn.disabled = isCurrent;
      btn.addEventListener('click', () => { joinRoom(r.code); closeModal('roomModal'); });
      item.appendChild(btn);
      box.appendChild(item);
    });
  }

  // ==================== 交互 ====================
  function chooseTemple(templeId) {
    if (!serverState) return;
    if (serverState.round.phase !== 'betting') {
      toast('阵门已锁，等待下局开始再选建筑！', 'warn');
      return;
    }
    const amt = computeStakeAmount();
    if (amt <= 0) {
      const isHost = serverState.room.host_id === identity.pid;
      toast(isHost ? '星穹石不足，请点击右上角「房主自充」补充！' : '星穹石不足，请点击右上角「找房主拨款」！', 'warn');
      return;
    }
    SFX.swoosh();
    const box = TEMPLE_LAYOUT[templeId];
    if (box) shockwaves.push({ x: box.cx, y: box.cy + 0.03, r: 0.015, maxR: 0.11, color: '#ffe094', life: 1.0 });
    sendWS({ type: 'place_bet', temple_id: templeId, amount: amt });
  }

  function joinRoom(code) {
    const clean = String(code || '').trim();
    if (!clean) return;
    lastChatLen = 0;
    targetRoomCode = clean;
    sendWS({ type: 'join', room_code: clean, auth_token: identity.token });
  }

  async function copyText(text, successMsg) {
    try {
      await navigator.clipboard.writeText(text);
      toast(successMsg, 'success');
    } catch {
      window.prompt('请复制以下联机链接：', text);
    }
  }

  function openModal(id) { $(id).classList.remove('hidden'); }
  function closeModal(id) { $(id).classList.add('hidden'); }

  function openFairModalWithRecord(rec) {
    const targetRec = rec || (serverState && (serverState.last_result || serverState.history[0])) || null;
    if (targetRec) {
      $('vCommit').value = targetRec.commit_hash || '';
      $('vSeed').value = targetRec.round_seed || '';
      $('vTarget').value = targetRec.target;
    } else if (serverState) {
      $('vCommit').value = serverState.round.commit_hash || '';
      $('vSeed').value = '';
      $('vTarget').value = '';
    }
    $('verifyResult').className = 'verify-result';
    $('verifyResult').textContent = '';
    openModal('fairModal');
  }

  function sha256Fallback(ascii) {
    const rightRotate = (v, a) => (v >>> a) | (v << (32 - a));
    const maxWord = Math.pow(2, 32);
    let result = '';
    const words = [];
    const bytes = new TextEncoder().encode(ascii);
    const asciiBitLength = bytes.length * 8;
    const hash = [];
    const k = [];
    let primeCounter = 0;
    const isComposite = {};
    for (let candidate = 2; primeCounter < 64; candidate++) {
      if (!isComposite[candidate]) {
        for (let i = 0; i < 313; i += candidate) isComposite[i] = candidate;
        hash[primeCounter] = (Math.pow(candidate, 0.5) * maxWord) | 0;
        k[primeCounter++] = (Math.pow(candidate, 1 / 3) * maxWord) | 0;
      }
    }
    const padded = Array.from(bytes);
    padded.push(0x80);
    while ((padded.length % 64) !== 56) padded.push(0);
    for (let i = 0; i < padded.length; i++) words[i >> 2] |= padded[i] << ((3 - (i % 4)) * 8);
    words[words.length] = (asciiBitLength / maxWord) | 0;
    words[words.length] = asciiBitLength;
    for (let j = 0; j < words.length;) {
      const w = words.slice(j, (j += 16));
      const oldHash = hash.slice(0, 8);
      for (let i = 0; i < 64; i++) {
        const w15 = w[i - 15], w2 = w[i - 2];
        const a = hash[0], e = hash[4];
        const temp1 =
          hash[7] +
          (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25)) +
          ((e & hash[5]) ^ (~e & hash[6])) +
          k[i] +
          (w[i] = i < 16 ? w[i] : (
            w[i - 16] +
            (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3)) +
            w[i - 7] +
            (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10))
          ) | 0);
        const temp2 =
          (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22)) +
          ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
        hash.unshift((temp1 + temp2) | 0);
        hash[4] = (hash[4] + temp1) | 0;
        hash.pop();
      }
      for (let i = 0; i < 8; i++) hash[i] = (hash[i] + oldHash[i]) | 0;
    }
    for (let i = 0; i < 8; i++) {
      for (let j = 3; j + 1; j--) {
        const b = (hash[i] >> (j * 8)) & 255;
        result += (b < 16 ? '0' : '') + b.toString(16);
      }
    }
    return result;
  }

  async function runSha256Verify() {
    const commit = $('vCommit').value.trim().toLowerCase();
    const seed = $('vSeed').value.trim();
    const target = $('vTarget').value.trim();
    const out = $('verifyResult');
    if (!seed || target === '') {
      out.className = 'verify-result fail';
      out.textContent = '请等待本局结算公布 round_seed，或点击右侧历史战报珠子自动填充后核验。';
      return;
    }
    const raw = `${seed}:${target}`;
    let digestHex = '';
    if (window.crypto && window.crypto.subtle) {
      const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
      digestHex = Array.from(new Uint8Array(hashBuf)).map((b) => b.toString(16).padStart(2, '0')).join('');
    } else {
      digestHex = sha256Fallback(raw);
    }
    if (commit && digestHex === commit) {
      out.className = 'verify-result ok';
      out.textContent = `✓ 验证通过！SHA-256("${raw}") = ${digestHex}，与开局前公布的预承诺指纹完全一致，确认为 100% 真随机。`;
    } else {
      out.className = 'verify-result fail';
      out.textContent = `✗ 哈希不匹配（计算值 ${digestHex}），请确认承诺哈希与对应局次的种子一致。`;
    }
  }

  // ==================== 极速 60fps Canvas 2.5D 舞台渲染（无重度 filter/shadow 卡顿） ====================
  function resizeCanvas() {
    const rect = canvas.parentElement.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const w = Math.max(320, Math.floor(rect.width * dpr));
    const h = Math.max(200, Math.floor(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
  }

  function getCanvasCoords(ev) {
    const rect = canvas.getBoundingClientRect();
    const clientX = ev.touches ? ev.touches[0].clientX : ev.clientX;
    const clientY = ev.touches ? ev.touches[0].clientY : ev.clientY;
    return { nx: (clientX - rect.left) / rect.width, ny: (clientY - rect.top) / rect.height };
  }

  function hitTestTemple(nx, ny) {
    let best = -1;
    let bestDist = Infinity;
    for (const box of TEMPLE_LAYOUT) {
      const d = Math.hypot((nx - box.cx) / box.hitR, (ny - box.cy) / (box.hitR * 1.15));
      if (d <= 1.0 && d < bestDist) { best = box.id; bestDist = d; }
    }
    return best;
  }

  function drawRoundedRect(c, x, y, w, h, r) {
    const cr = Math.max(0, Math.min(r, w / 2, h / 2));
    c.beginPath();
    c.moveTo(x + cr, y);
    c.arcTo(x + w, y, x + w, y + h, cr);
    c.arcTo(x + w, y + h, x, y + h, cr);
    c.arcTo(x, y + h, x, y, cr);
    c.arcTo(x, y, x + w, y, cr);
    c.closePath();
  }

  function drawSanctuaryBackground(W, H, nowSec) {
    if (artAssets.bg.complete && artAssets.bg.naturalWidth > 0) {
      ctx.drawImage(artAssets.bg, 0, 0, W, H);
    } else {
      ctx.fillStyle = '#0c1917';
      ctx.fillRect(0, 0, W, H);
    }

    // 中央八卦阵脉冲微光
    const px = PLAZA_CENTER.cx * W;
    const py = PLAZA_CENTER.cy * H;
    const gPulse = 0.12 + Math.sin(nowSec * 2.2) * 0.05;
    const plazaGlow = ctx.createRadialGradient(px, py, 4, px, py, W * 0.13);
    plazaGlow.addColorStop(0, `rgba(255, 218, 128, ${gPulse})`);
    plazaGlow.addColorStop(1, 'rgba(255, 218, 128, 0)');
    ctx.fillStyle = plazaGlow;
    ctx.beginPath();
    ctx.ellipse(px, py, W * 0.14, H * 0.11, 0, 0, Math.PI * 2);
    ctx.fill();

    // 灵气萤火
    fireflies.forEach((f) => {
      f.x += f.vx * 0.016;
      f.y += f.vy * 0.016;
      if (f.y < -0.04) { f.y = 1.04; f.x = Math.random(); }
      if (f.x < -0.04) f.x = 1.04;
      if (f.x > 1.04) f.x = -0.04;
      const a = 0.25 + Math.sin(nowSec * 3.0 + f.phase) * 0.2;
      ctx.fillStyle = f.gold ? `rgba(255, 224, 134, ${a})` : `rgba(120, 245, 200, ${a})`;
      ctx.beginPath();
      ctx.arc(f.x * W, f.y * H, f.r, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  function drawTempleOnPedestal(box, tData, W, H, st, me, nowSec) {
    const cx = box.cx * W;
    const cy = box.cy * H;
    const isSelected = me && me.temple_id === tData.id && me.bet > 0;
    const isHovered = hoveredTemple === tData.id && st.round.phase === 'betting';
    const isBreached = st.round.phase === 'result' && st.round.demon_target === tData.id;
    const isLocked = st.round.phase === 'locking' || st.round.phase === 'patrol';

    ctx.save();

    const ringRx = W * 0.088;
    const ringRy = H * 0.066;
    const baseY = cy + H * 0.036;

    if (isSelected || isHovered || isBreached) {
      const auraColor = isBreached ? 'rgba(236, 56, 46, 0.5)' : isSelected ? 'rgba(255, 212, 102, 0.5)' : tData.glow;
      const aura = ctx.createRadialGradient(cx, baseY, 6, cx, baseY, ringRx * 1.38);
      aura.addColorStop(0, auraColor);
      aura.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = aura;
      ctx.beginPath();
      ctx.ellipse(cx, baseY, ringRx * 1.38, ringRy * 1.38, 0, 0, Math.PI * 2);
      ctx.fill();

      ctx.save();
      ctx.translate(cx, baseY);
      ctx.scale(1, ringRy / ringRx);
      ctx.rotate(nowSec * (isSelected ? 1.0 : 0.55));
      ctx.strokeStyle = isBreached ? '#ff594a' : isSelected ? '#ffe082' : tData.color;
      ctx.lineWidth = isSelected ? 3.0 : 2.0;
      ctx.setLineDash([12, 8]);
      ctx.beginPath();
      ctx.arc(0, 0, ringRx * 0.95, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    const img = artAssets.temples[tData.id];
    const scaleBoost = isHovered ? 1.05 : isSelected ? 1.03 : 1.0;
    const spriteSize = W * box.spriteScale * scaleBoost;
    const drawY = cy - spriteSize * 0.52 + (isSelected ? Math.sin(nowSec * 3.5) * 2.0 : 0);

    if (img && img.complete && img.naturalWidth > 0) {
      if (isBreached) ctx.globalAlpha = 0.62;
      ctx.drawImage(img, cx - spriteSize / 2, drawY, spriteSize, spriteSize);
      ctx.globalAlpha = 1;
    }

    if (isLocked) {
      const domeR = spriteSize * 0.43;
      const domeGrad = ctx.createRadialGradient(cx, cy - 6, domeR * 0.2, cx, cy - 6, domeR);
      domeGrad.addColorStop(0, 'rgba(255, 224, 130, 0.04)');
      domeGrad.addColorStop(0.75, 'rgba(240, 190, 84, 0.22)');
      domeGrad.addColorStop(1, 'rgba(255, 232, 152, 0.5)');
      ctx.fillStyle = domeGrad;
      ctx.beginPath();
      ctx.arc(cx, cy - 4, domeR, 0, Math.PI * 2);
      ctx.fill();

      const sealR = Math.max(12, W * 0.016);
      ctx.fillStyle = 'rgba(218, 156, 42, 0.94)';
      ctx.beginPath();
      ctx.arc(cx, cy - spriteSize * 0.34, sealR, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#3b1109';
      ctx.font = `800 ${Math.floor(sealR * 1.1)}px "STKaiti", serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('封', cx, cy - spriteSize * 0.34 + 1);
    }

    if (isBreached) {
      ctx.save();
      ctx.translate(cx, cy - 6);
      ctx.rotate(-0.14);
      const pw = Math.max(66, W * 0.078);
      const ph = Math.max(26, H * 0.05);
      drawRoundedRect(ctx, -pw / 2, -ph / 2, pw, ph, 6);
      ctx.fillStyle = 'rgba(150, 18, 16, 0.92)';
      ctx.fill();
      ctx.strokeStyle = '#ff9a8b';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = '#ffe9d6';
      ctx.font = `800 ${Math.max(13, Math.floor(W * 0.016))}px "STKaiti", serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('已失守', 0, 1);
      ctx.restore();
    }

    // 顶部圆角鎏金牌匾
    const pFont = Math.max(10, Math.floor(W * 0.011));
    ctx.font = `700 ${pFont}px "Microsoft YaHei", sans-serif`;
    const titleTxt = `${tData.name} · ${tData.count}人 · ✦${tData.pool}`;
    const pw = ctx.measureText(titleTxt).width + 22;
    const ph = Math.max(21, pFont + 10);
    const plaqueY = Math.max(ph * 0.85 + 8, drawY + Math.max(8, spriteSize * 0.06));
    drawRoundedRect(ctx, cx - pw / 2, plaqueY - ph / 2, pw, ph, ph / 2);
    ctx.fillStyle = isBreached ? 'rgba(116, 20, 18, 0.92)' : isSelected ? 'rgba(46, 36, 14, 0.94)' : 'rgba(10, 20, 19, 0.88)';
    ctx.fill();
    ctx.strokeStyle = isBreached ? '#ff6f61' : isSelected ? '#ffe082' : tData.color;
    ctx.lineWidth = isSelected ? 1.8 : 1.2;
    ctx.stroke();

    ctx.fillStyle = isSelected ? '#ffe494' : '#f7f1e1';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(titleTxt, cx, plaqueY + 0.5);

    if (showEV && tData.ev_pct !== null && st.round.phase === 'betting') {
      const sign = tData.ev_pct >= 0 ? '+' : '';
      const evTxt = `EV ${sign}${tData.ev_pct}%`;
      const ef = Math.max(9, Math.floor(W * 0.0095));
      ctx.font = `700 ${ef}px sans-serif`;
      const ew = ctx.measureText(evTxt).width + 14;
      const eh = ef + 7;
      const ey = plaqueY + ph / 2 + 4;
      drawRoundedRect(ctx, cx - ew / 2, ey, ew, eh, eh / 2);
      ctx.fillStyle = 'rgba(8, 17, 16, 0.88)';
      ctx.fill();
      ctx.strokeStyle = tData.ev_pct >= 0 ? 'rgba(104, 242, 186, 0.45)' : 'rgba(255, 149, 135, 0.45)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = tData.ev_pct >= 0 ? '#68f2ba' : '#ff9587';
      ctx.fillText(evTxt, cx, ey + eh / 2 + 0.5);
    }

    ctx.restore();
  }

  function drawActor(actor, W, H, st, nowSec) {
    const p = actor.data;
    const isMe = p.id === identity.pid;
    const isDead = st.round.phase === 'result' && p.bet > 0 && p.temple_id === st.round.demon_target;
    const heroIdx = p.avatar_idx % HERO_ROLES.length;
    const hero = HERO_ROLES[heroIdx];
    const heroImg = artAssets.heroes[heroIdx];

    const dx = actor.tx - actor.x;
    const dy = actor.ty - actor.y;
    const dist = Math.hypot(dx, dy);
    actor.x += dx * 0.15;
    actor.y += dy * 0.15;
    const flying = dist > 0.012;

    if (flying && Math.random() < (isMe ? 0.65 : 0.25)) {
      swordSparks.push({
        x: actor.x,
        y: actor.y + 0.012,
        vx: (Math.random() - 0.5) * 0.005,
        vy: 0.004 + Math.random() * 0.005,
        color: isMe ? '#ffe28a' : hero.sword,
        life: 1.0,
      });
    }

    const bob = Math.sin(nowSec * (flying ? 11 : 3.8) + actor.bobOffset) * (flying ? 4.2 : 1.8);
    const x = actor.x * W;
    const y = actor.y * H + bob;
    const spriteSize = Math.max(44, W * (isMe ? 0.068 : 0.055));

    ctx.save();
    if (isDead) ctx.globalAlpha = 0.42;

    // 脚底地面阴影或本人鎏金光环
    if (isMe) {
      const ringR = spriteSize * 0.42;
      ctx.strokeStyle = 'rgba(255, 224, 130, 0.95)';
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.ellipse(x, y + spriteSize * 0.38, ringR, ringR * 0.42, 0, 0, Math.PI * 2);
      ctx.stroke();

      const halo = ctx.createRadialGradient(x, y + spriteSize * 0.36, 2, x, y + spriteSize * 0.36, ringR * 1.25);
      halo.addColorStop(0, 'rgba(255, 218, 120, 0.35)');
      halo.addColorStop(1, 'rgba(255, 218, 120, 0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.ellipse(x, y + spriteSize * 0.36, ringR * 1.25, ringR * 0.52, 0, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.fillStyle = 'rgba(0, 0, 0, 0.42)';
      ctx.beginPath();
      ctx.ellipse(x, y + spriteSize * 0.40, spriteSize * 0.30, spriteSize * 0.13, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // 御剑飞行剑光
    if (flying) {
      ctx.strokeStyle = isMe ? '#ffe48c' : hero.sword;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(x - spriteSize * 0.45, y + spriteSize * 0.36);
      ctx.lineTo(x + spriteSize * 0.45, y + spriteSize * 0.36);
      ctx.stroke();
    }

    // 精绘透明 Q 版仙侠角色全身立绘
    if (heroImg && heroImg.complete && heroImg.naturalWidth > 0) {
      ctx.drawImage(heroImg, x - spriteSize / 2, y - spriteSize * 0.56, spriteSize, spriteSize);
    }

    // 深玄玉名牌
    const nFont = Math.max(9, Math.floor(W * 0.01));
    ctx.font = `${isMe ? 700 : 500} ${nFont}px "Microsoft YaHei", sans-serif`;
    const displayName = isMe ? `★ ${p.nickname}` : p.nickname;
    const nw = ctx.measureText(displayName).width + 12;
    const ny = y + spriteSize * 0.52;
    drawRoundedRect(ctx, x - nw / 2, ny - 8, nw, 16, 8);
    ctx.fillStyle = isMe ? 'rgba(54, 38, 10, 0.92)' : 'rgba(9, 18, 17, 0.84)';
    ctx.fill();
    if (isMe) {
      ctx.strokeStyle = 'rgba(255, 222, 128, 0.8)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
    ctx.fillStyle = isMe ? '#ffe69a' : '#edf5ef';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(displayName, x, ny);

    // 投入星穹石小徽章
    if (p.bet > 0 && !isDead) {
      const chipTxt = `✦${p.bet}`;
      ctx.font = `700 ${Math.max(9, Math.floor(W * 0.0095))}px sans-serif`;
      const tw = ctx.measureText(chipTxt).width + 10;
      const bx = x - tw / 2;
      const by = y - spriteSize * 0.66;
      drawRoundedRect(ctx, bx, by, tw, 15, 7.5);
      ctx.fillStyle = isMe ? '#e4a632' : 'rgba(20, 56, 46, 0.92)';
      ctx.fill();
      ctx.fillStyle = isMe ? '#1e1202' : '#ffe39b';
      ctx.fillText(chipTxt, x, by + 7.5);
    }

    if (isDead) {
      ctx.font = `${Math.max(14, Math.floor(spriteSize * 0.35))}px sans-serif`;
      ctx.fillText('💀', x, y - spriteSize * 0.45);
    }

    ctx.restore();
  }

  function drawDemon(W, H, st, nowSec) {
    if (st.round.phase !== 'patrol' && st.round.phase !== 'result') return;

    const path = st.round.patrol_path || [];
    if (st.round.phase === 'patrol' && path.length > 0) {
      const rem = getCurrentRemainingMs();
      const total = st.round.phase_duration_ms || 4600;
      const progress = Math.max(0, Math.min(1, 1 - rem / total));

      const pts = [PORTAL_POS, ...path.map((tid) => ({ cx: TEMPLE_LAYOUT[tid].cx, cy: TEMPLE_LAYOUT[tid].cy }))];
      const segs = pts.length - 1;
      const scaled = progress * segs;
      const idx = Math.min(segs - 1, Math.floor(scaled));
      const localT = scaled - idx;
      const eased = localT < 0.5 ? 2 * localT * localT : 1 - Math.pow(-2 * localT + 2, 2) / 2;

      const p0 = pts[idx];
      const p1 = pts[idx + 1];
      demonVisual.x = p0.cx + (p1.cx - p0.cx) * eased;
      demonVisual.y = p0.cy + (p1.cy - p0.cy) * eased;
      demonVisual.alpha = 1;
      demonVisual.scale = 1 + Math.sin(nowSec * 10) * 0.06;

      demonTrail.push({
        x: demonVisual.x + (Math.random() - 0.5) * 0.02,
        y: demonVisual.y + (Math.random() - 0.5) * 0.02,
        r: 10 + Math.random() * 14,
        life: 1.0,
      });
    } else if (st.round.phase === 'result' && st.round.demon_target !== null) {
      const t = TEMPLE_LAYOUT[st.round.demon_target];
      demonVisual.x = t.cx;
      demonVisual.y = t.cy - 0.03;
      demonVisual.alpha = 0.94;
      demonVisual.scale = 1.08;
    }

    for (let i = demonTrail.length - 1; i >= 0; i--) {
      const tr = demonTrail[i];
      tr.life -= 0.045;
      if (tr.life <= 0) { demonTrail.splice(i, 1); continue; }
      ctx.fillStyle = `rgba(210, 34, 30, ${tr.life * 0.36})`;
      ctx.beginPath();
      ctx.arc(tr.x * W, tr.y * H, tr.r * tr.life, 0, Math.PI * 2);
      ctx.fill();
    }

    const x = demonVisual.x * W;
    const y = demonVisual.y * H + Math.sin(nowSec * 6) * 5;
    const size = Math.max(96, W * 0.155) * demonVisual.scale;

    ctx.save();
    ctx.globalAlpha = demonVisual.alpha;

    // 血红魔气光晕
    const aura = ctx.createRadialGradient(x, y, size * 0.12, x, y, size * 0.68);
    aura.addColorStop(0, 'rgba(235, 38, 32, 0.55)');
    aura.addColorStop(0.55, 'rgba(72, 12, 22, 0.32)');
    aura.addColorStop(1, 'rgba(20, 6, 10, 0)');
    ctx.fillStyle = aura;
    ctx.beginPath();
    ctx.arc(x, y, size * 0.68, 0, Math.PI * 2);
    ctx.fill();

    // 精绘全身悬浮暗影妖魔立绘
    if (artAssets.demonSprite.complete && artAssets.demonSprite.naturalWidth > 0) {
      ctx.drawImage(artAssets.demonSprite, x - size / 2, y - size / 2, size, size);
    }

    ctx.restore();
  }

  function drawVFXAndEmotes(W, H, nowMs) {
    for (let i = swordSparks.length - 1; i >= 0; i--) {
      const sp = swordSparks[i];
      sp.x += sp.vx;
      sp.y += sp.vy;
      sp.life -= 0.055;
      if (sp.life <= 0) { swordSparks.splice(i, 1); continue; }
      ctx.fillStyle = sp.color;
      ctx.globalAlpha = sp.life;
      ctx.beginPath();
      ctx.arc(sp.x * W, sp.y * H, 2.5 * sp.life, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    for (let i = shockwaves.length - 1; i >= 0; i--) {
      const sw = shockwaves[i];
      sw.r += (sw.maxR - sw.r) * 0.14;
      sw.life -= 0.035;
      if (sw.life <= 0) { shockwaves.splice(i, 1); continue; }
      ctx.save();
      ctx.strokeStyle = sw.color;
      ctx.globalAlpha = sw.life;
      ctx.lineWidth = 2.8 * sw.life;
      ctx.beginPath();
      ctx.ellipse(sw.x * W, sw.y * H, sw.r * W, sw.r * W * 0.62, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    for (let i = lightningBolts.length - 1; i >= 0; i--) {
      const bolt = lightningBolts[i];
      bolt.life -= 0.05;
      if (bolt.life <= 0) { lightningBolts.splice(i, 1); continue; }
      ctx.save();
      ctx.globalAlpha = bolt.life;
      ctx.strokeStyle = '#ff4b3a';
      ctx.lineWidth = 6 * bolt.life;
      ctx.beginPath();
      bolt.pts.forEach((pt, idx) => { if (idx === 0) ctx.moveTo(pt.x * W, pt.y * H); else ctx.lineTo(pt.x * W, pt.y * H); });
      ctx.stroke();
      ctx.strokeStyle = '#fff5d8';
      ctx.lineWidth = 2.2 * bolt.life;
      ctx.stroke();
      ctx.restore();
    }

    for (let i = rewardParticles.length - 1; i >= 0; i--) {
      const pt = rewardParticles[i];
      pt.progress += pt.speed * 0.02;
      if (pt.progress >= 1) { rewardParticles.splice(i, 1); continue; }
      if (pt.progress < 0) continue;
      const t = pt.progress;
      const px = (pt.x + (pt.tx - pt.x) * t) * W;
      const py = (pt.y + (pt.ty - pt.y) * t - Math.sin(t * Math.PI) * 0.11) * H;
      ctx.fillStyle = pt.color;
      ctx.beginPath();
      ctx.arc(px, py, 4.4, 0, Math.PI * 2);
      ctx.fill();
    }

    for (let i = floatingEmotes.length - 1; i >= 0; i--) {
      const em = floatingEmotes[i];
      const age = nowMs - em.createdAt;
      if (age > em.duration) { floatingEmotes.splice(i, 1); continue; }
      const actor = visualActors.get(em.playerId);
      if (!actor) continue;
      const alpha = age > em.duration - 500 ? (em.duration - age) / 500 : 1;
      const rise = (age / em.duration) * 24;
      const x = actor.x * W;
      const y = actor.y * H - 46 - rise;

      ctx.save();
      ctx.globalAlpha = Math.max(0, alpha);
      ctx.font = `700 ${Math.max(11, Math.floor(W * 0.0115))}px "Microsoft YaHei", sans-serif`;
      const tw = ctx.measureText(em.text).width + 18;
      drawRoundedRect(ctx, x - tw / 2, y - 12, tw, 24, 12);
      ctx.fillStyle = 'rgba(13, 25, 23, 0.94)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(238, 192, 96, 0.8)';
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.fillStyle = '#fff5dc';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(em.text, x, y);
      ctx.restore();
    }
  }

  function frameLoop(nowMs) {
    resizeCanvas();
    const W = canvas.width;
    const H = canvas.height;
    const nowSec = nowMs / 1000;

    if (serverState) {
      const remMs = getCurrentRemainingMs();
      const remSec = remMs / 1000;
      const durMs = serverState.round.phase_duration_ms || 1;
      const pct = Math.max(0, Math.min(100, (remMs / durMs) * 100));

      const numEl = $('countdownNum');
      const barEl = $('countdownBar');
      numEl.textContent = `${remSec.toFixed(1)}s`;
      barEl.style.width = `${pct}%`;

      const isUrgent = serverState.round.phase === 'betting' && remSec <= 5.0 && remSec > 0;
      numEl.classList.toggle('danger', isUrgent);
      barEl.classList.toggle('danger', isUrgent);

      const wholeSec = Math.ceil(remSec);
      if (isUrgent && wholeSec !== lastCountdownSec && wholeSec > 0) {
        lastCountdownSec = wholeSec;
        SFX.tick(wholeSec <= 3);
      } else if (!isUrgent) {
        lastCountdownSec = -1;
      }

      const drama = $('dramaBanner');
      const bossImg = $('dramaBossImg');
      if (serverState.round.phase === 'locking') {
        drama.classList.remove('hidden');
        bossImg.classList.add('hidden');
        $('dramaTitle').textContent = '五灵封阵 · 禁止换房';
        $('dramaSub').textContent = '封印已落，魔渊异动！';
      } else if (serverState.round.phase === 'patrol' && nowMs < bossCutInUntil) {
        drama.classList.remove('hidden');
        bossImg.classList.remove('hidden');
        $('dramaTitle').textContent = '妖魔尊主降临！';
        $('dramaSub').textContent = '血月蔽日，正在锁定攻破目标...';
      } else {
        drama.classList.add('hidden');
      }

      const wantBlood = serverState.round.phase === 'patrol' || serverState.round.phase === 'result' ? 1 : 0;
      bloodMoonAlpha += (wantBlood - bloodMoonAlpha) * 0.06;
    }

    ctx.save();
    if (screenShake > 0.2) {
      ctx.translate((Math.random() - 0.5) * screenShake, (Math.random() - 0.5) * screenShake);
      screenShake *= 0.87;
    }

    drawSanctuaryBackground(W, H, nowSec);

    if (serverState) {
      const me = getMyPlayer();
      [1, 0, 2, 3, 4].forEach((tid) => {
        drawTempleOnPedestal(TEMPLE_LAYOUT[tid], serverState.temples[tid], W, H, serverState, me, nowSec);
      });

      if (bloodMoonAlpha > 0.01) {
        const vig = ctx.createRadialGradient(W * 0.5, H * 0.5, W * 0.16, W * 0.5, H * 0.5, W * 0.65);
        vig.addColorStop(0, `rgba(28, 6, 12, ${bloodMoonAlpha * 0.12})`);
        vig.addColorStop(1, `rgba(48, 6, 10, ${bloodMoonAlpha * 0.52})`);
        ctx.fillStyle = vig;
        ctx.fillRect(0, 0, W, H);
      }

      const sortedActors = Array.from(visualActors.values()).sort((a, b) => a.y - b.y);
      sortedActors.forEach((actor) => drawActor(actor, W, H, serverState, nowSec));

      drawDemon(W, H, serverState, nowSec);
      drawVFXAndEmotes(W, H, nowMs);

      const remSec = getCurrentRemainingMs() / 1000;
      if (serverState.round.phase === 'betting' && remSec <= 5.0 && remSec > 0) {
        const pulse = (0.5 + 0.5 * Math.sin(nowSec * 8)) * 0.24;
        const warnVig = ctx.createRadialGradient(W * 0.5, H * 0.5, W * 0.28, W * 0.5, H * 0.5, W * 0.62);
        warnVig.addColorStop(0, 'rgba(220, 40, 30, 0)');
        warnVig.addColorStop(1, `rgba(220, 40, 30, ${pulse})`);
        ctx.fillStyle = warnVig;
        ctx.fillRect(0, 0, W, H);
      }
    }

    if (strikeFlash > 0.01) {
      ctx.fillStyle = `rgba(255, 110, 86, ${strikeFlash * 0.38})`;
      ctx.fillRect(0, 0, W, H);
      strikeFlash *= 0.88;
    }

    ctx.restore();
    requestAnimationFrame(frameLoop);
  }

  // ==================== 事件绑定 ====================
  function bindEvents() {
    canvas.addEventListener('mousemove', (ev) => {
      const { nx, ny } = getCanvasCoords(ev);
      hoveredTemple = hitTestTemple(nx, ny);
      canvas.style.cursor = hoveredTemple >= 0 ? 'pointer' : 'default';
    });
    canvas.addEventListener('mouseleave', () => { hoveredTemple = -1; });
    canvas.addEventListener('click', (ev) => {
      const { nx, ny } = getCanvasCoords(ev);
      const tid = hitTestTemple(nx, ny);
      if (tid >= 0) chooseTemple(tid);
    });

    window.addEventListener('keydown', (ev) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
      if (ev.key >= '1' && ev.key <= '5') chooseTemple(parseInt(ev.key, 10) - 1);
    });

    $('chipRow').querySelectorAll('.chip-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('chipRow').querySelectorAll('.chip-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        const val = btn.dataset.amount;
        selectedChip = val === 'half' || val === 'all' ? val : parseInt(val, 10);
        const me = getMyPlayer();
        if (serverState && serverState.round.phase === 'betting' && me && me.temple_id !== null && me.bet > 0) {
          chooseTemple(me.temple_id);
        }
      });
    });

    $('btnWithdraw').addEventListener('click', () => sendWS({ type: 'withdraw_bet' }));
    $('btnEarlyLock').addEventListener('click', () => sendWS({ type: 'early_lock' }));

    // 好友向房主申请拨款 / 房主自充
    $('btnRequestFunds').addEventListener('click', () => sendWS({ type: 'request_funds', amount: 1000 }));
    $('btnHostTopUp').addEventListener('click', () => sendWS({ type: 'request_funds', amount: 2000 }));
    $('btnSubmitFundReq').addEventListener('click', () => {
      const amt = parseInt($('guestReqAmount').value, 10) || 1000;
      sendWS({ type: 'request_funds', amount: amt });
    });

    $('btnQuickMatch').addEventListener('click', () => {
      lastChatLen = 0;
      sendWS({ type: 'quick_match', auth_token: identity.token });
      toast('已为你匹配进入当前最热闹的全服房间！', 'success');
    });

    $('emoteRow').querySelectorAll('.emote-btn').forEach((btn) => {
      btn.addEventListener('click', () => sendWS({ type: 'emote', text: btn.dataset.emote }));
    });

    $('toggleEV').addEventListener('change', (ev) => {
      showEV = ev.target.checked;
      if (serverState) renderTempleQuickBar(serverState, getMyPlayer());
    });

    $('btnSound').addEventListener('click', () => {
      soundEnabled = !soundEnabled;
      $('btnSound').textContent = soundEnabled ? '🔊' : '🔇';
    });

    $('btnInvite').addEventListener('click', () => { renderInviteInfo(); openModal('inviteModal'); });
    $('btnCopyPublic').addEventListener('click', () => copyText($('publicInviteInput').value, '公网联机链接已复制！发给微信/QQ好友点开即进同房。'));
    $('btnCopyShareCard').addEventListener('click', () => {
      const url = $('publicInviteInput').value;
      const code = serverState ? serverState.room.code : targetRoomCode;
      copyText(`【五灵神庙 · 妖魔大逃杀】快来一起躲妖魔瓜分星穹石！房号 #${code}，点链接直接进同房：${url}`, '开黑邀请口令已复制！');
    });

    $('chatForm').addEventListener('submit', (ev) => {
      ev.preventDefault();
      const input = $('chatInput');
      const txt = input.value.trim();
      if (!txt) return;
      sendWS({ type: 'chat', text: txt });
      input.value = '';
    });

    // 右侧 Tab 切换
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.tab;
        document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
        document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        $(`tab-${target}`).classList.add('active');
      });
    });

    // 双排行榜切换（盈利榜 / 胜率榜）
    document.querySelectorAll('.board-switch-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeBoardMode = btn.dataset.board;
        document.querySelectorAll('.board-switch-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        if (serverState) renderLeaderboard(serverState);
      });
    });

    // 房主滑块
    $('setBettingSec').addEventListener('input', (e) => ($('valBettingSec').textContent = e.target.value));
    $('setBotCount').addEventListener('input', (e) => ($('valBotCount').textContent = e.target.value));
    $('setFeeRate').addEventListener('input', (e) => ($('valFeeRate').textContent = `${e.target.value}%`));
    $('setEmptyBounty').addEventListener('input', (e) => ($('valEmptyBounty').textContent = `${e.target.value}%`));
    $('btnApplySettings').addEventListener('click', () => {
      sendWS({
        type: 'update_settings',
        betting_sec: parseInt($('setBettingSec').value, 10),
        bot_count: parseInt($('setBotCount').value, 10),
        fee_rate: parseInt($('setFeeRate').value, 10) / 100,
        empty_bounty_rate: parseInt($('setEmptyBounty').value, 10) / 100,
      });
      toast('房间规则已同步生效', 'success');
    });

    // 房间大厅
    $('btnRooms').addEventListener('click', () => { sendWS({ type: 'list_rooms' }); openModal('roomModal'); });
    $('btnRefreshRooms').addEventListener('click', () => sendWS({ type: 'list_rooms' }));
    $('btnJoinByCode').addEventListener('click', () => {
      const code = $('joinRoomCodeInput').value.trim();
      if (!code) return toast('请输入 4 位房间号', 'warn');
      joinRoom(code);
      closeModal('roomModal');
    });
    $('btnCreateRoom').addEventListener('click', () => {
      lastChatLen = 0;
      sendWS({
        type: 'create_room',
        name: $('newRoomName').value.trim(),
        betting_sec: parseInt($('newRoomTimer').value, 10),
        bot_count: parseInt($('newRoomBots').value, 10),
        fee_rate: parseFloat($('newRoomFee').value),
        empty_bounty_rate: 0.20,
        auth_token: identity.token,
      });
      closeModal('roomModal');
    });

    // 登录/注册弹窗交互
    document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.authTab;
        document.querySelectorAll('[data-auth-tab]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        $('loginForm').classList.toggle('hidden', mode !== 'login');
        $('registerForm').classList.toggle('hidden', mode !== 'register');
        $('loginError').classList.add('hidden');
        $('regError').classList.add('hidden');
      });
    });

    const regPicker = $('regAvatarPicker');
    HERO_ROLES.forEach((h) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `hero-choice${h.idx === 0 ? ' active' : ''}`;
      btn.innerHTML = `<img src="${h.asset}" alt="${h.name}" /><span>${h.name}</span>`;
      btn.addEventListener('click', () => {
        regSelectedAvatar = h.idx;
        regPicker.querySelectorAll('.hero-choice').forEach((c) => c.classList.remove('active'));
        btn.classList.add('active');
      });
      regPicker.appendChild(btn);
    });

    $('loginForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const errEl = $('loginError');
      errEl.classList.add('hidden');
      const username = $('loginUser').value.trim();
      const password = $('loginPass').value;
      try {
        const res = await apiPost('/api/auth/login', { username, password });
        if (!res.ok) {
          errEl.textContent = res.error || '登录失败';
          errEl.classList.remove('hidden');
          return;
        }
        applyAccountObj(res.account, res.token);
        closeModal('authModal');
        toast(`欢迎归来，${res.account.nickname}！（当前星穹石：${res.account.balance}）`, 'success');
        connectWS();
      } catch {
        errEl.textContent = '网络连接异常，请稍后重试';
        errEl.classList.remove('hidden');
      }
    });

    $('registerForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const errEl = $('regError');
      errEl.classList.add('hidden');
      const username = $('regUser').value.trim();
      const password = $('regPass').value;
      try {
        const res = await apiPost('/api/auth/register', { username, password, avatar_idx: regSelectedAvatar });
        if (!res.ok) {
          errEl.textContent = res.error || '注册失败';
          errEl.classList.remove('hidden');
          return;
        }
        applyAccountObj(res.account, res.token);
        closeModal('authModal');
        toast(`注册成功！欢迎踏入五灵神庙，已获赠 ${res.account.balance} 星穹石`, 'success');
        connectWS();
      } catch {
        errEl.textContent = '网络连接异常，请稍后重试';
        errEl.classList.remove('hidden');
      }
    });

    $('btnGuestPlay').addEventListener('click', async () => {
      try {
        const prevGuestToken = localStorage.getItem(GUEST_TOKEN_KEY) || '';
        const res = await apiPost('/api/auth/guest', { token: prevGuestToken, avatar_idx: Math.floor(Math.random() * HERO_ROLES.length) });
        if (res.ok && res.account) {
          applyAccountObj(res.account, res.token);
          closeModal('authModal');
          toast(`已以游客「${res.account.nickname}」入阵（本设备资产自动保留）`, 'info');
          connectWS();
        }
      } catch {
        toast('连接服务端失败，请稍后重试', 'error');
      }
    });

    // 4 套精绘仙侠人物选择器（个人档案）
    const picker = $('avatarPicker');
    HERO_ROLES.forEach((h) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `hero-choice${h.idx === identity.avatar ? ' active' : ''}`;
      btn.innerHTML = `<img src="${h.asset}" alt="${h.name}" /><span>${h.name}</span>`;
      btn.addEventListener('click', () => {
        identity.avatar = h.idx;
        picker.querySelectorAll('.hero-choice').forEach((c) => c.classList.remove('active'));
        btn.classList.add('active');
      });
      picker.appendChild(btn);
    });

    $('btnProfile').addEventListener('click', () => {
      $('profileNickInput').value = identity.nick;
      picker.querySelectorAll('.hero-choice').forEach((c, idx) => c.classList.toggle('active', idx === identity.avatar));
      refreshAccountModalStatus();
      openModal('profileModal');
    });
    $('btnSaveProfile').addEventListener('click', () => {
      const newNick = $('profileNickInput').value.trim().slice(0, 12);
      if (!newNick) return toast('道号不能为空', 'warn');
      identity.nick = newNick;
      sendWS({ type: 'rename', nickname: identity.nick, avatar_idx: identity.avatar });
      closeModal('profileModal');
      toast('道号与人物造型已同步保存', 'success');
    });

    // 游客绑定升级正式账号
    $('btnBindGuest').addEventListener('click', async () => {
      const username = $('bindUserInput').value.trim();
      const password = $('bindPassInput').value;
      try {
        const res = await apiPost('/api/auth/bind', { token: identity.token, username, password });
        if (!res.ok) return toast(res.error || '绑定失败', 'error');
        applyAccountObj(res.account, res.token);
        sendWS({ type: 'sync_account' });
        closeModal('profileModal');
        toast(`绑定成功！正式账号「${res.account.username}」已继承你的全部星穹石与战绩`, 'success');
      } catch {
        toast('绑定请求失败，请稍后重试', 'error');
      }
    });

    // 退出登录 / 切换账号
    $('btnLogout').addEventListener('click', () => {
      localStorage.removeItem(AUTH_TOKEN_KEY);
      identity.token = '';
      identity.pid = '';
      serverState = null;
      if (ws) { try { ws.close(); } catch {} }
      closeModal('profileModal');
      openModal('authModal');
      toast('已退出当前账号，可登录或注册其他账号', 'info');
    });

    $('btnFair').addEventListener('click', () => openFairModalWithRecord(null));
    $('fairPill').addEventListener('click', () => openFairModalWithRecord(null));
    $('btnVerifyLast').addEventListener('click', () => openFairModalWithRecord(serverState?.last_result));
    $('btnRunVerify').addEventListener('click', runSha256Verify);

    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });
    document.querySelectorAll('.modal').forEach((m) => {
      m.addEventListener('click', (ev) => {
        if (ev.target === m && m.id !== 'authModal') m.classList.add('hidden');
      });
    });
  }

  bindEvents();
  bootstrapAuth();
  requestAnimationFrame(frameLoop);
})();

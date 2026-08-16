// 티츄 앱 진입점 (라우터/상태/이벤트 핸들러). 렌더는 render.js에 위임.
//
// 가정(중요, sql/schema.sql·rules.js가 아직 없어 이 세션에서 직접 확정한 계약):
// - get_game_state(p_game) 반환 형태:
//   { game:{id,room_id,status,score_a,score_b,round_no,version,winner_team},
//     round:{id,round_no,phase,turn_seat,lead_seat,trick_no,wish_rank,pending_dragon_seat,out_order},
//     players:[{seat,user_id,nickname,hand_count,tichu,grand_decided,exchange_done,taken_points}, x4],
//     trick:[{seat,cards,ctype,power,is_pass}, ...],  // 현재 트릭의 plays
//     hand:{cards,hidden6,received}, events:[...최근 game_events] }
//   tichu 컬럼은 스키마 설계상 0/100/200(그랜드) 스케일로 저장되어 있다고 보고 0/1/2로 정규화한다.
// - join_room(p_code)은 {room_id, seat, rejoined}를 반환(내 좌석을 알아야 하므로 seat 포함을 가정).
// - start_game(p_room)은 game id(uuid)를 직접 반환.
// - play_cards/pass_turn 등 게임 RPC는 호출 성공 직후 get_game_state로 항상 재동기화한다(realtime은
//   다른 플레이어에게 변경을 알리는 용도). game_events의 payload 스키마가 미확정이라, version이
//   앞으로 나아갔다고 판단되면(증분이든 갭이든) 매번 get_game_state 풀 스냅샷으로 반영한다 — 이벤트별
//   부분 반영 프로토콜은 실제 payload 필드가 정해지면 이 지점만 교체하면 되도록 scheduleRefresh()로
//   단일화해두었다.
// - S.game.status/winnerTeam, S.ui.scoreModalDismissedRound는 지시된 S 모양(core)에는 없지만
//   match-end/score-modal 표시에 꼭 필요해 최소한으로 추가한 필드다.

import { sb, rpc, gameChannel, roomPresence, getState, announceGameStart, getRoomStatus } from "./net.js?v=1";
import { getSession, onAuth, signInGoogle, signInAnon, ensureProfile } from "./auth.js?v=1";
import { classify, wishObliged, MAHJONG } from "./rules.js?v=1";
import { render } from "./render.js?v=1";

const PENDING_NICK_KEY = "tichu-pending-nick";

const el = (id) => document.getElementById(id);

// ---------- 상태 스토어 ----------
const S = {
  session: null,
  profile: null,
  screen: "auth",
  room: { id: null, code: null, seats: [null, null, null, null], online: new Set() },
  game: {
    id: null,
    version: 0,
    scoreA: 0,
    scoreB: 0,
    roundNo: 0,
    status: null,
    winnerTeam: null,
    round: {
      id: null,
      phase: null,
      turnSeat: null,
      leadSeat: null,
      trickNo: 0,
      wishRank: null,
      pendingDragonSeat: null,
      outOrder: [],
    },
    players: [],
    trick: [],
  },
  my: {
    seat: null,
    hand: [],
    hidden6: [],
    received: [],
    selection: [],
    exchange: { left: null, partner: null, right: null },
  },
  log: [],
  ui: { scoreModalDismissedRound: null },
};

let pendingPlaySelection = null;
let roomChannel = null;
let unsubGame = null;
let refreshTimer = null;

function draw() {
  applyStealthClass();
  render(S);
}

function setError(msg) {
  const text = msg && msg.message ? msg.message : String(msg);
  if (S.screen === "game") el("turn-indicator-normal").textContent = text;
  else if (S.screen === "lobby") el("lobby-status").textContent = text;
  else if (S.screen === "connect") el("connect-status").textContent = text;
  else el("auth-status").textContent = text;
}

// ---------- 테마 ----------
function setTheme(theme) {
  document.body.dataset.theme = theme;
  el("btn-theme").textContent = theme === "dark" ? "☀️" : "🌙";
  localStorage.setItem("tichu-theme", theme);
}
setTheme(localStorage.getItem("tichu-theme") === "dark" ? "dark" : "light");
el("btn-theme").addEventListener("click", () => {
  setTheme(document.body.dataset.theme === "dark" ? "light" : "dark");
});

// ---------- 월루모드 ----------
function setStealth(on) {
  localStorage.setItem("tichu-stealth", on ? "1" : "0");
  document.title = on ? "재고집계.xlsx - Excel" : "티츄";
  el("btn-stealth").textContent = on ? "📊" : "👔";
  el("btn-stealth").title = on ? "월루모드 끄기" : "월루모드 켜기";
  applyStealthClass();
}
function applyStealthClass() {
  const on = localStorage.getItem("tichu-stealth") !== "0";
  // P4에서 stealth.js(가짜 엑셀 시트)가 붙기 전까지, 게임 화면만은 스텔스여도
  // 일반 보드를 그대로 보여준다(시트 UI 미구현으로 빈 화면이 되는 것을 방지).
  document.body.classList.toggle("stealth", on && S.screen !== "game");
}
el("btn-stealth").addEventListener("click", () => {
  setStealth(localStorage.getItem("tichu-stealth") === "0");
});
setStealth(localStorage.getItem("tichu-stealth") !== "0");

// ---------- 인증 ----------
async function handleSession(session) {
  if (!session) {
    S.session = null;
    S.profile = null;
    S.screen = "auth";
    draw();
    return;
  }
  S.session = session;
  const pending = sessionStorage.getItem(PENDING_NICK_KEY);
  if (pending) {
    sessionStorage.removeItem(PENDING_NICK_KEY);
    try {
      const row = await ensureProfile(pending);
      S.profile = { nickname: (row && row.nickname) || pending };
    } catch (e) {
      setError(e);
    }
  }
  if (!S.profile) {
    try {
      const { data } = await sb
        .from("profiles")
        .select("nickname")
        .eq("user_id", session.user.id)
        .maybeSingle();
      if (data) S.profile = { nickname: data.nickname };
    } catch (e) {
      /* 무시 - 닉네임 입력 대기 */
    }
  }
  S.screen = S.profile ? "connect" : "auth";
  draw();
}

async function submitAuth(kind) {
  const nickname = el("nickname-input").value.trim();
  if (!nickname) {
    setError("닉네임을 입력해주세요.");
    return;
  }
  try {
    if (!S.session) {
      if (kind === "google") {
        sessionStorage.setItem(PENDING_NICK_KEY, nickname);
        await signInGoogle();
        return; // 리다이렉트됨
      }
      const { data, error } = await signInAnon();
      if (error) throw error;
      S.session = data.session;
    }
    const row = await ensureProfile(nickname);
    S.profile = { nickname: (row && row.nickname) || nickname };
    S.screen = "connect";
    draw();
  } catch (err) {
    setError(err);
  }
}
el("btn-google").addEventListener("click", () => submitAuth("google"));
el("btn-anon").addEventListener("click", () => submitAuth("anon"));

// ---------- 연결(방 만들기/입장) ----------
el("btn-create").addEventListener("click", async () => {
  try {
    const res = await rpc("create_room", {});
    S.room.id = res.room_id;
    S.room.code = res.code;
    S.my.seat = 0;
    el("room-code").textContent = res.code;
    el("create-result").classList.remove("hidden");
    S.screen = "lobby";
    subscribeRoomPresence();
    draw();
  } catch (err) {
    setError(err);
  }
});

el("join-code").addEventListener("input", (e) => {
  e.target.value = e.target.value.toUpperCase();
});

el("btn-join").addEventListener("click", async () => {
  const code = el("join-code").value.trim();
  if (code.length !== 4) {
    setError("코드 4자리를 입력해주세요.");
    return;
  }
  try {
    const res = await rpc("join_room", { p_code: code });
    S.room.id = res.room_id;
    S.room.code = code;
    S.my.seat = res.seat ?? 0;
    // 재입장인데 이미 게임 중이면 바로 게임으로 복귀
    if (res.rejoined) {
      const room = await getRoomStatus(res.room_id);
      if (room.status === "playing" && room.current_game_id) {
        await enterGame(room.current_game_id);
        return;
      }
    }
    S.screen = "lobby";
    subscribeRoomPresence();
    draw();
  } catch (err) {
    setError(err);
  }
});

// ---------- 로비 ----------
function subscribeRoomPresence() {
  const nickname = (S.profile && S.profile.nickname) || "";
  roomChannel = roomPresence(
    S.room.id,
    { seat: S.my.seat, nickname },
    (state) => {
      const seats = [null, null, null, null];
      const online = new Set();
      Object.values(state).forEach((entries) => {
        entries.forEach((e) => {
          if (typeof e.seat === "number" && e.seat >= 0 && e.seat < 4) {
            seats[e.seat] = { nickname: e.nickname };
            online.add(e.seat);
          }
        });
      });
      S.room.seats = seats;
      S.room.online = online;
      draw();
    },
    (payload) => {
      // 다른 멤버가 게임을 시작함
      if (payload && payload.gameId) enterGame(payload.gameId);
    }
  );
}

async function enterGame(gameId) {
  unsubscribeRoomPresence();
  S.game.id = gameId;
  S.screen = "game";
  subscribeGame();
  await refreshGameState();
  draw();
}
function unsubscribeRoomPresence() {
  if (roomChannel) {
    roomChannel.unsubscribe();
    roomChannel = null;
  }
}

el("lobby-seats").addEventListener("click", async (e) => {
  const seatEl = e.target.closest(".seat");
  if (!seatEl) return;
  const seat = Number(seatEl.dataset.seat);
  if (S.room.seats[seat]) return;
  try {
    await rpc("switch_seat", { p_room: S.room.id, p_seat: seat });
    S.my.seat = seat;
    if (roomChannel) {
      await roomChannel.track({ seat, nickname: (S.profile && S.profile.nickname) || "" });
    }
  } catch (err) {
    setError(err);
  }
});

el("btn-start").addEventListener("click", async () => {
  try {
    const gameId = await rpc("start_game", { p_room: S.room.id });
    // 다른 멤버들에게 게임 시작 알림 후 입장
    if (roomChannel) await announceGameStart(roomChannel, gameId);
    await enterGame(gameId);
  } catch (err) {
    setError(err);
  }
});

// ---------- 게임 동기화 ----------
function applySnapshot(raw) {
  const g = raw.game || {};
  const r = raw.round || {};
  const prevRoundId = S.game.round.id;
  S.game.id = g.id ?? S.game.id;
  S.game.version = g.version ?? S.game.version;
  S.game.scoreA = g.score_a ?? 0;
  S.game.scoreB = g.score_b ?? 0;
  S.game.roundNo = g.round_no ?? S.game.roundNo;
  S.game.status = g.status ?? null;
  S.game.winnerTeam = g.winner_team ?? null;
  S.game.round = {
    id: r.id ?? null,
    phase: r.phase ?? null,
    turnSeat: r.turn_seat ?? null,
    leadSeat: r.lead_seat ?? null,
    trickNo: r.trick_no ?? 0,
    wishRank: r.wish_rank ?? null,
    pendingDragonSeat: r.pending_dragon_seat ?? null,
    outOrder: r.out_order ?? [],
  };
  S.game.players = (raw.players || [])
    .slice()
    .sort((a, b) => a.seat - b.seat)
    .map((p) => ({
      seat: p.seat,
      userId: p.user_id,
      nickname: p.nickname,
      handCount: p.hand_count,
      tichu: p.tichu === 200 ? 2 : p.tichu === 100 ? 1 : 0,
      grandDecided: !!p.grand_decided,
      exchangeDone: !!p.exchange_done,
      takenPoints: p.taken_points,
    }));
  S.game.trick = (raw.trick || []).map((p) => ({
    seat: p.seat,
    cards: p.cards,
    ctype: p.ctype,
    power: p.power,
    isPass: !!p.is_pass,
  }));
  const me = S.game.players.find((p) => S.session && p.userId === S.session.user.id);
  if (me) S.my.seat = me.seat;
  const h = raw.hand || {};
  S.my.hand = h.cards || [];
  S.my.hidden6 = h.hidden6 || [];
  S.my.received = h.received || [];
  if (S.game.round.id !== prevRoundId) {
    S.my.selection = [];
    S.my.exchange = { left: null, partner: null, right: null };
    S.ui.scoreModalDismissedRound = null;
  }
  (raw.events || []).forEach((ev) => S.log.push(ev));
}

async function refreshGameState() {
  if (!S.game.id) return;
  try {
    const raw = await getState(S.game.id);
    applySnapshot(raw);
    draw();
  } catch (e) {
    setError(e);
  }
}

function scheduleRefresh() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refreshGameState();
  }, 50);
}

function subscribeGame() {
  unsubGame = gameChannel(S.game.id, {
    onGameUpdate(row) {
      if ((row.version ?? 0) > S.game.version) scheduleRefresh();
    },
    onEvent(row) {
      S.log.push(row);
      if ((row.version ?? 0) > S.game.version) scheduleRefresh();
    },
    onHand(row) {
      if (S.session && row.user_id === S.session.user.id) {
        S.my.hand = row.cards || [];
        S.my.hidden6 = row.hidden6 || [];
        S.my.received = row.received || [];
        draw();
      }
    },
  });
}
function unsubscribeGame() {
  if (unsubGame) {
    unsubGame.unsubscribe();
    unsubGame = null;
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  checkForUpdate();
  if (S.screen === "game") refreshGameState();
});

// ---------- 손패 선택 / 교환 슬롯 ----------
el("my-hand").addEventListener("click", (e) => {
  const cardEl = e.target.closest(".card-t");
  if (!cardEl) return;
  const c = Number(cardEl.dataset.card);
  if (S.game.round.phase === "exchange") {
    const order = ["left", "partner", "right"];
    const slot = order.find((k) => S.my.exchange[k] == null);
    if (slot) {
      S.my.exchange[slot] = c;
      draw();
    }
  } else {
    const i = S.my.selection.indexOf(c);
    if (i >= 0) S.my.selection.splice(i, 1);
    else S.my.selection.push(c);
    draw();
  }
});

el("exchange-slots").addEventListener("click", (e) => {
  const slotEl = e.target.closest(".exchange-slot");
  if (!slotEl) return;
  const key = slotEl.dataset.target;
  if (S.my.exchange[key] != null) {
    S.my.exchange[key] = null;
    draw();
  }
});

el("btn-exchange-ok").addEventListener("click", async () => {
  const { left, partner, right } = S.my.exchange;
  if (left == null || partner == null || right == null) return;
  try {
    await rpc("submit_exchange", {
      p_round: S.game.round.id,
      p_left: left,
      p_partner: partner,
      p_right: right,
    });
    S.my.exchange = { left: null, partner: null, right: null };
    await refreshGameState();
  } catch (err) {
    setError(err);
  }
});

// ---------- 그랜드 티츄 ----------
async function decideGrand(call) {
  try {
    await rpc("decide_grand", { p_round: S.game.round.id, p_call: call });
    await refreshGameState();
  } catch (err) {
    setError(err);
  }
}
el("btn-grand-yes").addEventListener("click", () => decideGrand(true));
el("btn-grand-no").addEventListener("click", () => decideGrand(false));

// ---------- 티츄 ----------
el("btn-tichu").addEventListener("click", async () => {
  try {
    await rpc("call_tichu", { p_round: S.game.round.id });
    await refreshGameState();
  } catch (err) {
    setError(err);
  }
});

// ---------- 용 상납 ----------
async function giftDragon(seat) {
  try {
    await rpc("gift_dragon", { p_round: S.game.round.id, p_to_seat: seat });
    await refreshGameState();
  } catch (err) {
    setError(err);
  }
}
el("btn-dragon-left").addEventListener("click", () => giftDragon((S.my.seat + 3) % 4));
el("btn-dragon-right").addEventListener("click", () => giftDragon((S.my.seat + 1) % 4));

// ---------- 내기 / 소원 / 패스 ----------
function currentTopPlay() {
  const trick = S.game.trick;
  for (let i = trick.length - 1; i >= 0; i--) {
    if (!trick[i].isPass) return trick[i];
  }
  return null;
}

async function submitPlay(cards, wish) {
  try {
    await rpc("play_cards", { p_round: S.game.round.id, p_cards: cards, p_wish: wish });
    S.my.selection = [];
    await refreshGameState();
  } catch (err) {
    setError(err);
  }
}

function openWishOverlay(sel) {
  pendingPlaySelection = sel;
  const box = el("wish-buttons");
  box.innerHTML = "";
  const labels = { 11: "J", 12: "Q", 13: "K", 14: "A" };
  for (let rank = 2; rank <= 14; rank++) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = labels[rank] || String(rank);
    b.addEventListener("click", () => {
      const sel2 = pendingPlaySelection;
      closeWishOverlay();
      submitPlay(sel2, rank);
    });
    box.appendChild(b);
  }
  el("overlay-wish").classList.remove("hidden");
}
function closeWishOverlay() {
  el("overlay-wish").classList.add("hidden");
  pendingPlaySelection = null;
}
el("btn-wish-skip").addEventListener("click", () => {
  const sel = pendingPlaySelection;
  closeWishOverlay();
  submitPlay(sel, null);
});

el("btn-play").addEventListener("click", () => {
  const sel = S.my.selection.slice();
  if (!sel.length) return;
  const info = classify(sel);
  if (!info) {
    setError("유효한 조합이 아닙니다.");
    return;
  }
  if (sel.includes(MAHJONG)) openWishOverlay(sel);
  else submitPlay(sel, null);
});

el("btn-pass").addEventListener("click", async () => {
  const top = currentTopPlay();
  if (S.game.round.wishRank != null) {
    const topCards = top ? top.cards : null;
    if (wishObliged(S.my.hand, topCards, S.game.round.wishRank)) {
      setError("소원을 충족하는 패를 내야 합니다.");
      return;
    }
  }
  try {
    await rpc("pass_turn", { p_round: S.game.round.id });
    await refreshGameState();
  } catch (err) {
    setError(err);
  }
});

// ---------- 라운드/매치 종료 ----------
el("btn-next-round").addEventListener("click", () => {
  S.ui.scoreModalDismissedRound = S.game.roundNo;
  draw();
});

el("btn-back-lobby").addEventListener("click", () => {
  unsubscribeGame();
  S.room = { id: null, code: null, seats: [null, null, null, null], online: new Set() };
  S.game = {
    id: null,
    version: 0,
    scoreA: 0,
    scoreB: 0,
    roundNo: 0,
    status: null,
    winnerTeam: null,
    round: {
      id: null,
      phase: null,
      turnSeat: null,
      leadSeat: null,
      trickNo: 0,
      wishRank: null,
      pendingDragonSeat: null,
      outOrder: [],
    },
    players: [],
    trick: [],
  };
  S.my = {
    seat: null,
    hand: [],
    hidden6: [],
    received: [],
    selection: [],
    exchange: { left: null, partner: null, right: null },
  };
  S.ui.scoreModalDismissedRound = null;
  S.screen = "connect";
  draw();
});

// ---------- 부팅 ----------
async function boot() {
  const { data } = await getSession();
  await handleSession(data.session);
  onAuth((_event, session) => {
    if (session && (!S.session || session.user.id !== S.session.user.id)) handleSession(session);
    if (!session && S.session) handleSession(null);
  });
}
draw();
boot();

// ---------- 새 버전 감지 ----------
const APP_VERSION = 1;
function reloadForUpdate() {
  location.replace(location.pathname + "?u=" + Date.now());
}
function checkForUpdate() {
  fetch("version.json?ts=" + Date.now(), { cache: "no-store" })
    .then((r) => r.json())
    .then((v) => {
      const info = el("build-info");
      if (info && v.updated) info.textContent = "마지막 업데이트: " + v.updated;
      if (v.version === APP_VERSION) return;
      const idle = S.screen === "auth" || S.screen === "connect";
      const alreadyTried = sessionStorage.getItem("tichu-reloaded") === String(v.version);
      if (idle && !alreadyTried) {
        sessionStorage.setItem("tichu-reloaded", String(v.version));
        reloadForUpdate();
      } else {
        el("update-notice").classList.remove("hidden");
      }
    })
    .catch(() => {});
}
el("btn-update").addEventListener("click", reloadForUpdate);
checkForUpdate();
setInterval(checkForUpdate, 5 * 60 * 1000);

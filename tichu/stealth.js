// 월루모드 — 가짜 엑셀 렌더러 ("재고 현황" 보고서 위장).
// export function renderStealthGame(S): 호출될 때마다 #sheet-grid를 상태로부터 전량 재구성한다
// (omok/app.js buildSheet()와 동일한 기법: 글자행/행번호/명시적 셀 너비/빈 셀로 뷰포트 채우기).
// 리사이즈 시 재호출은 호출부(render.js/app.js) 책임 — 이 함수는 멱등적으로만 동작한다.
//
// 카드 셀 표기: 랭크만(2..10/J/Q/K/A), 수트는 셀 색(조건부서식 톤)으로 구분.
// 특수카드: MJ 마작, DG 개, PH 봉황, DR 용.

import { sortHand, playableBombSet } from "./rules.js?v=7";

const el = (id) => document.getElementById(id);

const RANK_TEXT = { 11: "J", 12: "Q", 13: "K", 14: "A" };
const SPECIAL_TEXT = { 52: "MJ", 53: "DG", 54: "PH", 55: "DR" };

function rankText(c) {
  if (c >= 52) return SPECIAL_TEXT[c] || "??";
  const rank = (c % 13) + 2;
  return RANK_TEXT[rank] || String(rank);
}

function suitClass(c) {
  return c < 52 ? "xs-su" + Math.floor(c / 13) : "xs-special";
}

function colLetter(n) {
  let s = "";
  n++;
  while (n > 0) {
    n--;
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26);
  }
  return s;
}

function lastNonPass(trick) {
  for (let i = trick.length - 1; i >= 0; i--) {
    if (!trick[i].isPass) return trick[i];
  }
  return null;
}

function statusText(S) {
  if (S.game.status === "finished") return "연간 결산 완료";
  const phase = S.game.round.phase;
  const mySeat = S.my.seat;
  const me = mySeat != null ? S.game.players[mySeat] : null;
  let text;
  if (mySeat != null && S.game.round.pendingDragonSeat === mySeat) {
    text = "긴급 이관 대기 · 처리 요망";
  } else if (S.game.round.pendingDragonSeat != null) {
    const p = S.game.players[S.game.round.pendingDragonSeat];
    text = (p ? p.nickname : "타 지점") + " 이관 처리 중";
  } else if (phase === "grand" && me && !me.grandDecided) {
    text = "특별승인 검토 필요";
  } else if (phase === "exchange" && me && !me.exchangeDone) {
    text = "물품 교환 대기 중";
  } else if (phase === "scored") {
    text = "월차 정산 대기 · 결과 확인 요망";
  } else {
    const myTurn = S.game.round.turnSeat === mySeat;
    const turnPlayer = S.game.players[S.game.round.turnSeat];
    text = myTurn
      ? "검수 대기 1건 · 입력 요망"
      : turnPlayer
      ? turnPlayer.nickname + "님 검수 진행 중"
      : "";
  }
  if (phase !== "scored" && S.game.status !== "finished") {
    if (me && me.tichu > 0) {
      text += me.tichu === 2 ? " · 내 초긴급 발주 진행" : " · 내 긴급 발주 진행";
    } else if ((S.game.players || []).some((p) => p.tichu > 0)) {
      text += " · 긴급 발주 접수";
    }
  }
  return text;
}

function deadlineSeconds(S) {
  const dl = S.game.round && S.game.round.turnDeadline;
  if (!dl || S.game.round.phase !== "play") return null;
  const ms = new Date(dl).getTime() - Date.now();
  if (!isFinite(ms)) return null;
  return Math.max(0, Math.round(ms / 1000));
}

const ITEM_COLS = 14;

// 고정 행 인덱스
const ROW_TITLE = 0;
const ROW_NOTE = 1;
const ROW_STATUS = 2;
const ROW_OPP_SECTION = 3;
const ROW_OPP_HEADER = 4;
const ROW_OPP_START = 5; // 5,6,7 (좌/건너편/우)
const ROW_TRICK_SECTION = 8;
const ROW_TRICK_INFO = 9;
const ROW_TRICK_ITEMS = 10;
const ROW_HAND_SECTION = 11;
const ROW_HAND_INFO = 12;
const ROW_HAND_ITEMS = 13;
const ROW_BTN = 14;

export function stealthButtonLabels(on) {
  const map = {
    "btn-play": ["내기", "승인"],
    "btn-pass": ["패스", "보류"],
    "btn-tichu": ["스몰 티츄", "긴급"],
  };
  for (const id in map) {
    const btn = el(id);
    if (btn) btn.textContent = on ? map[id][1] : map[id][0];
  }
}

export function renderStealthGame(S) {
  const grid = el("sheet-grid");
  if (!grid) return;

  const ROW_H = 25,
    ROWNUM_W = 32,
    LABEL_W = 96,
    ITEM_W = 64,
    CELL_W = 90;

  // 버튼이 이전 그리드 안에 있으면 innerHTML 교체 때 파괴되므로 먼저 대피
  const stash = el("sheet-stash");
  const btnPlay = el("btn-play");
  const btnPass = el("btn-pass");
  const btnTichu = el("btn-tichu");
  if (stash && btnPlay) stash.appendChild(btnPlay);
  if (stash && btnPass) stash.appendChild(btnPass);
  if (stash && btnTichu) stash.appendChild(btnTichu);

  const hand = sortHand(S.my.hand || []);
  const rowBtn = ROW_BTN;
  const fixedRowsTotal = rowBtn + 1;

  const fillerCols = Math.max(
    2,
    Math.ceil((window.innerWidth - ROWNUM_W - LABEL_W - ITEM_COLS * ITEM_W) / CELL_W) + 1
  );
  const totalCols = 1 + ITEM_COLS + fillerCols;
  const totalRows = Math.max(fixedRowsTotal + 2, Math.ceil(window.innerHeight / ROW_H) + 2);

  let html = '<tr class="xl-letters"><th class="xl-corner"></th>';
  for (let c = 0; c < totalCols; c++) {
    const w = c === 0 ? LABEL_W : c <= ITEM_COLS ? ITEM_W : CELL_W;
    html += `<th style="width:${w}px">${colLetter(c)}</th>`;
  }
  html += "</tr>";
  for (let r = 1; r <= totalRows; r++) {
    html += `<tr><td class="xl-rownum">${r}</td>${"<td></td>".repeat(totalCols)}</tr>`;
  }

  grid.innerHTML = html;
  el("sheet").style.width = ROWNUM_W + LABEL_W + ITEM_COLS * ITEM_W + fillerCols * CELL_W + "px";

  const rows = Array.from(grid.rows).slice(1);
  const cell = (r, c) => rows[r].cells[1 + c];

  // 품목코드 행 전용: 품목 열 구간(B..)을 셀 병합해 하나로 만들고, 그 안에
  // 좁은 칩 셀을 그린다 — 다른 행들의 열 폭에 영향을 주지 않기 위한 장치.
  const mergeItemCols = (r) => {
    const td = rows[r].cells[2]; // [0]=행번호, [1]=라벨 열, [2]=첫 품목 열
    td.colSpan = ITEM_COLS;
    td.className = "xs-item-strip";
    for (let i = 0; i < ITEM_COLS - 1; i++) rows[r].cells[3].remove();
    return td;
  };
  const cardChip = (c, clickable) => {
    const s = document.createElement("span");
    s.textContent = rankText(c);
    s.className = "xs-chip xs-item xs-rank-cell " + suitClass(c) + (clickable ? " xs-clickable" : "");
    if (clickable) s.dataset.card = String(c);
    return s;
  };

  // ---- 제목/메모 ----
  cell(ROW_TITLE, 0).textContent = "월간 재고 현황";
  cell(ROW_TITLE, 0).className = "xl-title-cell";

  cell(ROW_NOTE, 0).textContent = "기준일: 2026-08 · 단위: EA";
  cell(ROW_NOTE, 0).className = "xl-note";

  const myTeam = S.my.seat != null ? S.my.seat % 2 : 0;
  const aCell = cell(ROW_NOTE, 10);
  aCell.textContent = "A라인 " + S.game.scoreA;
  aCell.className = myTeam === 0 ? "xl-legend-me" : "xl-legend-op";
  const bCell = cell(ROW_NOTE, 11);
  bCell.textContent = "B라인 " + S.game.scoreB;
  bCell.className = myTeam === 1 ? "xl-legend-me" : "xl-legend-op";

  // ---- 비고(상태) / 처리 기한 ----
  cell(ROW_STATUS, 0).textContent = "비고";
  cell(ROW_STATUS, 0).className = "xl-label";
  const status = cell(ROW_STATUS, 1);
  const deadlineCellRef = cell(ROW_STATUS, 7); // colSpan으로 인덱스가 밀리기 전에 미리 참조 확보
  status.textContent = statusText(S);
  status.className = "xl-status-cell";
  status.colSpan = 6;
  for (let i = 0; i < 5; i++) rows[ROW_STATUS].cells[1 + 2].remove();

  const deadline = deadlineSeconds(S);
  if (deadline != null) {
    deadlineCellRef.textContent = "처리 기한 " + deadline + "초";
    deadlineCellRef.className = "xl-note";
  }

  // ---- 지점별 잔여 (상대 3명) ----
  cell(ROW_OPP_SECTION, 0).textContent = "지점별 잔여";
  cell(ROW_OPP_SECTION, 0).className = "xs-section";

  cell(ROW_OPP_HEADER, 0).textContent = "구분";
  cell(ROW_OPP_HEADER, 0).className = "xl-label";
  cell(ROW_OPP_HEADER, 1).textContent = "닉네임";
  cell(ROW_OPP_HEADER, 1).className = "xl-label";
  cell(ROW_OPP_HEADER, 2).textContent = "잔여";
  cell(ROW_OPP_HEADER, 2).className = "xl-label";
  cell(ROW_OPP_HEADER, 3).textContent = "상태";
  cell(ROW_OPP_HEADER, 3).className = "xl-label";

  const mySeat = S.my.seat ?? 0;
  const order = [(mySeat + 3) % 4, (mySeat + 2) % 4, (mySeat + 1) % 4]; // 좌/건너편/우
  const opLabels = ["좌측 지점", "건너편 지점", "우측 지점"];
  order.forEach((seat, i) => {
    const p = S.game.players[seat];
    const r = ROW_OPP_START + i;
    cell(r, 0).textContent = opLabels[i];
    cell(r, 0).className = "xl-label";
    cell(r, 1).textContent = p ? p.nickname : "-";
    cell(r, 2).textContent = p ? p.handCount + "장" : "-";
    const st = cell(r, 3);
    st.textContent = p && p.tichu === 2 ? "초긴급" : p && p.tichu === 1 ? "긴급" : "";
    st.className = p && p.tichu ? "xs-urgent" : "";
  });

  // ---- 금주 입고 내역 (마지막 유효 플레이) ----
  cell(ROW_TRICK_SECTION, 0).textContent = "금주 입고 내역";
  cell(ROW_TRICK_SECTION, 0).className = "xs-section";

  const top = lastNonPass(S.game.trick || []);
  const fromPlayer = top ? S.game.players[top.seat] : null;
  cell(ROW_TRICK_INFO, 0).textContent = "입고처";
  cell(ROW_TRICK_INFO, 0).className = "xl-label";
  cell(ROW_TRICK_INFO, 1).textContent = fromPlayer ? fromPlayer.nickname : "-";
  cell(ROW_TRICK_INFO, 2).textContent = "품목수";
  cell(ROW_TRICK_INFO, 2).className = "xl-label";
  cell(ROW_TRICK_INFO, 3).textContent = top ? top.cards.length + "건" : "-";

  cell(ROW_TRICK_ITEMS, 0).textContent = "품목코드";
  cell(ROW_TRICK_ITEMS, 0).className = "xl-label";
  const trickTd = mergeItemCols(ROW_TRICK_ITEMS);
  if (top && top.cards && top.cards.length) {
    top.cards.forEach((c) => trickTd.appendChild(cardChip(c, false)));
  } else {
    trickTd.textContent = "입고 내역 없음";
    trickTd.className = "xl-note";
  }

  // ---- 담당 재고 목록 (내 손패, 가로 한 줄 — 랭크 표기, 수트는 셀 색) ----
  cell(ROW_HAND_SECTION, 0).textContent = "담당 재고 목록";
  cell(ROW_HAND_SECTION, 0).className = "xs-section";

  const selection = new Set(S.my.selection || []);
  cell(ROW_HAND_INFO, 0).textContent = "보유";
  cell(ROW_HAND_INFO, 0).className = "xl-label";
  cell(ROW_HAND_INFO, 1).textContent = hand.length + "건";
  cell(ROW_HAND_INFO, 2).textContent = "선택";
  cell(ROW_HAND_INFO, 2).className = "xl-label";
  cell(ROW_HAND_INFO, 3).textContent = selection.size + "건";

  cell(ROW_HAND_ITEMS, 0).textContent = "품목코드";
  cell(ROW_HAND_ITEMS, 0).className = "xl-label";
  const handTd = mergeItemCols(ROW_HAND_ITEMS);
  if (hand.length === 0) {
    handTd.textContent = "보유 재고 없음";
    handTd.className = "xl-note";
  } else {
    const bombSet =
      S.game.round.phase === "play" && S.game.round.pendingDragonSeat == null && S.my.seat != null
        ? playableBombSet(hand, top ? top.cards : null, S.game.round.turnSeat === S.my.seat)
        : new Set();
    hand.forEach((c) => {
      const chip = cardChip(c, true);
      if (selection.has(c)) chip.classList.add("xl-sel");
      if (bombSet.has(c)) chip.classList.add("xs-bomb");
      handTd.appendChild(chip);
    });
  }

  // ---- 조작 버튼 재부모화 ----
  cell(rowBtn, 0).textContent = "처리";
  cell(rowBtn, 0).className = "xl-label";
  cell(rowBtn, 1).className = "xl-btn-cell";
  if (btnPlay) cell(rowBtn, 1).appendChild(btnPlay);
  cell(rowBtn, 2).className = "xl-btn-cell";
  if (btnPass) cell(rowBtn, 2).appendChild(btnPass);
  cell(rowBtn, 3).className = "xl-btn-cell";
  if (btnTichu) cell(rowBtn, 3).appendChild(btnTichu);
  stealthButtonLabels(true);
}

// 손패 셀 클릭 → 선택 토글 이벤트 발행 (app.js가 구독해 S.my.selection을 갱신).
// #sheet-grid는 index.html에 정적으로 존재하므로 모듈 로드 시 1회만 등록하면 된다.
el("sheet-grid") &&
  el("sheet-grid").addEventListener("click", (e) => {
    const node = e.target.closest("[data-card]");
    if (!node) return;
    const card = Number(node.dataset.card);
    window.dispatchEvent(new CustomEvent("stealth-card-toggle", { detail: { card } }));
  });

/* ===== EOS DICE 單機版 =====
 * 動畫核心思路:
 * 1. 先用 CSPRNG 決定結果點數,反推「該面朝向鏡頭」的目標角度
 * 2. 最終旋轉 = 目標角度 + N×360°(整數圈),用 easeOutCubic 一條曲線跑完
 *    → 骰子從高速翻滾自然減速、精準停在目標面,不需要任何「對齊跳幀」
 * 3. 位移:從畫面上方墜落(重力加速)→ 多次彈跳(高度遞減)→ 落定
 *    落地瞬間 squash 壓扁回彈,影子隨高度縮放
 * 4. 全程只寫 transform / opacity(GPU 合成層),rAF 驅動 → 60fps
 */

// ===== 常數 =====
const ODDS_MODE1 = 1.95;        // 玩法一結算賠率
const ODDS_MODE1_SHOW = 1.96;   // 玩法一平時顯示(封盤時 1.96↔1.95 跳動)
const ODDS_MODE2 = 6.95;        // 玩法二:猜中獎號碼
const ROLL_DURATION = 2400;

// 讓某個點數面「朝上」所需的立方體旋轉(deg)
// 結果以最上面那一面為準(外層 .dice-tilt 傾斜後頂面清楚可見)
// 面的擺放見 style.css:對面和為 7
const FACE_ROT = {
  1: { x: 90,  y: 0 },
  2: { x: 180, y: 0 },
  3: { x: 90,  y: -90 },
  4: { x: 90,  y: 90 },
  5: { x: 0,   y: 0 },
  6: { x: -90, y: 0 },
};

const MODE1_CHECK = {
  big:   n => n >= 4,
  small: n => n <= 3,
  odd:   n => n % 2 === 1,
  even:  n => n % 2 === 0,
};

// ===== 狀態 =====
const state = {
  balance: 100,
  wins: 0,
  losses: 0,
  totalPayout: 0, // 總結:累計派彩
  unit: 0.5,
  count: 1,
  pick1: null,    // 'big' | 'small' | 'odd' | 'even' | null
  pick2: null,    // 1~6 | null
  rolling: false,
  rot: { x: 0, y: 0, z: 0 }, // 骰子目前累積角度(保持連續,不跳幀)
};

// 讀取存檔
try {
  const saved = JSON.parse(localStorage.getItem('eosdice') || 'null');
  if (saved) {
    state.balance = saved.balance ?? 100;
    state.wins = saved.wins ?? 0;
    state.losses = saved.losses ?? 0;
    state.totalPayout = saved.totalPayout ?? 0;
  }
} catch (e) { /* 存檔損毀就用預設值 */ }

function save() {
  localStorage.setItem('eosdice', JSON.stringify({
    balance: state.balance, wins: state.wins,
    losses: state.losses, totalPayout: state.totalPayout,
  }));
}

// ===== DOM =====
const $ = id => document.getElementById(id);
const diceEl = $('dice');
const wrapEl = $('diceWrap');
const shadowEl = $('diceShadow');
const overlayEl = $('resultOverlay');

// ===== 亂數(CSPRNG + 拒絕取樣,無偏差) =====
function rollResult() {
  const buf = new Uint8Array(1);
  do { crypto.getRandomValues(buf); } while (buf[0] >= 252);
  return (buf[0] % 6) + 1;
}

// ===== 緩動 =====
const easeOutCubic = t => 1 - Math.pow(1 - t, 3);
const easeOutQuad = t => 1 - (1 - t) * (1 - t);

// ===== 骰子滾動動畫 =====
const REST_Y = 300; // 落定時骰子頂端的畫面位置(畫面中央)

function animateRoll(result, onDone) {
  const DROP_H = REST_Y + 90; // 從畫面外上方進場
  // 垂直:墜落(重力加速)→ 拋物線彈跳,高度遞減模擬能量衰減
  const DROP = { p0: 0.00, p1: 0.20 };
  const segs = [
    { p0: 0.20, p1: 0.44, h: 130 },
    { p0: 0.44, p1: 0.64, h: 55 },
    { p0: 0.64, p1: 0.81, h: 22 },
    { p0: 0.81, p1: 0.92, h: 8 },
    { p0: 0.92, p1: 1.00, h: 0 },
  ];
  // 水平:撞擊兩次 app 畫面左右邊緣後回中央落定
  const HIT1 = 0.30, HIT2 = 0.66;
  const W = document.querySelector('.app').clientWidth / 2 - 44; // 邊緣位置(含傾斜投影寬度)
  const dir = Math.random() < 0.5 ? 1 : -1; // 每局隨機先撞哪邊

  // 終點角度 = 目標面角度 + 整數圈,且一定比目前角度多轉 3~4 圈
  // (外層 .dice-tilt 固定 45° 傾斜,落定時自然呈現三面視角)
  const target = FACE_ROT[result];
  const fullTurns = from => 360 * (Math.ceil(from / 360) + 3 + (Math.random() < 0.5 ? 0 : 1));
  const end = {
    x: target.x + fullTurns(state.rot.x - target.x),
    y: target.y + fullTurns(state.rot.y - target.y),
    z: 360 * 2 * (Math.random() < 0.5 ? 1 : -1), // z 整數圈,落定才不歪
  };
  const start = { ...state.rot };

  // 先定位到畫面外上方再顯示,避免進場瞬間閃現
  wrapEl.style.transform = `translate3d(0px, ${REST_Y - DROP_H}px, 0)`;
  shadowEl.style.transition = '';
  wrapEl.classList.add('active');

  const t0 = performance.now();
  let lastSegIdx = -1;
  let floorContactAt = -1; // 落地瞬間 → 垂直壓扁
  let wallContactAt = -1;  // 撞牆瞬間 → 水平壓扁
  let wallHits = 0;

  function frame(now) {
    const p = Math.min((now - t0) / ROLL_DURATION, 1);

    // --- 旋轉:一條 easeOut 曲線,終點正好是目標面 ---
    const re = easeOutCubic(p);
    const rx = start.x + (end.x - start.x) * re;
    const ry = start.y + (end.y - start.y) * re;
    const rz = start.z + (end.z - start.z) * re;
    diceEl.style.transform = `rotateX(${rx}deg) rotateY(${ry}deg) rotateZ(${rz}deg)`;

    // --- 垂直位置 ---
    let y = 0;
    if (p < DROP.p1) {
      // 墜落:等加速度,落地瞬間速度最大
      const q = p / DROP.p1;
      y = DROP_H * (1 - q * q);
    } else {
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        if (p >= s.p0 && p <= s.p1) {
          const q = (p - s.p0) / (s.p1 - s.p0);
          y = s.h * 4 * q * (1 - q); // 拋物線
          if (i !== lastSegIdx) { lastSegIdx = i; floorContactAt = now; } // 落地
          break;
        }
      }
    }

    // --- 水平位置:兩次撞畫面邊緣反彈 ---
    let x;
    if (p < HIT1) {
      x = dir * W * (p / HIT1);
    } else if (p < HIT2) {
      if (wallHits < 1) { wallHits = 1; wallContactAt = now; } // 撞第一面邊緣
      x = dir * (W - 2 * W * ((p - HIT1) / (HIT2 - HIT1)));
    } else {
      if (wallHits < 2) { wallHits = 2; wallContactAt = now; } // 撞第二面邊緣
      x = dir * (-W + W * easeOutQuad((p - HIT2) / (1 - HIT2)));
    }

    // --- squash:落地→垂直壓扁;撞牆→水平壓扁(各自指數回彈) ---
    const fSq = floorContactAt > 0 ? 0.16 * Math.exp(-(now - floorContactAt) / 75) : 0;
    const wSq = wallContactAt > 0 ? 0.18 * Math.exp(-(now - wallContactAt) / 75) : 0;
    const sx = 1 + fSq * 0.6 - wSq;
    const sy = 1 - fSq + wSq * 0.4;
    wrapEl.style.transform =
      `translate3d(${x}px, ${REST_Y - y}px, 0) scale(${sx}, ${sy})`;

    // --- 影子:離地越高越小越淡,跟隨水平位置 ---
    const air = Math.min(y / 140, 1);
    shadowEl.style.transform = `translateX(${x}px) scale(${1.15 - air * 0.6})`;
    shadowEl.style.opacity = String(0.55 - air * 0.45);

    if (p < 1) {
      requestAnimationFrame(frame);
    } else {
      state.rot = end;
      onDone();
    }
  }
  requestAnimationFrame(frame);
}

// ===== 賠率跳動(封盤時 1.96 ↔ 1.95) =====
let oddsTimer = null;
function startOddsFlicker() {
  const el = $('oddsModeOne');
  oddsTimer = setInterval(() => {
    el.textContent = Math.random() < 0.5 ? '1.95' : '1.96';
  }, 160);
}
function stopOddsFlicker() {
  clearInterval(oddsTimer);
  $('oddsModeOne').textContent = ODDS_MODE1_SHOW.toFixed(2);
}

// ===== UI 更新 =====
function fmt(n) { return n.toFixed(2); }

function refreshStats() {
  $('statWin').textContent = state.wins;
  $('statLose').textContent = state.losses;
  $('statBalance').textContent = fmt(state.balance);
  $('statPayout').textContent = fmt(state.totalPayout) + ' USD';
}

function selectionCount() {
  return (state.pick1 ? 1 : 0) + (state.pick2 ? 1 : 0);
}
function totalBet() {
  return state.unit * state.count * selectionCount();
}

function refreshBet() {
  $('betTotal').textContent = fmt(totalBet());
  $('countValue').textContent = state.count;
  $('statBet').textContent = `${selectionCount() * state.count} / ${fmt(totalBet())} USD`;
  // 選中選項右上角的注數小圓圈
  document.querySelectorAll('.opt').forEach(el => {
    el.querySelector('.count-badge').textContent =
      el.classList.contains('selected') ? state.count : '';
  });
  $('confirmBtn').disabled =
    state.rolling || selectionCount() === 0 || totalBet() > state.balance;
}

function setLocked(locked) {
  document.querySelectorAll('.opt, .unit, .stepper button, #confirmBtn')
    .forEach(el => { el.disabled = locked; });
  refreshBet();
}

function clearRound() {
  state.pick1 = null;
  state.pick2 = null;
  document.querySelectorAll('.opt.selected, .opt.hit')
    .forEach(el => el.classList.remove('selected', 'hit'));
  overlayEl.classList.remove('show');
  // 骰子與影子淡出退場
  wrapEl.classList.remove('active');
  shadowEl.style.transition = 'opacity .3s';
  shadowEl.style.opacity = '0';
  refreshBet();
}

// ===== 開獎流程 =====
function confirmBet() {
  if (state.rolling || selectionCount() === 0) return;
  const total = totalBet();
  if (total > state.balance) return;

  state.rolling = true;
  state.balance -= total;
  refreshStats();
  setLocked(true);
  $('rollStatus').classList.add('show');
  startOddsFlicker();

  const result = rollResult();

  animateRoll(result, () => {
    $('rollStatus').classList.remove('show');
    stopOddsFlicker();

    // 結算
    const stake = state.unit * state.count;
    let payout = 0;
    const hitEls = [];
    const hitOdds = [];
    if (state.pick1 && MODE1_CHECK[state.pick1](result)) {
      payout += stake * ODDS_MODE1;
      hitOdds.push(ODDS_MODE1);
      hitEls.push(document.querySelector(`#modeOneOptions [data-bet="${state.pick1}"]`));
    }
    if (state.pick2 && state.pick2 === result) {
      payout += stake * ODDS_MODE2;
      hitOdds.push(ODDS_MODE2);
      hitEls.push(document.querySelector(`#modeTwoOptions [data-bet="${state.pick2}"]`));
    }
    payout = Math.round(payout * 100) / 100;

    const won = payout > 0;
    state.balance += payout;
    state.totalPayout += payout;
    won ? state.wins++ : state.losses++;
    save();
    refreshStats();

    // 結果展示
    setTimeout(() => {
      hitEls.forEach(el => el && el.classList.add('hit'));
      const ribbon = $('resultRibbon');
      ribbon.classList.toggle('lose', !won);
      $('resultText').textContent = won ? '恭喜中獎' : '未中獎';
      $('resultFormula').textContent = won
        ? `單注 ${state.unit} × 注數 ${state.count} × 賠率 ${hitOdds.join(' + ')}`
        : `開出點數:${result}`;
      $('resultPayout').textContent = won ? `🏆 +${fmt(payout)}` : `−${fmt(total)}`;
      $('resultPayout').className = 'payout' + (won ? '' : ' lose');
      overlayEl.classList.add('show');

      // 結算動畫結束 → 重置回下一局初始狀態
      setTimeout(() => {
        clearRound();
        state.rolling = false;
        setLocked(false);
      }, 2400);
    }, 280);
  });
}

// ===== 事件綁定 =====
$('modeOneOptions').addEventListener('click', e => {
  const btn = e.target.closest('.opt');
  if (!btn || state.rolling) return;
  const bet = btn.dataset.bet;
  state.pick1 = state.pick1 === bet ? null : bet;
  document.querySelectorAll('#modeOneOptions .opt')
    .forEach(el => el.classList.toggle('selected', el.dataset.bet === state.pick1));
  refreshBet();
});

$('modeTwoOptions').addEventListener('click', e => {
  const btn = e.target.closest('.opt');
  if (!btn || state.rolling) return;
  const bet = Number(btn.dataset.bet);
  state.pick2 = state.pick2 === bet ? null : bet;
  document.querySelectorAll('#modeTwoOptions .opt')
    .forEach(el => el.classList.toggle('selected', Number(el.dataset.bet) === state.pick2));
  refreshBet();
});

$('unitGroup').addEventListener('click', e => {
  const btn = e.target.closest('.unit');
  if (!btn || state.rolling) return;
  state.unit = Number(btn.dataset.unit);
  document.querySelectorAll('.unit')
    .forEach(el => el.classList.toggle('active', el === btn));
  refreshBet();
});

$('countMinus').addEventListener('click', () => {
  if (state.rolling) return;
  state.count = Math.max(1, state.count - 1);
  refreshBet();
});
$('countPlus').addEventListener('click', () => {
  if (state.rolling) return;
  state.count = Math.min(10, state.count + 1);
  refreshBet();
});

$('confirmBtn').addEventListener('click', confirmBet);

// 破產救濟:餘額不足最小注時補滿
setInterval(() => {
  if (!state.rolling && state.balance < 0.1) {
    state.balance = 100;
    save();
    refreshStats();
    refreshBet();
  }
}, 1000);

// ===== 初始化 =====
refreshStats();
refreshBet();
// 骰子待機時隱藏,開獎才進場;給一個隨機起始角度
state.rot = { ...FACE_ROT[rollResult()], z: 0 };
diceEl.style.transform =
  `rotateX(${state.rot.x}deg) rotateY(${state.rot.y}deg) rotateZ(0deg)`;

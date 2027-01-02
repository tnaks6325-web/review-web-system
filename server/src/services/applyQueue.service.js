// ═══════════════════════════════════════════════════════════════════════════
// 참여 신청 대기열 — 기다리는 신청이 DB 연결을 쥐지 않게 한다 (결정 571)
//
// 같은 공고의 신청은 공고 행 FOR UPDATE 하나로 줄을 선다. 그 줄을 DB 안에서 서면 기다리는 사람마다 연결 1개를
// 쥐고 있어, 정원 200 공고가 열리는 순간 풀이 바닥나고 다른 화면·구매양식까지 멈췄다(2027-01-02 07:00).
// 여기서는 **연결을 빌리기 전에** 프로세스 안에서 공고별 선입선출 줄을 세운다.
//
// ★ 판정 권한은 그대로 DB 행 잠금에 있다 — 이 줄은 「누가 연결을 쥐는가」만 정한다(서버가 여러 대여도 초과 모집은 없다).
// ★ 자리는 어떤 끝(응답·예외·ROLLBACK·연결 실패)에서도 반드시 돌려준다 — release 를 finally 에서 부른다.
// ★ 기다리는 동안 떠난 사람은 건너뛴다(떠난 사람 앞으로 자리를 잡지 않는다).
// ═══════════════════════════════════════════════════════════════════════════
const settings = {
  perCampaign: 2,     // 한 공고에서 동시에 트랜잭션에 들어가는 신청 수(1이 잠금 안, 1이 바로 뒤에서 대기)
  // 이보다 오래 기다리면 503 apply_busy(아무것도 쓰지 않는다). 참여 화면은 15초에 요청을 끊고 서버에 자리를 묻는다
  // (campaign.html _CAMP_FETCH_TIMEOUT_MS) — 그보다 짧아야 이 답이 화면에 닿고, 남는 3초는 트랜잭션 몫이다.
  waitMs: 12000,
};

const lanes = new Map();   // campaignId → { active, queue: [waiter] } · 비면 지운다

function _gone(res) {
  return !!(res && (res.destroyed || res.writableEnded || (res.socket && res.socket.destroyed)));
}

function _drop(key, lane) {
  if (!lane.active && !lane.queue.length && lanes.get(key) === lane) lanes.delete(key);
}

function _granted(key, lane) {
  lane.active += 1;
  let done = false;
  return {
    ok: true,
    release() {
      if (done) return;
      done = true;
      lane.active -= 1;
      while (lane.active < settings.perCampaign && lane.queue.length) {
        const next = lane.queue.shift();
        next.settle(_gone(next.res) ? { ok: false, gone: true } : _granted(key, lane));
      }
      _drop(key, lane);
    },
  };
}

/**
 * 그 공고의 차례를 기다린다. res 는 손님이 떠났는지 보는 데만 쓴다.
 * @returns {Promise<{ok:true, release:Function}|{ok:false, gone?:true, timeout?:true}>}
 */
function enter(campaignId, res) {
  if (_gone(res)) return Promise.resolve({ ok: false, gone: true });
  const key = String(campaignId);
  let lane = lanes.get(key);
  if (!lane) { lane = { active: 0, queue: [] }; lanes.set(key, lane); }
  if (lane.active < settings.perCampaign && !lane.queue.length) return Promise.resolve(_granted(key, lane));
  return new Promise((resolve) => {
    const waiter = { res };
    const leave = (result) => {
      const at = lane.queue.indexOf(waiter);
      if (at < 0) return;             // 이미 차례가 왔거나 빠졌다
      lane.queue.splice(at, 1);
      waiter.settle(result);
      _drop(key, lane);
    };
    const onClose = () => leave({ ok: false, gone: true });
    waiter.settle = (result) => {
      clearTimeout(waiter.timer);
      if (res && typeof res.removeListener === 'function') res.removeListener('close', onClose);
      resolve(result);
    };
    waiter.timer = setTimeout(() => leave({ ok: false, timeout: true }), settings.waitMs);
    if (res && typeof res.once === 'function') res.once('close', onClose);
    lane.queue.push(waiter);
  });
}

/** 시험·진단용 — 공고별 { active, waiting } */
function snapshot() {
  return Object.fromEntries([...lanes].map(([k, l]) => [k, { active: l.active, waiting: l.queue.length }]));
}

module.exports = { enter, snapshot, settings };

'use strict';
/**
 * 중복입금 회수 — 리뷰어가 링크로 보는 화면의 조회 (결정 550). 로그인 없음 · GET 만.
 * ★ 열쇠(토큰)는 헤더 x-refund-token 으로만 받는다 — 주소에 남지 않는다.
 * ★ 내려주는 값은 paymentRefund.service.publicView 가 고른 것뿐(완화 금지).
 * ★ 오류는 여기서 끝낸다 — 공용 오류 처리기로 넘기면 요청 정보가 기록에 실릴 수 있다.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { clientIp } = require('../middleware/rateLimit.middleware');
const svc = require('../services/paymentRefund.service');

const router = express.Router();

const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  keyGenerator: (req) => clientIp(req),   // 실제 사용자 주소(프록시 주소 공용 통 방지)
  message: { ok: false, code: 'rate_limited', error: '요청이 너무 잦습니다. 1분 뒤 다시 열어 주세요.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const noStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };

router.get('/', noStore, limiter, async (req, res) => {
  try {
    const view = await svc.publicView(req.get('x-refund-token'));
    if (!view) return res.status(404).json({ ok: false, code: 'not_found', error: '안내를 찾을 수 없습니다.' });
    res.json({ ok: true, ...view });
  } catch (err) {
    if (err && err.code === '42P01') {
      return res.status(503).json({ ok: false, code: 'not_ready', error: '아직 준비 중입니다. 잠시 뒤 다시 열어 주세요.' });
    }
    console.error('[payment-refund] 공개 조회 실패:', err && err.message);
    res.status(500).json({ ok: false, code: 'server_error', error: '지금은 열 수 없습니다. 잠시 뒤 다시 열어 주세요.' });
  }
});

module.exports = router;

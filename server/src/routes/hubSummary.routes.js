/**
 * hubSummary.routes.js — 허브 「광고주 요약 통로」 입구 (`GET /api/hub/advertiser-summary` · 결정 542).
 *
 * ★ 인증 = X-Intake-Key 머리말 하나(기존 인트라넷 입구와 같은 `utils/intakeKey` — 사본 0). 주소(쿼리)에 실린 열쇠는 인정하지 않는다.
 *   서버 쪽 열쇠가 비어 있으면 503 not_configured(설정 누락과 틀린 열쇠를 가른다) — 맞는 머리말을 보내도 마찬가지.
 * ★ 읽기 전용 GET 하나. 받는 인자는 advertiser_id 하나뿐 — 그 밖의 인자는 400 unsupported_param(조용히 무시하지 않는다).
 * ★ 없는 번호는 오류가 아니다(200 · found:false) · 서비스가 던지면 500 internal_error(오류 글을 내보내지 않는다).
 * ★ 모든 응답에 Cache-Control: no-store.
 */
'use strict';

const express = require('express');
const router = express.Router();
const { logger } = require('../utils/logger');
const { requireIntakeKey } = require('../utils/intakeKey');
const svc = require('../services/hubSummary.service');

/** 광고주 번호 형식 — 36자 · 16진수와 하이픈 · 하이픈 정확히 4개 · 문자열 하나(같은 인자를 두 번 보내면 배열이라 거절). */
function validId(v) {
  return typeof v === 'string' && v.length === 36 && /^[0-9A-Fa-f-]{36}$/.test(v) && v.split('-').length === 5;
}

router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!process.env.ORDER_INTAKE_KEY) {
    return res.status(503).json({ ok: false, code: 'not_configured', error: '이 입구는 아직 설정되지 않았습니다.' });
  }
  next();
});
router.use(requireIntakeKey);

router.get('/advertiser-summary', async (req, res) => {
  const extra = Object.keys(req.query || {}).filter(k => k !== 'advertiser_id');
  if (extra.length) {
    return res.status(400).json({ ok: false, code: 'unsupported_param', error: '이번 판이 받지 않는 인자입니다.' });
  }
  const id = req.query ? req.query.advertiser_id : undefined;
  if (!validId(id)) {
    return res.status(400).json({ ok: false, code: 'bad_advertiser_id', error: '광고주 번호 형식이 올바르지 않습니다.' });
  }
  try {
    const body = await svc.summarize(id, { cache: true });
    return res.json(body);
  } catch (e) {
    logger.error(`[hubSummary] 요약 실패: ${e && e.message}`);
    return res.status(500).json({ ok: false, code: 'internal_error', error: '요약을 읽지 못했습니다.' });
  }
});

module.exports = router;

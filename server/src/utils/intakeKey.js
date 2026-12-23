/**
 * intakeKey.js — 인트라넷 서버 ↔ 리뷰웹 서버 공유 비밀(X-Intake-Key = ORDER_INTAKE_KEY) 비교 한 곳.
 * ★ 시간 일정 비교(timingSafeEqual) · 설정값이 비어 있으면 어떤 값도 통과하지 못한다(fail-closed).
 *   오더 입구(order.routes)와 포토 인트라넷 입구(photoIntake.routes · 결정 525)가 같은 함수를 쓴다(사본 0).
 */
'use strict';
const crypto = require('crypto');

function intakeKeyMatches(received, expected) {
  const actual = Buffer.from(String(received || ''));
  const configured = Buffer.from(String(expected || ''));
  return actual.length === configured.length
    && actual.length > 0
    && crypto.timingSafeEqual(actual, configured);
}

/** Express 미들웨어 — X-Intake-Key 헤더만 본다(주소·본문 열쇠는 받지 않는다: 접속 기록·로그에 남는다). 틀리거나 없으면 401. */
function requireIntakeKey(req, res, next) {
  const expected = process.env.ORDER_INTAKE_KEY;
  if (!intakeKeyMatches(req.headers['x-intake-key'], expected)) return res.status(401).json({ ok: false, code: 'unauthorized', error: '인증에 실패했습니다.' });
  next();
}

module.exports = { intakeKeyMatches, requireIntakeKey };

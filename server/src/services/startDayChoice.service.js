'use strict';
/**
 * startDayChoice.service.js — 인트라넷이 오더를 보낼 때 고른 「쉬는 날인 시작일에도 모집할지」 (결정 531 보강 4)
 *
 * 인트라넷에서 보내기 전에 총 인원을 늘린 오더는 리뷰웹이 처음부터 여러 날 오더로 받아 「원래 하루짜리였다」를 알 수 없다.
 * 그래서 인트라넷이 보내는 순간(시작일이 주말·공휴일 + 주말 제외 + 여러 날) 사람에게 묻고 답을 싣는다.
 *
 * 값 = 'open:YYYY-MM-DD'(그날도 모집) · 'rest:YYYY-MM-DD'(다음 영업일부터). ★ 답이 가리키는 날짜가 오더 시작일과 다르면 쓰지 않는다(시작일을 옮긴 옛 답).
 * ★ 새 판정을 세우지 않는다 — 260 의 `work_orders.one_day_open_date` 에만 쓴다(접수 작업표·공고 생성 트리거가 이미 읽는 그 칸).
 */
const pool = require('../db/pool');

/** 요청 값 → { provided:false } | { provided:true, open, date } | { error }. 안 보낸 옛 인트라넷 = provided:false(아무것도 안 한다). */
function normalizeStartDayChoice(raw) {
  if (raw === undefined || raw === null || raw === '') return { provided: false };
  const m = /^(open|rest):(\d{4}-\d{2}-\d{2})$/.exec(String(raw));
  const t = m ? new Date(m[2] + 'T00:00:00Z') : null;
  if (!m || isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== m[2]) return { error: '시작일 모집 여부 값을 읽을 수 없습니다.' };
  return { provided: true, open: m[1] === 'open', date: m[2] };
}

/** 접수·원본 수정이 저장된 뒤 부른다. ★ 요청의 원본 번호가 저장된 번호와 다르면(더 새 수정이 이미 반영됨) 쓰지 않는다. */
async function persistStartDayChoice(workOrderId, choice, requestRevision, db = pool) {
  const asked = Number(requestRevision);
  const { rowCount } = await db.query(
    `UPDATE work_orders SET one_day_open_date = CASE WHEN $2::boolean THEN start_date ELSE NULL END
      WHERE id = $1 AND deleted_at IS NULL AND start_date = $3::date
        AND ($4::int IS NULL OR COALESCE(source_revision, 0) = $4::int)`,
    [String(workOrderId || ''), choice.open, choice.date, Number.isInteger(asked) && asked > 0 ? asked : null]);
  return { applied: rowCount > 0 };
}

module.exports = { normalizeStartDayChoice, persistStartDayChoice };

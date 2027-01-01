'use strict';
/**
 * 작업오더 → 연결된 탭 목록 SQL — 단일 출처 (결정 452 · 539).
 *
 * 한 작업오더의 탭은 여럿일 수 있다(trackb_work_order_links 의 유일 색인은 탭당이지 오더당이 아니다).
 * 순서 = 명시 Track B 링크(id 순) → 직접 연결(work_orders.linked_tab_*). 맨 앞 탭이 「주 탭」이다.
 * 페이백 장부 피드(paybackLedgerFeed.works)와 작업 기준 계약 잇기(workContractLink — 작업오더 id 만 온 요청의 기본 탭)가
 * **같은 순서**로 주 탭을 고르도록 이 한 문장을 같이 쓴다(사본 금지 — 순서가 갈리면 계약이 다른 탭에 붙는다).
 *
 * 파라미터 $1 = 작업오더 id 배열(text[]). 결과 열: work_order_id, sheet_id, tab_name (정렬 완료 · 같은 탭이 두 길로 잡히면 두 줄 — 호출부가 첫 줄/중복 제거).
 */
const WORK_ORDER_TABS_SQL = `SELECT x.work_order_id, x.sheet_id, x.tab_name
       FROM (SELECT l.work_order_id, l.sheet_id, l.tab_name, 0 AS pri, l.id AS ord FROM trackb_work_order_links l
              WHERE l.work_order_id = ANY($1::text[]) AND l.deleted_at IS NULL
             UNION ALL
             SELECT w.id, NULLIF(w.linked_tab_sheet_id, ''), NULLIF(w.linked_tab_name, ''), 1, 0 FROM work_orders w
              WHERE w.id = ANY($1::text[])) x
      WHERE x.sheet_id IS NOT NULL AND x.tab_name IS NOT NULL
      ORDER BY x.work_order_id, x.pri, x.ord`;

module.exports = { WORK_ORDER_TABS_SQL };

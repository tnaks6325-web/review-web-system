/**
 * paymentWorkboardAmountCountsPg.test.js — 결정 562: 작업표 표시 금액 조회의 「같은 앵커가 몇 줄인가」 세기
 * 실행: node tests/paymentWorkboardAmountCountsPg.test.js   (PGlite 필요 — 시험 실행기가 PGLITE_MODULE 을 준다)
 *
 * 속도를 위해 개수 표를 "2줄 이상만" 남기도록 바꿨다. 돌려주는 줄·칸·금액은 **옛 조회문(OLD_SQL)과 완전히 같아야** 한다.
 */
'use strict';
const assert = require('assert');
if (!process.env.PGLITE_MODULE) { try { require.resolve('@electric-sql/pglite'); } catch (_) { console.log('SKIP paymentWorkboardAmountCountsPg: PGLITE_MODULE 없음'); process.exit(0); } }
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const svc = require('../src/services/paymentWorkboardAmount.service');

/* 수정 전(origin/main fa7f2cf9) 조회문 그대로 — 고치지 말 것(비교 기준). */
const OLD_SQL = `WITH targets AS (
       SELECT * FROM jsonb_to_recordset($1::jsonb)
         AS x("sheetId" text, "tabName" text, "rowIndex" integer)
     ), selected AS (
       SELECT t."sheetId", t."tabName", t."rowIndex",
              cp.id, cp.row_json, cp.order_submission_id, cp.source, cp.identity_key
         FROM targets t
         LEFT JOIN LATERAL (
           SELECT cp.id, cp.row_json, cp.order_submission_id, cp.source, cp.identity_key
             FROM campaign_participants cp
            WHERE cp.sheet_id = t."sheetId" AND cp.tab_name = t."tabName" AND cp.seq = t."rowIndex"
              AND cp.deleted_at IS NULL AND cp.active = TRUE
            ORDER BY cp.updated_at DESC, cp.id DESC LIMIT 1
         ) cp ON TRUE
     ), order_counts AS (
       SELECT same_cp.sheet_id, same_cp.tab_name, same_cp.order_submission_id, COUNT(*) AS n
         FROM campaign_participants same_cp
         JOIN (SELECT DISTINCT "sheetId", "tabName", order_submission_id
                 FROM selected WHERE order_submission_id IS NOT NULL) wanted
           ON wanted."sheetId" = same_cp.sheet_id
          AND wanted."tabName" = same_cp.tab_name
          AND wanted.order_submission_id = same_cp.order_submission_id
        WHERE same_cp.deleted_at IS NULL AND same_cp.active = TRUE
        GROUP BY same_cp.sheet_id, same_cp.tab_name, same_cp.order_submission_id
     ), identity_counts AS (
       SELECT same_cp.sheet_id, same_cp.tab_name, same_cp.identity_key, COUNT(*) AS n
         FROM campaign_participants same_cp
         JOIN (SELECT DISTINCT "sheetId", "tabName", identity_key
                 FROM selected
                WHERE source IS DISTINCT FROM 'manual' AND NULLIF(identity_key, '') IS NOT NULL) wanted
           ON wanted."sheetId" = same_cp.sheet_id
          AND wanted."tabName" = same_cp.tab_name
          AND wanted.identity_key = same_cp.identity_key
        WHERE same_cp.deleted_at IS NULL AND same_cp.active = TRUE
        GROUP BY same_cp.sheet_id, same_cp.tab_name, same_cp.identity_key
     )
     SELECT cp."sheetId", cp."tabName", cp."rowIndex",
            cp.row_json AS "participantRowJson",
            CASE
              WHEN cp.order_submission_id IS NOT NULL THEN
                COALESCE(oc.n, 0) > 1
              WHEN cp.source IS DISTINCT FROM 'manual' AND NULLIF(cp.identity_key, '') IS NOT NULL THEN
                COALESCE(ic.n, 0) > 1
              ELSE FALSE
            END AS "ambiguous",
            COALESCE((
              SELECT jsonb_object_agg(pe.field,
                       CASE WHEN pe.kind = 'bool' THEN to_jsonb(pe.value_bool) ELSE to_jsonb(pe.value_text) END)
                FROM participant_edits pe
               WHERE pe.sheet_id = cp."sheetId" AND pe.tab_name = cp."tabName"
                 AND pe.anchor_type = 'manual' AND pe.anchor_value = cp.id::text
                 AND pe.reverted_at IS NULL AND pe.field LIKE 'col:%'
            ), '{}'::jsonb) AS "manualEdits",
            COALESCE((
              SELECT jsonb_object_agg(pe.field,
                       CASE WHEN pe.kind = 'bool' THEN to_jsonb(pe.value_bool) ELSE to_jsonb(pe.value_text) END)
                FROM participant_edits pe
               WHERE pe.sheet_id = cp."sheetId" AND pe.tab_name = cp."tabName"
                 AND pe.reverted_at IS NULL AND pe.field LIKE 'col:%'
                 AND pe.anchor_type = CASE
                       WHEN cp.order_submission_id IS NOT NULL THEN 'order'
                       WHEN cp.source = 'manual' THEN 'manual'
                       WHEN NULLIF(cp.identity_key, '') IS NOT NULL THEN 'identity'
                       ELSE 'manual' END
                 AND pe.anchor_value = CASE
                       WHEN cp.order_submission_id IS NOT NULL THEN cp.order_submission_id::text
                       WHEN cp.source = 'manual' THEN cp.id::text
                       WHEN NULLIF(cp.identity_key, '') IS NOT NULL THEN cp.identity_key
                       ELSE cp.id::text END
                 AND (
                   cp.order_submission_id IS NULL
                   OR COALESCE(oc.n, 0) = 1
                 )
                 AND (
                   cp.order_submission_id IS NOT NULL OR cp.source = 'manual' OR NULLIF(cp.identity_key, '') IS NULL
                   OR COALESCE(ic.n, 0) = 1
                 )
            ), '{}'::jsonb) AS "anchorEdits"
       FROM selected cp
       LEFT JOIN order_counts oc
         ON oc.sheet_id = cp."sheetId" AND oc.tab_name = cp."tabName"
        AND oc.order_submission_id = cp.order_submission_id
       LEFT JOIN identity_counts ic
         ON ic.sheet_id = cp."sheetId" AND ic.tab_name = cp."tabName"
        AND ic.identity_key = cp.identity_key`;

let pass = 0;
const t = (name, fn) => { fn(); pass++; console.log('  ✓ ' + name); };
const id = n => '00000000-0000-0000-0000-' + String(n).padStart(12, '0');
const order = n => '10000000-0000-0000-0000-' + String(n).padStart(12, '0');

(async () => {
  const pg = new PGlite();
  await pg.exec(`
    CREATE TABLE campaign_participants (
      id uuid PRIMARY KEY, sheet_id text NOT NULL, tab_name text NOT NULL, seq integer NOT NULL,
      row_json jsonb, order_submission_id uuid, source text, identity_key text,
      active boolean NOT NULL DEFAULT true, deleted_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE participant_edits (
      id bigserial PRIMARY KEY, sheet_id text NOT NULL, tab_name text NOT NULL,
      anchor_type text NOT NULL, anchor_value text NOT NULL, field text NOT NULL,
      kind text NOT NULL, value_bool boolean, value_text text, reverted_at timestamptz
    );
  `);

  // [번호, 작업표, 줄, 주문, 출처, 신원키, 상태('' | 'deleted' | 'inactive')]
  const PEOPLE = [
    [1, 'T1', 1, order(1), 'order', 'k1', ''],          // 주문 하나 = 한 줄
    [2, 'T1', 2, order(2), 'order', 'k2', ''],          // 한 주문을 두 줄이 가리킴(모호)
    [3, 'T1', 3, order(2), 'order', 'k3', ''],
    [4, 'T1', 4, order(3), 'order', 'k4', ''],          // 같은 주문 번호가 서로 다른 두 작업에 하나씩(모호 아님)
    [5, 'T2', 1, order(3), 'order', 'k4', ''],
    [6, 'T1', 5, order(4), 'order', 'k6', ''],          // 살아 있는 줄 1 + 지운 줄 1 + 비활성 줄 1(모호 아님)
    [7, 'T1', 20, order(4), 'order', 'k6', 'deleted'],
    [8, 'T1', 21, order(4), 'order', 'k6', 'inactive'],
    [9, 'T1', 6, null, 'sheet', 'dup', ''],             // 신원키 중복
    [10, 'T1', 7, null, 'sheet', 'dup', ''],
    [11, 'T1', 8, null, 'sheet', 'solo', ''],           // 신원키 하나
    [12, 'T1', 9, null, 'sheet', '', ''],               // 신원키 빈 문자열 두 줄
    [13, 'T1', 10, null, 'sheet', '', ''],
    [14, 'T1', 11, null, 'sheet', null, ''],            // 신원키 없음 두 줄
    [15, 'T1', 12, null, 'sheet', null, ''],
    [16, 'T1', 13, null, 'manual', 'shared', ''],       // 손으로 넣은 줄의 신원키를 다른 줄도 씀
    [17, 'T1', 14, null, 'sheet', 'shared', ''],
    [18, 'T1', 15, order(5), 'order', 'shared2', ''],   // 주문 있는 줄 + 신원키는 공유 → 주문 개수로만 판정
    [19, 'T1', 16, null, 'sheet', 'shared2', ''],
    [20, 'T1', 17, null, null, 'nosource', ''],         // 출처 없음 · 신원키 중복
    [21, 'T1', 18, null, null, 'nosource', ''],
    [22, 'T2', 2, null, 'sheet', 'solo', ''],           // 다른 작업의 같은 신원키(모호 아님)
  ];
  for (const [n, tab, seq, orderId, source, key, state] of PEOPLE) {
    await pg.query(`INSERT INTO campaign_participants (id, sheet_id, tab_name, seq, row_json, order_submission_id, source, identity_key, active, deleted_at)
      VALUES ($1,'S',$2,$3,$4::jsonb,$5,$6,$7,$8, CASE WHEN $9 THEN now() END)`,
    [id(n), tab, seq, JSON.stringify({ '결제금액': String(n * 100), '수취인': '가짜' + n }), orderId, source, key, state !== 'inactive', state === 'deleted']);
  }
  const edit = (tab, type, anchor, value, reverted = false, field = 'col:결제금액') => pg.query(
    `INSERT INTO participant_edits (sheet_id, tab_name, anchor_type, anchor_value, field, kind, value_text, reverted_at)
     VALUES ('S',$1,$2,$3,$4,'text',$5, CASE WHEN $6 THEN now() END)`, [tab, type, anchor, field, String(value), reverted]);
  // 주문 앵커
  await edit('T1', 'order', order(1), 1111);
  await edit('T1', 'order', order(2), 2222);
  await edit('T1', 'order', order(3), 3333);
  await edit('T2', 'order', order(3), 4444);
  await edit('T1', 'order', order(4), 5555);
  await edit('T1', 'order', order(5), 6666);
  // 신원 앵커
  for (const [key, v] of [['k1', 1], ['dup', 7777], ['solo', 8888], ['', 9999], ['shared', 1313], ['shared2', 1515], ['nosource', 1717]]) await edit('T1', 'identity', key, v);
  await edit('T2', 'identity', 'solo', 2202);
  // 물리행(manual) 앵커
  await edit('T1', 'manual', id(2), 210);        // 모호한 주문 줄 — 숨겨야 함
  await edit('T1', 'manual', id(9), 910);        // 모호한 신원 줄 — 숨겨야 함
  await edit('T1', 'manual', id(12), 1210);      // 빈 신원키 줄
  await edit('T1', 'manual', id(14), 1410);      // 신원키 없는 줄
  await edit('T1', 'manual', id(16), 1610);      // 손으로 넣은 줄
  await edit('T1', 'manual', id(1), 'x', true);  // 되돌린 편집 = 무시
  await edit('T1', 'manual', id(11), 'A-1', false, 'col:예약번호');

  const targets = PEOPLE.filter(p => !p[6]).map(p => ({ sheetId: 'S', tabName: p[1], rowIndex: p[2] }));
  targets.push({ sheetId: 'S', tabName: 'T1', rowIndex: 99, rowJson: { '결제금액': '9900' } });   // 작업표 줄이 없는 대상
  targets.push({ sheetId: 'S', tabName: 'T1', rowIndex: 20, rowJson: { '결제금액': '20' } });     // 지운 줄만 있는 대상
  targets.push({ sheetId: 'S', tabName: 'T1', rowIndex: 1 });                                     // 같은 대상 두 번

  const run = async (override) => {
    const seen = [];
    const db = { query: async (sql, params) => { const r = await pg.query(override || sql, params); seen.push(r.rows); return r; } };
    const map = await svc.loadWorkboardAmounts(db, targets);
    const raw = seen[0].map(r => JSON.stringify(r)).sort();
    return { map, raw };
  };
  const before = await run(OLD_SQL);
  const after = await run();

  console.log('\n▶ 작업표 표시 금액 — 개수 세기 바꾸기 전후 비교 (결정 562)\n');
  t('조회 결과 줄·칸이 옛 조회문과 같다(' + after.raw.length + '줄)', () => assert.deepStrictEqual(after.raw, before.raw));
  t('함수가 돌려주는 금액·출처·칸이 옛 조회문과 같다', () => assert.deepStrictEqual([...after.map].sort(), [...before.map].sort()));

  // 비교가 공허하지 않게 — 각 경우의 기대값을 직접 못 박는다
  const amount = (row, tab = 'T1') => after.map.get(['S', tab, row].join('\t')).amount;
  const expect = [
    ['주문 하나 = 편집 반영', 1, 1111], ['주문 중복 = 숨김(신원 물리행 편집 포함)', 2, 200], ['주문 중복 짝', 3, 300],
    ['같은 주문 번호 · 다른 작업', 4, 3333], ['같은 주문 번호 · 다른 작업(2)', 1, 4444, 'T2'],
    ['지운·비활성 줄은 세지 않음', 5, 5555], ['신원키 중복 = 숨김', 6, 900], ['신원키 중복 짝', 7, 1000],
    ['신원키 하나 = 반영', 8, 8888], ['빈 신원키 = 물리행 편집 반영', 9, 1210], ['빈 신원키 짝', 10, 1300],
    ['신원키 없음 = 물리행 편집 반영', 11, 1410], ['신원키 없음 짝', 12, 1500],
    ['손으로 넣은 줄 = 신원키를 남이 써도 반영', 13, 1610], ['손으로 넣은 줄과 키를 나눠 쓰는 줄 = 숨김', 14, 1700],
    ['주문 있는 줄 = 신원키 공유와 무관하게 반영', 15, 6666], ['주문 있는 줄과 키를 나눠 쓰는 줄 = 숨김', 16, 1900],
    ['출처 없음 + 신원키 중복 = 숨김', 17, 2000], ['다른 작업의 같은 신원키 = 반영', 2, 2202, 'T2'],
    ['작업표 줄이 없는 대상 = 넘긴 값', 99, 9900], ['지운 줄만 있는 대상 = 넘긴 값', 20, 20],
  ];
  for (const [name, row, want, tab] of expect) t(name, () => assert.strictEqual(amount(row, tab), want));
  await pg.close();
  console.log(`\npaymentWorkboardAmountCountsPg: ${pass} 통과`);
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });

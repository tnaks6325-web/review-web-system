/**
 * orderExclusionGuard.test.js — 인트라넷 오더 「타 공고 참여자 투입금지설정」 회귀가드 (결정 500 · DB 없이)
 * 실 PG 동작은 orderExclusionPg.test.js.
 *
 *  A. 접수(POST /intake)·원본 수정(PUT /intake/source/:id) 둘 다 래퍼를 탄다 — 갈래가 많은 저장 본체는 건드리지 않고 성공 응답 직전에 이 칸만 저장
 *  B. 래퍼 규칙: 안 보낸 옛 인트라넷 = 그대로(fail-open) · 깨진 값 = 400 · 저장·맞추기 실패는 500 으로 돌려 재전송(조용히 접지 않음)
 *  C. 서비스: 푸는 것은 이 기능이 넣은 행만 · 이미 활성 행·직원이 푼 사람은 건드리지 않음 · 행 삭제(DELETE) 없음
 *  D. 공고 생성(일반·동시진행 두 갈래)이 둘 다 자동 설정을 부르고 경고를 응답에 싣는다 · 화면이 그 경고를 띄운다
 *  E. 공고 창: 안내·[오더 기준으로 다시 맞추기] — 저장 전 변경이 있으면 막고 · 옛 응답은 버린다
 *  F. migration 242 는 칸 하나 추가뿐
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
let passed = 0;
function ok(name, cond, extra) { assert(cond, name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')); passed++; console.log('  ✓ ' + name); }
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

console.log('\n[A·B] 래퍼');
const order = read('src/routes/order.routes.js');
ok('POST /intake 가 래퍼를 탄다', /router\.post\('\/intake', _withExcludeSourceOrders\(async \(req, res, next\) => \{/.test(order));
ok('PUT /intake/source/:id 가 래퍼를 탄다', /router\.put\('\/intake\/source\/:sourceReviewOrderId', _withExcludeSourceOrders\(_intakeSourceRevisionHandler\)\);/.test(order));
const wrap = order.slice(order.indexOf('function _withExcludeSourceOrders'), order.indexOf("router.post('/intake'"));
ok('안 보낸 옛 인트라넷은 본체로 그대로 넘긴다(저장된 선택 유지)', /if \(!ex\.provided\) return handler\(req, res, next\);/.test(wrap));
ok('깨진 값은 400 exclude_source_orders_invalid(본체 앞)', /if \(ex\.error\) return res\.status\(400\)\.json\(\{ ok: false, code: 'exclude_source_orders_invalid'/.test(wrap) && wrap.indexOf('ex.error') < wrap.indexOf('return handler(req, res, next);'));
ok('성공(2xx · ok · data.id) 응답에서만 저장·맞추기를 한다', /res\.statusCode >= 200 && res\.statusCode < 300/.test(wrap) && /body && body\.ok && body\.data && body\.data\.id/.test(wrap));
ok('저장·맞추기 실패는 200 으로 접지 않고 500(exclusion_apply_failed)으로 돌려 인트라넷이 다시 보내게 한다', /res\.status\(500\);\s*body = \{ ok: false, code: 'exclusion_apply_failed'/.test(wrap) && !/exclusion_warning/.test(wrap));
ok('저장+맞추기는 한 함수(persistSelection)로 · 요청의 원본 번호를 넘긴다(순서 보호) · 선택이 같거나 비어도 건너뛰지 않는다', /orderExclusion\.persistSelection\(id, ex\.ids, b\.source_revision\)/.test(wrap) && !/ex\.ids\.length/.test(wrap) && !/before !==/.test(wrap));
ok('req.params 가 없는 직접 호출(시험)에서도 죽지 않는다', /\(req\.params && req\.params\.sourceReviewOrderId\)/.test(wrap));
ok('공유 칸(sharedFields)·INTAKE_EDITABLE_FIELDS 에 넣지 않았다(공유 저장이 조용히 버리는 사고 방지)', !/exclude_source_orders/.test(read('src/utils/sharedFields.js')) && !/INTAKE_EDITABLE_FIELDS = \[[^\]]*exclude_source_orders/.test(order));

console.log('\n[C] 서비스');
const svc = read('src/services/orderExclusion.service.js');
const code = strip(svc);
ok('해제는 이 기능이 넣은 차단만(created_by = 표지 · mode block)', /SET released_at = NOW\(\), released_by = \$2\s+WHERE campaign_id = \$1 AND created_by = \$2 AND released_at IS NULL AND mode = 'block'/.test(code));
ok('이미 활성 행이 있는 사람은 건너뛴다(직원 차단·허용 예외 보존)', /NOT EXISTS \(SELECT 1 FROM campaign_reviewer_gates g\s+WHERE g\.campaign_id = \$1 AND g\.phone8 = t\.p8 AND g\.released_at IS NULL\)/.test(code));
ok('직원이 이 기능의 차단을 직접 푼 사람은 다시 넣지 않는다', /g\.created_by = \$2\s+AND g\.released_at IS NOT NULL AND COALESCE\(g\.released_by, ''\) <> \$2/.test(code));
const ps = code.slice(code.indexOf('async function persistSelection'));
ok('persistSelection: 오더 행을 잠그고(FOR UPDATE) · 더 새 수정이 반영됐으면 덮어쓰지 않고 · 저장과 맞추기를 같은 트랜잭션으로', /FOR UPDATE/.test(ps) && /stale_revision/.test(ps) && /reconcileForWorkOrder\(id, client, \{ inTx: true \}\)/.test(ps) && /ROLLBACK/.test(ps));
ok('같은 공고를 동시에 맞추는 요청은 공고 하나당 한 번에 하나(어드바이저리 락)', /pg_advisory_xact_lock\(hashtext\(\$1\)\), \['order-exclusion:' \+ cid\]|pg_advisory_xact_lock\(hashtext\(\$1\)\)`, \['order-exclusion:' \+ cid\]/.test(code));
ok('행을 지우지 않는다(소프트 해제 — 이력 보존)', !/DELETE\s+FROM/i.test(code));
ok('참여자 정의는 reviewerGate.service 한 곳을 부른다(사본 0)', /gate\.listParticipantsOfCampaigns\(/.test(code) && !/campaign_applications/.test(code));

console.log('\n[D] 공고 생성 두 갈래');
const camp = read('src/routes/campaign.routes.js');
ok('일반·동시진행 생성이 둘 다 자동 설정을 부른다', (camp.match(/await _applyOrderExclusionOnCreate\(rows\[0\]\.id, source_work_order_id\)/g) || []).length === 2);
ok('두 응답 모두 exclusionWarning 을 싣는다', (camp.match(/\.\.\.\(exclusionWarning \? \{ exclusionWarning \} : \{\}\)/g) || []).length === 2);
ok('자동 설정 실패는 공고를 막지 않고(fail-soft) 경고 문구를 돌려준다', /async function _applyOrderExclusionOnCreate[\s\S]*catch \(e\) \{[\s\S]*다시 맞추기\]를 눌러 주세요/.test(camp));
ok('화면이 경고를 띄운다', /saved\.exclusionWarning\) _changed\.unshift/.test(read('../frontend/js/index-recruit.js')));

console.log('\n[E] 공고 창');
const trackB = require('../src/routes/trackB.routes');
const r = trackB.stack.filter(l => l.route && l.route.path === '/campaigns/:id/reviewer-gate/order-exclusion-sync');
ok('다시 맞추기 경로 = POST 한 개 · auth→internal→핸들러 3단', r.length === 1 && Object.keys(r[0].route.methods).join() === 'post' && r[0].route.stack.length >= 3);
const js = read('../frontend/js/campaign-reviewer-gate.js');
const sync = js.slice(js.indexOf('async function _orderSync'), js.indexOf('async function _apply'));
ok('저장 전 변경이 있으면 맞추지 않고 알린다', /if \(_stagedCount\(\)\) \{ _rgErr\(/.test(sync));
ok('늦게 온 옛 응답은 버린다(세션 번호)', (sync.match(/seq !== S\.seq\) return/g) || []).length === 2);
ok('다시 맞추는 동안은 체크·일괄·검색·불러오기·저장이 멈춘다(저장 전 변경이 조용히 사라지지 않게)', (js.match(/S\.orderExBusy\) return;/g) || []).length >= 4 && /_stagedCount\(\) && !S\.orderExBusy/.test(js));
ok('공개 함수 _orderSync · 안내 영역(_orderExHtml)이 렌더에 들어간다', /_orderSync: _orderSync/.test(js) && /\+ _orderExHtml\(\)/.test(js));
ok('안내의 오더 제목은 이스케이프한다', /_esc\(x\.title \|\| '\(제목 없음\)'\)/.test(js));

console.log('\n[F] migration 242');
const mig = strip(read('migrations/242_work_order_exclude_source_orders.sql'));
ok('칸 하나 추가뿐(DROP·UPDATE·DELETE 없음)', /ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS exclude_source_orders JSONB NOT NULL DEFAULT '\[\]'::jsonb;/.test(mig) && !/\b(DROP|UPDATE|DELETE)\b/i.test(mig));

console.log(`\norderExclusionGuard: ${passed}개 통과`);

/**
 * photoIntake.routes.js — 인트라넷 서버가 부르는 포토사진 입구 (`/api/order/photos/:workOrderId/*` · 결정 525 · 3단계).
 *
 * ★ 인증 = X-Intake-Key(= 영수증 입구와 같은 열쇠 · 같은 시간 일정 비교 `utils/intakeKey`). 브라우저는 이 입구를 못 부른다(열쇠는 인트라넷 서버만 가진다).
 *   권한 검사(등록자 / AE / 관리자)는 인트라넷이 한다 — 리뷰웹은 열쇠와 「오더 → 공고 → (시트·탭)」 대응만 본다.
 * ★ 호출한 사람 = X-Intake-User-Id · X-Intake-User-Name(URL 인코딩) 헤더 — 쓰기 입구는 둘 다 필요(없으면 400 actor_required). 기록용일 뿐 신뢰 근거가 아니다(신뢰 = 열쇠).
 * ★ 오더 → 공고 = `linkedRecruitQuota.liveCampaignForWorkOrders`(결정 246 · 오더당 살아 있는 공고 하나)를 그대로 쓴다. 공고가 없으면 요약은 200 + state=no_campaign(인트라넷이 나중에 다시 시도),
 *   쓰기는 409 no_campaign. 대상 판정(상품 여러 개·일반 작업 아님·동시진행)은 직원 입구와 같은 `eligibility` — 사본 0.
 *   ★ 결정 573 — 옵션 여러 개는 직원 입구에서만 된다(묶음마다 옵션을 고르는 화면이 거기 있다). 이 입구는 `refuseMultiOption` 으로 종전처럼 `multi_option`.
 * ★ 올리기·묶기·고치기 규칙은 직원 입구와 같은 서비스 함수(photoBundle.service)를 부른다. 고치기·확정은 **version 필수**(없으면 400 version_required · 다르면 409 version_conflict).
 * ★ 이 입구는 오더 원본(source_revision)·작업표 줄·공고 설정을 쓰지 않는다(`PUT /api/order/intake/source/:id` 와 무관 — 결정 511).
 * ★ 사진은 비공개 — 썸네일은 키가 있는 서버 요청에만(캐시 금지 · 파일 번호·주소 비노출).
 */
'use strict';

const express = require('express');
const router = express.Router({ mergeParams: true });
const { logger } = require('../utils/logger');
const { requireIntakeKey } = require('../utils/intakeKey');
const svc = require('../services/photoBundle.service');

const WO_ID = /^wo_[A-Za-z0-9_-]{1,60}$/;

const _h = fn => async (req, res, next) => {
  try { await fn(req, res, next); }
  catch (e) {
    if (e && e.status && e.code) return res.status(e.status).json({ ok: false, code: e.code, error: e.message, ...(e.currentVersion !== undefined ? { currentVersion: e.currentVersion } : {}) });
    next(e);
  }
};

/** 헤더 값 하나 — 제어문자 제거 · 길이 제한 · URL 인코딩 풀기(한글 이름). */
function _hdr(req, name, max) {
  let v = String(req.headers[name] || '');
  try { v = decodeURIComponent(v); } catch (_) { /* 그대로 */ }
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}
/** 호출한 사람 → 기록 이름. 쓰기 입구에서만 필수. */
function _actor(req, res, { required }) {
  const id = _hdr(req, 'x-intake-user-id', 60), name = _hdr(req, 'x-intake-user-name', 40);
  if (required && (!id || !name)) { res.status(400).json({ ok: false, code: 'actor_required', error: '호출한 사람(X-Intake-User-Id · X-Intake-User-Name)을 알려 주세요.' }); return null; }
  return { id, name, by: `인트라넷 ${name || '알 수 없음'} (${id || '-'})`.slice(0, 80) };
}

/** 오더 번호 → 공고. 안 되면 응답을 보내고 null. */
async function _resolve(req, res) {
  const woId = String(req.params.workOrderId || '');
  if (!WO_ID.test(woId)) { res.status(400).json({ ok: false, code: 'bad_order_id', error: '작업오더 번호가 올바르지 않아요.' }); return null; }
  const pool = require('../db/pool');
  const { rows: wo } = await pool.query('SELECT id FROM work_orders WHERE id = $1 AND deleted_at IS NULL LIMIT 1', [woId]);
  if (!wo.length) { res.status(404).json({ ok: false, code: 'order_not_found', error: '작업오더를 찾지 못했습니다.' }); return null; }
  const live = await require('../services/linkedRecruitQuota.service').liveCampaignForWorkOrders(pool, [woId], '');
  const camp = live ? await svc.campaignById(null, live.id) : null;
  if (!camp) return { woId, camp: null };
  return { woId, camp };
}
/** 쓰기 입구 공통 — 공고 있음 · 대상 범위 안 · 스위치 켜짐 · (올리기·묶기는) 마감 아님. */
async function _writeScope(req, res, { allowClosed }) {
  const r = await _resolve(req, res); if (!r) return null;
  if (!r.camp) { res.status(409).json({ ok: false, code: 'no_campaign', error: '아직 모집공고가 만들어지지 않았어요. 공고가 생기면 다시 시도해 주세요.', retryable: true }); return null; }
  const el = svc.eligibility(r.camp, { refuseMultiOption: true });   // 결정 573 — 이 입구에는 옵션을 고르는 화면이 없다
  if (!el.ok) { res.status(422).json({ ok: false, code: el.code, error: el.message }); return null; }
  if (!(await svc.distributionEnabled(null))) { res.status(409).json({ ok: false, code: 'photo_off', error: '지금은 사진 나눠 주기를 쓰지 않고 있어요.' }); return null; }
  const cl = svc.closedReason(r.camp);
  if (cl && !allowClosed) { res.status(409).json({ ok: false, code: cl.code, error: cl.message }); return null; }
  return r;
}
function _version(req, res) {
  const v = req.body && req.body.version;
  if (v === undefined || v === null || v === '') { res.status(400).json({ ok: false, code: 'version_required', error: '버전 번호(version)를 함께 보내 주세요 — 묶음 보기 응답의 version 입니다.' }); return undefined; }
  return v;
}

router.use(requireIntakeKey);

// 요약 — 인트라넷 보낸 오더 카드. 공고가 아직 없으면 200 + state=no_campaign(재시도 신호).
router.get('/summary', _h(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const r = await _resolve(req, res); if (!r) return;
  if (!r.camp) return res.json({ ok: true, state: 'no_campaign', reasonCode: 'no_campaign', reason: '아직 모집공고가 만들어지지 않았어요.', canUpload: false, canEdit: false, retryable: true,
    photos: null, bundles: null, confirmedBundles: null, draftBundles: null, unclassified: null, unconfirmedPhotos: null, shortage: null, unassigned: null, version: null, grouping: null, limit: svc.MAX_PHOTOS_PER_WORK });
  res.json({ ok: true, ...(await svc.intranetSummary(null, r.camp)) });
}));

// 묶음 보기 — 묶음별 사진(항목 번호)·잠김 여부·버전
router.get('/bundles', _h(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const r = await _resolve(req, res); if (!r) return;
  if (!r.camp) return res.status(409).json({ ok: false, code: 'no_campaign', error: '아직 모집공고가 만들어지지 않았어요.', retryable: true });
  const el = svc.eligibility(r.camp, { refuseMultiOption: true });
  if (!el.ok) return res.status(422).json({ ok: false, code: el.code, error: el.message });
  res.json({ ok: true, ...(await svc.intranetBundles(null, r.camp)) });
}));

// 썸네일 — 항목 번호로 찾는다(이 작업의 사진만 · 캐시 금지 · 드라이브 번호·주소 없음)
router.get('/image', _h(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const r = await _resolve(req, res); if (!r) return;
  if (!r.camp) return res.status(404).send('not found');
  let fileId = null;
  try { fileId = await svc.itemFileId(null, r.camp, req.query.itemId); }
  catch (e) { logger.warn(`[photoIntake] 사진 조회 실패 — 내주지 않음(fail-closed): ${e.message}`); return res.status(503).json({ ok: false, code: 'unavailable', error: '잠시 뒤 다시 시도해 주세요.' }); }
  if (!fileId) return res.status(404).send('not found');   // 목록 밖 = 드라이브 읽기 0
  try { await svc.sendPhoto(res, fileId, { thumb: req.query.thumb === '1' }); }
  catch (e) { logger.warn(`[photoIntake] 사진 읽기 실패: ${e.message}`); if (!res.headersSent) res.status(502).json({ ok: false, code: 'photo_read_failed', error: '사진을 불러오지 못했어요.' }); }
}));

// 올리기(한 장씩) — body { imageBase64, mimeType, fileName? } → { ok, itemId, count, duplicate }
router.post('/upload', _h(async (req, res) => {
  const a = _actor(req, res, { required: true }); if (!a) return;
  const r = await _writeScope(req, res, { allowClosed: false }); if (!r) return;
  const b = req.body || {};
  const out = await svc.uploadPhoto(null, r.camp, { imageBase64: b.imageBase64, mimeType: b.mimeType, fileName: b.fileName, by: a.by, source: 'upload:intranet', maxBytes: svc.INTRANET_MAX_PHOTO_BYTES });
  res.json({ ok: true, itemId: out.itemId, count: out.count, duplicate: out.duplicate === true });
}));

// AI 묶기 시작 — 이미 도는 중이면 그것을 돌려준다(already) · 묶을 사진이 없으면 empty
router.post('/group', _h(async (req, res) => {
  const a = _actor(req, res, { required: true }); if (!a) return;
  const r = await _writeScope(req, res, { allowClosed: false }); if (!r) return;
  const g = await svc.startGrouping(null, r.camp);
  res.json({ ok: true, batchId: g.id, already: !!g.already, empty: !!g.empty });
}));

// 묶음 고치기 — 사진 옮기기·나누기(toBundleId = 'new')·묶음 밖으로('none') · version 필수
router.post('/move', _h(async (req, res) => {
  const a = _actor(req, res, { required: true }); if (!a) return;
  const version = _version(req, res); if (version === undefined) return;
  const r = await _writeScope(req, res, { allowClosed: true }); if (!r) return;
  res.json({ ok: true, ...(await svc.movePhotos(null, r.camp, { itemIds: req.body.itemIds, toBundleId: req.body.toBundleId, version }, a.by)) });
}));
router.post('/merge', _h(async (req, res) => {
  const a = _actor(req, res, { required: true }); if (!a) return;
  const version = _version(req, res); if (version === undefined) return;
  const r = await _writeScope(req, res, { allowClosed: true }); if (!r) return;
  res.json({ ok: true, ...(await svc.mergeBundles(null, r.camp, req.body.bundleIds, { version, by: a.by })) });
}));
router.post('/confirm', _h(async (req, res) => {
  const a = _actor(req, res, { required: true }); if (!a) return;
  const version = _version(req, res); if (version === undefined) return;
  const r = await _writeScope(req, res, { allowClosed: true }); if (!r) return;
  res.json({ ok: true, ...(await svc.confirmBundles(null, r.camp, { bundleIds: req.body.bundleIds, all: req.body.all === true, version }, a.by)) });
}));
router.post('/unconfirm', _h(async (req, res) => {
  const a = _actor(req, res, { required: true }); if (!a) return;
  const version = _version(req, res); if (version === undefined) return;
  const r = await _writeScope(req, res, { allowClosed: true }); if (!r) return;
  res.json({ ok: true, ...(await svc.unconfirmBundles(null, r.camp, { bundleIds: req.body.bundleIds, version }, a.by)) });
}));

module.exports = router;

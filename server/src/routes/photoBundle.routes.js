/**
 * photoBundle.routes.js — 직원용 포토사진 분배 입구 (`/api/trackb/photos/*` · 결정 511).
 *
 * ★ 워크데스크는 인트라넷 SSO 토큰(via:'intranet')으로 열려 `/api/trackb/*` 밖으로 나갈 수 없다 — 그래서 이 입구도 trackb 아래에 둔다.
 * ★ 읽기 = 내부 직원(master·admin·staff) · 쓰기 = 공고 편집 가능한 로그인 토큰(campaignEditorMiddleware).
 * ★ 사진 올리기는 비공개 — 드라이브 공개 권한 0 · 공개 안내 사진 목록(guide_image_files)에 적지 않고 비공개 목록(photo_review_files)에만 적는다
 *   (결정 352·420: imageAllowlist.PRIVATE_SOURCES — 무인증 통로·엣지가 이 번호를 거절한다). 응답은 항목 번호뿐(드라이브 번호·주소 없음).
 * ★ 인트라넷(3단계)이 같은 올리기 규칙을 쓸 수 있게 서비스 함수(`registerUpload`)는 입구와 분리돼 있다. 사진 목록은 오더 원본(source_revision)에 넣지 않는다.
 */
'use strict';

const express = require('express');
const router = express.Router();
const { logger } = require('../utils/logger');
const { authMiddleware } = require('../middleware/auth.middleware');
const { campaignEditorMiddleware } = require('../utils/workdeskEditors');
const svc = require('../services/photoBundle.service');

function internalMiddleware(req, res, next) {
  const r = req.admin && req.admin.role;
  if (r === 'master' || r === 'admin' || r === 'staff') return next();
  return res.status(403).json({ ok: false, error: '권한 없음' });
}
const read = [authMiddleware, internalMiddleware];
const write = [authMiddleware, internalMiddleware, campaignEditorMiddleware];

const _h = fn => async (req, res, next) => {
  try { await fn(req, res, next); }
  catch (e) {
    if (e && e.status && e.code) return res.status(e.status).json({ ok: false, code: e.code, error: e.message });
    next(e);
  }
};
/** 공고 번호 → 공고(작업표 연결 · 일반 리뷰) — 안 되면 이유 문장과 함께 거절. */
async function _camp(req, res, { needEligible = true } = {}) {
  const id = String((req.body && req.body.campaignId) || req.query.campaignId || '').trim();
  if (!id) { res.status(400).json({ ok: false, error: '공고를 알 수 없어요.' }); return null; }
  const camp = await svc.campaignById(null, id);
  if (!camp) { res.status(404).json({ ok: false, error: '공고를 찾지 못했습니다.' }); return null; }
  const el = svc.eligibility(camp);
  if (needEligible && !el.ok) { res.status(409).json({ ok: false, code: 'photo_not_supported', error: el.message }); return null; }
  return { camp, el };
}

// 보기 — 묶음·사진·설정·묶기 상태(화면이 몇 초마다 다시 부른다)
router.get('/overview', ...read, _h(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const c = await _camp(req, res, { needEligible: false }); if (!c) return;
  const on = await svc.distributionEnabled(null);
  const base = { ok: true, enabled: on, supported: c.el.ok, reason: c.el.ok ? null : c.el.message };
  if (!c.el.ok) return res.json({ ...base, settings: { photoUse: c.camp.photoUse, waitDays: c.camp.waitDays }, bundles: [], unclassified: [], counts: {}, limit: svc.MAX_PHOTOS_PER_WORK });
  res.json({ ...base, ...(await svc.overview(null, c.camp)) });
}));
// 작업표 줄 상태·알림 칩 숫자 — 사진을 쓰는 작업에서만 값이 있다(없으면 enabled:false → 화면은 아무것도 그리지 않는다)
router.get('/tab-status', ...read, _h(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const sheetId = String(req.query.sheetId || ''), tabName = String(req.query.tabName || '');
  if (!sheetId || !tabName) return res.status(400).json({ ok: false, error: '작업을 알 수 없어요.' });
  res.json({ ok: true, ...(await svc.tabStatus(null, sheetId, tabName)) });
}));
// 사진 한 장 보기(직원) — 항목 번호로 찾는다(드라이브 번호·주소 없음 · 캐시 금지)
router.get('/image', ...read, _h(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const c = await _camp(req, res, { needEligible: false }); if (!c) return;
  let fileId = null;
  try { fileId = await svc.itemFileId(null, c.camp, req.query.itemId); }
  catch (e) { logger.warn(`[photoBundle] 직원 사진 조회 실패 — 내주지 않음(fail-closed): ${e.message}`); return res.status(503).json({ ok: false, error: '잠시 뒤 다시 시도해 주세요.' }); }
  if (!fileId) return res.status(404).send('not found');   // 목록 밖 = 드라이브 읽기 0
  try { await svc.sendPhoto(res, fileId, { thumb: req.query.thumb === '1' }); }
  catch (e) { logger.warn(`[photoBundle] 직원 사진 읽기 실패: ${e.message}`); if (!res.headersSent) res.status(502).json({ ok: false, error: '사진을 불러오지 못했어요.' }); }
}));

/* ── 결정 516 — 받은 사진 사용 확인(직원 카드) ─────────────────────────────────────────────────────────
   권한 = 기존 검수와 같다(내부 직원 · staff 는 담당 작업만). 응답에 드라이브 번호·주소·연락처 없음. */
async function _usScope(req, res, checkId) {
  const { rows } = await require('../db/pool').query('SELECT sheet_id, tab_name FROM photo_use_checks WHERE id = $1 LIMIT 1', [Number(checkId) || 0]);
  if (!rows.length) { res.status(404).json({ ok: false, error: '대상을 찾지 못했습니다.' }); return null; }
  const role = req.admin && req.admin.role;
  if (role !== 'master' && role !== 'admin') {
    let okc = false;
    try { okc = await require('../services/trackB.service').canAccessTab({ role: 'staff', staffName: req.admin && req.admin.name, sheetId: rows[0].sheet_id, tabName: rows[0].tab_name }); }
    catch (_) { res.status(503).json({ ok: false, error: '담당 범위를 확인하지 못했습니다. 잠시 후 다시 시도하세요.' }); return null; }
    if (!okc) { res.status(403).json({ ok: false, error: '담당하지 않은 작업(스코프 밖)' }); return null; }
  }
  return rows[0];
}
// 카드 그림 — which=photo(받은 사진 n번째) | capture(리뷰 캡처 n번째). 번호는 순서일 뿐 파일 번호가 아니다.
router.get('/use-checks/:id/image', ...read, _h(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const sc = await _usScope(req, res, req.params.id); if (!sc) return;
  const no = Math.max(1, parseInt(req.query.no, 10) || 1);
  const q = require('../db/pool');
  let fileId = null;
  try {
    if (req.query.which === 'capture') {
      const { rows } = await q.query(`SELECT file_id FROM review_submissions WHERE sheet_id = $1 AND tab_name = $2 AND row_index = (SELECT row_index FROM photo_use_checks WHERE id = $3)
          AND slot_key = 'review' AND superseded_at IS NULL AND file_id IS NOT NULL ORDER BY id OFFSET $4 LIMIT 1`, [sc.sheet_id, sc.tab_name, Number(req.params.id), no - 1]);
      fileId = rows[0] ? rows[0].file_id : null;
    } else {
      const { rows } = await q.query(`SELECT i.file_id FROM photo_use_checks c JOIN photo_assignments a ON a.id = c.assignment_id
          JOIN photo_items i ON i.bundle_id = a.bundle_id AND i.deleted_at IS NULL WHERE c.id = $1 ORDER BY i.id OFFSET $2 LIMIT 1`, [Number(req.params.id), no - 1]);
      fileId = rows[0] ? rows[0].file_id : null;
    }
  } catch (e) { logger.warn(`[photoUseCheck] 카드 그림 조회 실패 — 내주지 않음(fail-closed): ${e.message}`); return res.status(503).json({ ok: false, error: '잠시 뒤 다시 시도해 주세요.' }); }
  if (!fileId) return res.status(404).send('not found');
  try { await svc.sendPhoto(res, fileId, { thumb: req.query.thumb === '1' }); }
  catch (e) { logger.warn(`[photoUseCheck] 카드 그림 읽기 실패: ${e.message}`); if (!res.headersSent) res.status(502).json({ ok: false, error: '사진을 불러오지 못했어요.' }); }
}));
// 직원 판정 — body { checkId, action: 'restore' | 'ok' | 'reject' } (정상으로 되돌리기 · 확인 필요 → 정상/반려)
router.post('/use-checks/resolve', ...read, _h(async (req, res) => {
  const checkId = Number((req.body || {}).checkId) || 0;
  const sc = await _usScope(req, res, checkId); if (!sc) return;
  const by = (req.admin && req.admin.name) || '';
  const out = await require('../services/photoUseCheck.service').resolve(null, { checkId, action: String((req.body || {}).action || ''), by });
  if (!out.ok) return res.status(out.status || 400).json({ ok: false, error: out.error });
  res.json({ ok: true, action: out.action, notify: out.notify || null });
}));

// 올리기(한 장씩) — body { campaignId, imageBase64, mimeType, fileName? } → { ok, itemId, count }
router.post('/upload', ...write, _h(async (req, res) => {
  const c = await _camp(req, res); if (!c) return;
  if (!(await svc.distributionEnabled(null))) return res.status(409).json({ ok: false, code: 'photo_off', error: '지금은 사진 나눠 주기를 쓰지 않고 있어요.' });
  const b = req.body || {};
  const raw = typeof b.imageBase64 === 'string' ? b.imageBase64.trim() : '';
  const dataMime = (/^data:([^;,]+)[;,]/.exec(raw) || [])[1] || '';
  const mime = String(b.mimeType || dataMime || '').trim().toLowerCase();
  if (!raw || !svc.PHOTO_MIME.test(mime) || (dataMime && !svc.PHOTO_MIME.test(dataMime))) return res.status(400).json({ ok: false, error: '사진(JPG·PNG·WEBP·HEIC)만 올릴 수 있어요.' });
  if ((await svc.photoCount(null, c.camp)) >= svc.MAX_PHOTOS_PER_WORK) return res.status(409).json({ ok: false, code: 'photo_limit', error: `한 작업에 사진은 ${svc.MAX_PHOTOS_PER_WORK}장까지 올릴 수 있어요.` });
  const drive = require('../services/drive.service');
  let folderId = process.env.PHOTO_REVIEW_FOLDER_ID;
  if (!folderId) {
    const root = process.env.AI_REVIEW_FOLDER_ID || process.env.DRIVE_ROOT_FOLDER_ID;
    if (!root) return res.status(503).json({ ok: false, error: 'Drive 폴더가 설정되지 않았습니다. (PHOTO_REVIEW_FOLDER_ID 또는 AI_REVIEW_FOLDER_ID)' });
    folderId = (await drive.ensureFolderPath(root, ['[포토사진분배]'])).id;
  }
  const ext = (mime.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
  let name = String(b.fileName || ('photo_' + Date.now())).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120);
  if (!/\.[a-z0-9]+$/i.test(name)) name += '.' + ext;
  const up = await drive.uploadFileBase64(raw, name, mime, folderId, { shareAnyone: false });   // ★ 공개 권한 0
  const r = await svc.registerUpload(null, c.camp, { fileId: up.id, mimeType: mime, by: String((req.admin && (req.admin.name || req.admin.role)) || 'staff') });
  res.json({ ok: true, itemId: r.itemId, count: r.count });
}));
router.post('/group', ...write, _h(async (req, res) => {
  const c = await _camp(req, res); if (!c) return;
  const r = await svc.startGrouping(null, c.camp);
  res.json({ ok: true, batchId: r.id, already: !!r.already, empty: !!r.empty });
}));
router.post('/move', ...write, _h(async (req, res) => {
  const c = await _camp(req, res); if (!c) return;
  res.json({ ok: true, ...(await svc.movePhotos(null, c.camp, { itemIds: req.body.itemIds, toBundleId: req.body.toBundleId }, req.admin && req.admin.name)) });
}));
router.post('/merge', ...write, _h(async (req, res) => {
  const c = await _camp(req, res); if (!c) return;
  res.json({ ok: true, ...(await svc.mergeBundles(null, c.camp, req.body.bundleIds)) });
}));
router.post('/confirm', ...write, _h(async (req, res) => {
  const c = await _camp(req, res); if (!c) return;
  res.json({ ok: true, ...(await svc.confirmBundles(null, c.camp, { bundleIds: req.body.bundleIds, all: req.body.all === true }, req.admin && (req.admin.name || req.admin.role))) });
}));
router.post('/delete', ...write, _h(async (req, res) => {
  const c = await _camp(req, res); if (!c) return;
  res.json({ ok: true, ...(await svc.deletePhotos(null, c.camp, req.body.itemIds)) });
}));
// 공고 설정 — { campaignId, photoUse?, waitDays? } (공고 수정 창 [저장] 뒤에 화면이 부른다)
router.post('/settings', ...write, _h(async (req, res) => {
  const c = await _camp(req, res, { needEligible: req.body && req.body.photoUse === true }); if (!c) return;
  res.json({ ok: true, ...(await svc.saveSettings(null, c.camp, { photoUse: req.body.photoUse, waitDays: req.body.waitDays })) });
}));

module.exports = router;

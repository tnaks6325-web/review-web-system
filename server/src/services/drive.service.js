const { google } = require('googleapis');
const { drive } = require('./sheets.service');
const { Readable } = require('stream');
const { logger } = require('../utils/logger');

/**
 * Google Drive API 래퍼
 * GAS DriveApp 대체 — Node.js googleapis Drive API v3
 *
 * 인증 방식:
 *   - Service Account (drive)   : 폴더 조회, 리스팅 등 읽기 전용 작업
 *   - OAuth Refresh Token (oauthDrive) : 파일 업로드, 폴더 생성 (사용자 스토리지 사용)
 *
 * 필요 환경변수 (OAuth 업로드용):
 *   DRIVE_OAUTH_CLIENT_ID
 *   DRIVE_OAUTH_CLIENT_SECRET
 *   DRIVE_OAUTH_REFRESH_TOKEN
 */

// ── OAuth Drive 클라이언트 초기화 ──
let oauthDrive = null;

function _getOAuthDrive() {
  if (oauthDrive) return oauthDrive;

  const clientId     = process.env.DRIVE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.DRIVE_OAUTH_CLIENT_SECRET;
  const refreshToken = process.env.DRIVE_OAUTH_REFRESH_TOKEN;

  if (!clientId || !clientSecret || !refreshToken) {
    logger.warn('[Drive] OAuth 환경변수 미설정 — DRIVE_OAUTH_CLIENT_ID, DRIVE_OAUTH_CLIENT_SECRET, DRIVE_OAUTH_REFRESH_TOKEN 필요');
    return null;
  }

  try {
    const oauth2Client = new google.auth.OAuth2(clientId, clientSecret);
    oauth2Client.setCredentials({ refresh_token: refreshToken });
    oauthDrive = google.drive({ version: 'v3', auth: oauth2Client });
    logger.info('[Drive] OAuth Drive 클라이언트 초기화 완료');
    return oauthDrive;
  } catch (err) {
    logger.error(`[Drive] OAuth 초기화 실패: ${err.message}`);
    return null;
  }
}

/**
 * 업로드용 Drive 클라이언트 반환 (OAuth 우선 → SA 폴백)
 */
function _getUploadDrive() {
  return _getOAuthDrive() || drive;
}

/**
 * 읽기전용 Drive 클라이언트 (Service Account)
 */
function _getReadDrive() {
  return drive;
}

// OAuth 계정 이메일 캐시 (소유권 보정 판단용 — about.get 1회만)
let _oauthEmailCache;
async function _getOAuthEmail() {
  if (_oauthEmailCache !== undefined) return _oauthEmailCache;
  _oauthEmailCache = null;
  try {
    const d = _getOAuthDrive();
    if (d) {
      const r = await d.about.get({ fields: 'user(emailAddress)' });
      _oauthEmailCache = (r.data && r.data.user && r.data.user.emailAddress) || null;
    }
  } catch (e) { logger.warn(`[Drive] OAuth 이메일 조회 실패: ${e.message}`); }
  return _oauthEmailCache;
}

/**
 * 생성/업로드 직후 소유권을 DRIVE_OWNER_EMAIL(tnaks6325)로 보정한다 (파일·폴더 공통).
 *  - SA로 만든 것: 항상 이전(SA는 쿼터/소유 부적합)
 *  - OAuth로 만든 것: 그 계정이 소유주가 아닐 때만 이전(이미 소유주면 생략)
 * 과거 OAuth 계정이 tnaks6325가 아니어서 폴더가 관리자(박세희) 소유로 남던 문제 방지.
 */
async function _normalizeOwner(usedClient, oauthClient, fileId) {
  const ownerEmail = process.env.DRIVE_OWNER_EMAIL || 'tnaks6325@gmail.com';
  let actClient = null;
  if (usedClient === 'OAuth') {
    const email = await _getOAuthEmail();
    if (email && email.toLowerCase() === ownerEmail.toLowerCase()) return; // 이미 소유주 → 생략
    actClient = oauthClient || _getOAuthDrive();
  } else {
    actClient = _getReadDrive();
  }
  if (!actClient) return;
  try {
    await actClient.permissions.create({
      fileId,
      transferOwnership: true,
      requestBody: { role: 'owner', type: 'user', emailAddress: ownerEmail },
      supportsAllDrives: true,
    });
    logger.info(`[Drive] 소유권 이전 완료: ${fileId} → ${ownerEmail}`);
  } catch (e) {
    logger.warn(`[Drive] 소유권 이전 실패 (무시): ${fileId} — ${e.message}`);
  }
}

// ═══════════════════════════════════════════════════════════
// 읽기 전용 함수 (Service Account 사용)
// ═══════════════════════════════════════════════════════════

/**
 * 폴더 내 파일/폴더 목록 조회 (SA 우선 → OAuth 폴백)
 */
async function listFolderContents(folderId, mimeType = null) {
  let q = `'${folderId}' in parents and trashed = false`;
  if (mimeType) q += ` and mimeType = '${mimeType}'`;

  const params = {
    q,
    fields: 'files(id, name, mimeType, webViewLink, createdTime)',
    pageSize: 1000,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  };

  // SA로 먼저 시도
  const sa = _getReadDrive();
  if (sa) {
    try {
      const res = await sa.files.list(params);
      return res.data.files || [];
    } catch (saErr) {
      logger.warn(`[Drive] SA listFolder 실패 (OAuth 재시도): ${saErr.message}`);
    }
  }

  // OAuth로 재시도
  const oauth = _getOAuthDrive();
  if (oauth) {
    const res = await oauth.files.list(params);
    return res.data.files || [];
  }

  throw new Error('Google Drive API가 설정되지 않았습니다.');
}

/**
 * 파일/폴더 이름 변경 (OAuth 우선 → SA 폴백)
 */
/**
 * 이동 + 이름 변경을 **files.update 한 번**으로(교체요청 승인 — 2026-10-19 실측 승인 1건 5.7~9.1초, Drive 왕복이 지배).
 * moveFile·renameFile 을 따로 부르면 왕복 2회다. 실패하면 예외를 그대로 올린다 — 호출부가 종전 2단계 경로로 폴백한다.
 */
async function moveAndRenameFile(fileId, newParentId, oldParentId, newName) {
  const updateParams = {
    fileId,
    addParents: newParentId,
    removeParents: oldParentId,
    requestBody: { name: newName },
    fields: 'id, parents, name',
    supportsAllDrives: true,
  };
  const oauth = _getOAuthDrive();
  if (oauth) {
    try {
      const res = await oauth.files.update(updateParams);
      logger.info(`[Drive] 이동+이름 변경: ${fileId} → parent ${newParentId} "${newName}" (OAuth)`);
      return res.data;
    } catch (oauthErr) {
      logger.warn(`[Drive] OAuth 이동+이름 변경 실패 (SA 재시도): ${oauthErr.message}`);
    }
  }
  const sa = _getReadDrive();
  if (sa) {
    const res = await sa.files.update(updateParams);
    logger.info(`[Drive] 이동+이름 변경: ${fileId} → parent ${newParentId} "${newName}" (SA)`);
    return res.data;
  }
  throw new Error('Google Drive API가 설정되지 않았습니다. (OAuth 또는 SA 필요)');
}

async function renameFile(fileId, newName) {
  const updateParams = {
    fileId,
    requestBody: { name: newName },
    fields: 'id, name',
    supportsAllDrives: true,
  };

  const oauth = _getOAuthDrive();
  if (oauth) {
    try {
      const res = await oauth.files.update(updateParams);
      logger.info(`[Drive] 이름 변경: ${fileId} → "${newName}" (OAuth)`);
      return res.data;
    } catch (oauthErr) {
      logger.warn(`[Drive] OAuth 이름 변경 실패 (SA 재시도): ${oauthErr.message}`);
    }
  }

  const sa = _getReadDrive();
  if (sa) {
    const res = await sa.files.update(updateParams);
    logger.info(`[Drive] 이름 변경: ${fileId} → "${newName}" (SA)`);
    return res.data;
  }

  throw new Error('Google Drive API가 설정되지 않았습니다. (OAuth 또는 SA 필요)');
}

/**
 * 파일/폴더 이동 (부모 변경) (OAuth 우선 → SA 폴백)
 */
async function moveFile(fileId, newParentId, oldParentId) {
  const updateParams = {
    fileId,
    addParents: newParentId,
    removeParents: oldParentId,
    fields: 'id, parents',
    supportsAllDrives: true,
  };

  const oauth = _getOAuthDrive();
  if (oauth) {
    try {
      const res = await oauth.files.update(updateParams);
      logger.info(`[Drive] 파일 이동: ${fileId} → parent ${newParentId} (OAuth)`);
      return res.data;
    } catch (oauthErr) {
      logger.warn(`[Drive] OAuth 파일 이동 실패 (SA 재시도): ${oauthErr.message}`);
    }
  }

  const sa = _getReadDrive();
  if (sa) {
    const res = await sa.files.update(updateParams);
    logger.info(`[Drive] 파일 이동: ${fileId} → parent ${newParentId} (SA)`);
    return res.data;
  }

  throw new Error('Google Drive API가 설정되지 않았습니다. (OAuth 또는 SA 필요)');
}

/**
 * 파일의 부모 폴더/상태 조회 (OAuth 우선 → SA 폴백)
 *   승인 시 새 파일 이동의 멱등성 확보용 — 이미 대상 폴더에 있으면 재이동을 건너뛴다
 *   (크래시 후 재시도 시 removeParents 불일치로 실패하는 것 방지).
 * @returns {{ id, parents:string[], name, trashed }}
 */
async function getFileParents(fileId) {
  const params = { fileId, fields: 'id, parents, name, trashed', supportsAllDrives: true };

  const oauth = _getOAuthDrive();
  if (oauth) {
    try {
      const res = await oauth.files.get(params);
      return { parents: [], ...res.data };
    } catch (oauthErr) {
      logger.warn(`[Drive] OAuth 부모 조회 실패 (SA 재시도): ${oauthErr.message}`);
    }
  }

  const sa = _getReadDrive();
  if (sa) {
    const res = await sa.files.get(params);
    return { parents: [], ...res.data };
  }

  throw new Error('Google Drive API가 설정되지 않았습니다. (OAuth 또는 SA 필요)');
}

/**
 * 폴더 이름으로 검색 (특정 부모 폴더 내)
 * SA로 검색 시도 → 실패 시 OAuth로 재시도
 */
async function findFolderByName(name, parentFolderId) {
  // Drive q 문자열에 작은따옴표/역슬래시가 들어가면 쿼리가 깨진다(예: 상품명 "JJ's").
  //   역슬래시 → 작은따옴표 순으로 이스케이프한다.
  const escName = String(name).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const q = `name = '${escName}' and '${parentFolderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const params = {
    q,
    fields: 'files(id, name, webViewLink)',
    pageSize: 1,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  };

  // SA로 먼저 시도
  const sa = _getReadDrive();
  if (sa) {
    try {
      const res = await sa.files.list(params);
      const found = (res.data.files || [])[0] || null;
      if (found) return found;
    } catch (saErr) {
      logger.warn(`[Drive] SA 폴더 검색 실패 (OAuth 재시도): ${saErr.message}`);
    }
  }

  // OAuth로 재시도 (SA가 못 찾는 경우 — OAuth가 생성한 폴더)
  const oauth = _getOAuthDrive();
  if (oauth && oauth !== sa) {
    try {
      const res = await oauth.files.list(params);
      return (res.data.files || [])[0] || null;
    } catch (oauthErr) {
      logger.warn(`[Drive] OAuth 폴더 검색도 실패: ${oauthErr.message}`);
    }
  }

  return null;
}

// ═══════════════════════════════════════════════════════════
// 쓰기 함수 (OAuth 우선 사용 — 사용자 스토리지 쿼터 활용)
// ═══════════════════════════════════════════════════════════

/**
 * 폴더 생성 (OAuth 우선 → 실패 시 SA 폴백)
 */
async function createFolder(name, parentFolderId) {
  const createParams = {
    requestBody: {
      name,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentFolderId],
    },
    fields: 'id, name, webViewLink',
    supportsAllDrives: true,
  };

  // OAuth 먼저 시도
  const oauth = _getOAuthDrive();
  if (oauth) {
    try {
      const res = await oauth.files.create(createParams);
      logger.info(`[Drive] 폴더 생성 완료: "${name}" → ${res.data.id} (OAuth)`);
      await _normalizeOwner('OAuth', oauth, res.data.id); // ① 폴더 소유권 보정
      return res.data;
    } catch (oauthErr) {
      logger.warn(`[Drive] OAuth 폴더 생성 실패 (SA 재시도): ${oauthErr.message}`);
    }
  }

  // SA 폴백
  const sa = _getReadDrive();
  if (sa) {
    const res = await sa.files.create(createParams);
    logger.info(`[Drive] 폴더 생성 완료: "${name}" → ${res.data.id} (SA)`);
    await _normalizeOwner('SA', oauth, res.data.id); // ① 폴더 소유권 보정 (SA→tnaks6325)
    return res.data;
  }

  throw new Error('Google Drive API가 설정되지 않았습니다. (OAuth 또는 SA 필요)');
}

/**
 * Base64 이미지를 Google Drive 폴더에 업로드 (OAuth 우선 → SA 폴백)
 * @param {string} base64Data - Base64 인코딩된 이미지 데이터 (data URL prefix 포함 가능)
 * @param {string} fileName - 업로드할 파일명
 * @param {string} mimeType - MIME 타입 (예: image/jpeg)
 * @param {string} parentFolderId - 업로드 대상 폴더 ID
 * @returns {{ id, name, webViewLink, webContentLink }}
 */
async function uploadFileBase64(base64Data, fileName, mimeType, parentFolderId, opts = {}) {
  // ★ 루트 업로드 방지 가드: parentFolderId가 비어 있으면 Google Drive가
  //   파일을 "내 드라이브 최상위(루트)"에 떨궈버린다. (과거 리뷰 캡처가
  //   [리뷰] 폴더가 아니라 루트에 흩어진 원인) → 명시적으로 차단한다.
  if (!parentFolderId) {
    throw new Error('업로드 대상 폴더(parentFolderId)가 지정되지 않았습니다 — 루트 업로드를 방지합니다.');
  }

  // data URL prefix 제거
  const cleanBase64 = base64Data.replace(/^data:[^;]+;base64,/, '');
  const buffer = Buffer.from(cleanBase64, 'base64');

  function _makeStream() {
    const s = new Readable();
    s.push(buffer);
    s.push(null);
    return s;
  }

  const makeParams = (stream) => ({
    requestBody: {
      name: fileName,
      parents: [parentFolderId],
    },
    media: {
      mimeType: mimeType || 'image/jpeg',
      body: stream,
    },
    fields: 'id, name, webViewLink, webContentLink',
    supportsAllDrives: true,
  });

  let data = null;
  let usedClient = 'SA';

  // OAuth 먼저 시도
  const oauth = _getOAuthDrive();
  if (oauth) {
    try {
      const res = await oauth.files.create(makeParams(_makeStream()));
      data = res.data;
      usedClient = 'OAuth';
    } catch (oauthErr) {
      logger.warn(`[Drive] OAuth 업로드 실패 (SA 재시도): ${oauthErr.message}`);
    }
  }

  // SA 폴백
  if (!data) {
    const sa = _getReadDrive();
    if (!sa) {
      throw new Error(
        'Drive 업로드 클라이언트가 없습니다. ' +
        'DRIVE_OAUTH_CLIENT_ID/SECRET/REFRESH_TOKEN 또는 서비스 계정을 설정하세요.'
      );
    }
    try {
      const res = await sa.files.create(makeParams(_makeStream()));
      data = res.data;
      usedClient = 'SA';
    } catch (e) {
      /* ★ 대상 폴더가 사라졌을 수 있다 — 그 폴더를 가리키던 캐시를 그 자리에서 버린다.
         다음 시도는 다시 물어 찾거나 새로 만든다(자가치유). 실패 자체는 그대로 올린다. */
      invalidateSubFolderById(parentFolderId);
      throw e;
    }
  }

  logger.info(`[Drive] 업로드 성공: ${data.id} (${usedClient})`);

  /* 결정 354 미리 만들기 — 사진이면 화면용 작은 사진을 첫 조회 전에 R2 에 만들어 둔다(단일 지점).
     ★ 기다리지 않는다(지연 뒤 허용 목록에 기록된 것만 · 실패 무시) · 열쇠 없음·사진 아님 = 아무것도 안 함.
     ★ 이 자리를 건너뛰는 업로드 경로를 만들지 않는다(회귀가드 imageWarm.test.js C2). */
  try { require('./imageWarm.service').scheduleUploadWarm(data.id, mimeType || 'image/jpeg'); }
  catch (_) { /* 업로드 결과에 영향 0 */ }

  // Independent backup: metadata only, no hash/DB/network in the response path.
  // Reservation can be lost before durable enqueue; nightly repairs survivors only.
  if (process.env.IMAGE_BACKUP_ENABLED === '1') {
    try {
      Promise.resolve(require('./imageBackup.service').scheduleUploaded({
        fileId: data.id, parentId: parentFolderId, name: fileName,
        mime: mimeType || 'image/jpeg', size: buffer.length,
        uploadedAt: new Date().toISOString(), source: opts.backupSource || 'upload',
      })).catch(() => {});
    } catch (_) { /* Import/reservation failures never change upload or sharing. */ }
  }

  // 파일을 "링크가 있는 모든 사용자" 읽기 가능으로 설정
  // opts.shareAnyone === false 면 공개하지 않음(비공개 유지 — 예: 유입가이드 이미지는 서버 프록시로만 노출)
  /* ★★ opts.deferShare === true 면 **응답을 기다리지 않고** 뒤에서 건다.
     ★ 왜: 이 호출은 Drive 왕복 1회(약 1초)인데 업로드 결과에는 아무 영향이 없다 —
       파일 ID·링크는 위 files.create 가 이미 돌려줬다. 리뷰 캡처 제출은 이 1초를
       그대로 리뷰어가 기다리고 있었다(2026-09-23 실측 4.1초 중).
     ★ 공개가 늦어지는 동안의 영향은 **구글 CDN 썸네일이 잠깐 실패하고 우리 프록시로
       폴백**하는 것뿐이다(008 — 화면은 계속 뜬다). 권한 자체는 종전과 같이 걸린다.
     ★ 그래서 **미루기는 옵트인**이다 — 인자를 안 주면 종전대로 기다린다(무회귀). */
  let _postUpload = null;
  if (opts.shareAnyone !== false) {
    const _share = async () => {
      try {
        const d = usedClient === 'OAuth' ? oauth : _getReadDrive();
        if (d) {
          await d.permissions.create({
            fileId: data.id,
            requestBody: { role: 'reader', type: 'anyone' },
            supportsAllDrives: true,
          });
        }
      } catch (permErr) {
        logger.warn(`[Drive] 권한 설정 실패 (무시): ${permErr.message}`);
      }
    };
    _postUpload = _share;
  }

  /* ── ② 소유권 보정: DRIVE_OWNER_EMAIL(tnaks6325)로 이전 ──
       기존엔 SA 경로만 이전했으나, OAuth 계정이 tnaks6325가 아니면 OAuth 업로드도
       잘못된 계정 소유로 남는다 → SA는 항상, OAuth는 계정 불일치 시 이전.
     ★★ 공개 권한과 **함께** 미룬다 — 둘 다 업로드 결과(파일 ID·링크)에 영향이 없는
       뒷정리인데, 한쪽만 미루면 남은 쪽의 await 사이에 미룬 쪽이 끼어들어 결국 기다린 셈이 된다.
       (OAuth 가 이미 소유주면 이 단계는 왕복 0회라 평소에도 비용이 없다.) */
  const _after = async () => {
    if (_postUpload) await _postUpload();
    await _normalizeOwner(usedClient, oauth, data.id);
  };
  if (opts.deferShare) {
    /* ★ 뒤에서 도는 뒷정리가 끝나는 시점을 부르는 쪽이 기다릴 수 있게 둔다(결정 433).
       리뷰 칸에 올린 사진이 자동으로 현금영수증 폴더로 옮겨지면, 공개 권한이 **다 걸린 뒤에** 걷어야 한다 —
       먼저 걷으면 늦게 도착한 공개 권한이 그대로 남는다. 열거되지 않는 속성이라 응답 JSON 에는 실리지 않는다. */
    const done = new Promise((resolve) => setImmediate(() => { _after().catch(() => {}).finally(resolve); }));
    Object.defineProperty(data, 'afterUpload', { value: done, enumerable: false });
  } else await _after();

  return data;
}

/**
 * 파일에 **직접** 걸린 공개 권한(anyone·domain)을 걷는다 — 현금영수증 폴더로 옮긴 파일 전용(결정 433).
 * ★ 폴더에서 물려받은 권한은 건드리지 않는다(파일에서 지울 수 없고, 폴더가 비공개면 애초에 없다).
 * ★ 던지지 않는다: { removed, failed } — 실패는 기록만 하고 이동·원장은 그대로 둔다(이미 끝난 일이다).
 * @param {string} fileId
 * @returns {Promise<{removed:number, failed:number}>}
 */
async function removePublicLinks(fileId) {
  const out = { removed: 0, failed: 0 };
  if (!fileId) return out;
  const d = _getOAuthDrive() || _getReadDrive();
  if (!d) { out.failed++; return out; }
  let perms = [];
  try {
    const r = await d.permissions.list({ fileId, supportsAllDrives: true,
      fields: 'permissions(id, type, permissionDetails(inherited))' });
    perms = r.data.permissions || [];
  } catch (e) {
    logger.warn(`[Drive] 공개 권한 조회 실패(현금영수증): ${fileId} — ${e.message}`);
    out.failed++; return out;
  }
  for (const p of perms) {
    if (p.type !== 'anyone' && p.type !== 'domain') continue;
    const det = Array.isArray(p.permissionDetails) ? p.permissionDetails : [];
    if (det.length && det.every((x) => x && x.inherited)) continue;   // 폴더에서 물려받은 것
    try {
      await d.permissions.delete({ fileId, permissionId: p.id, supportsAllDrives: true });
      out.removed++;
    } catch (e) {
      logger.warn(`[Drive] 공개 권한 제거 실패(현금영수증): ${fileId} — ${e.message}`);
      out.failed++;
    }
  }
  return out;
}

/**
 * 파일 복사 (Google Drive files.copy) — 원본 유지, 새 폴더에 사본 생성
 * OAuth 우선 → 실패 시 SA 폴백
 * @param {string} fileId - 복사할 원본 파일 ID
 * @param {string} newParentId - 사본을 넣을 대상 폴더 ID
 * @param {string} [newName] - 사본 파일명 (없으면 원본 이름 유지)
 * @returns {{ id, name, webViewLink }}
 */
async function copyFile(fileId, newParentId, newName) {
  const requestBody = { parents: [newParentId] };
  if (newName) requestBody.name = newName;

  const copyParams = {
    fileId,
    requestBody,
    fields: 'id, name, webViewLink',
    supportsAllDrives: true,
  };

  // OAuth 먼저 시도
  const oauth = _getOAuthDrive();
  if (oauth) {
    try {
      const res = await oauth.files.copy(copyParams);
      logger.info(`[Drive] 파일 복사: ${fileId} → ${newParentId}/${res.data.name} (OAuth)`);
      return res.data;
    } catch (oauthErr) {
      logger.warn(`[Drive] OAuth 파일 복사 실패 (SA 재시도): ${oauthErr.message}`);
    }
  }

  // SA 폴백
  const sa = _getReadDrive();
  if (sa) {
    const res = await sa.files.copy(copyParams);
    logger.info(`[Drive] 파일 복사: ${fileId} → ${newParentId}/${res.data.name} (SA)`);
    return res.data;
  }

  throw new Error('Google Drive API가 설정되지 않았습니다. (OAuth 또는 SA 필요)');
}

/**
 * 파일·폴더에 걸린 권한 종류 목록(anyone·domain·user·group) — 내부 보관 폴더가 공개 상태인지 보는 데 쓴다(결정 316).
 * ★ 읽기만 한다. 조회 실패·자격 없음은 null(= 모름) — 부르는 쪽이 「모르면 올리지 않는다」로 접는다.
 * @param {string} fileId
 * @returns {Promise<string[]|null>}
 */
async function listPermissionTypes(fileId) {
  if (!fileId) return null;
  const d = _getOAuthDrive() || _getReadDrive();
  if (!d) return null;
  try {
    // 공유 드라이브는 한 번에 100개까지만 준다 — 끝 페이지까지 다 읽어야 '비공개'라고 말할 수 있다(Codex P1).
    const types = []; let pageToken;
    for (let page = 0; page < 50; page++) {
      const r = await d.permissions.list({ fileId, fields: 'nextPageToken, permissions(type, role)', supportsAllDrives: true,
        pageSize: 100, ...(pageToken ? { pageToken } : {}) });
      types.push(...(r.data.permissions || []).map(p => p.type));
      pageToken = r.data.nextPageToken;
      if (!pageToken) return types;
    }
    logger.warn(`[Drive] 권한 페이지가 너무 많아 끝까지 못 읽음: ${fileId}`);
    return null;   // 다 못 읽었으면 '모른다'
  } catch (e) {
    logger.warn(`[Drive] 권한 조회 실패: ${fileId} — ${e.message}`);
    return null;
  }
}

/**
 * 폴더를 "링크가 있는 모든 사용자 = 읽기"로 공유한다 (업체 보고용 폴더 공유링크).
 *  - tnaks(OAuth=소유자) 자격으로 읽기 권한만 부여 → 업체가 로그인 없이 열람·다운로드.
 *  - 원본은 tnaks 소유 그대로 → 직원이 자기 드라이브에 복제할 필요가 없다(= 직원 용량 0).
 *  - 비파괴·idempotent: 파일을 이동/복제하지 않으며, 이미 anyone 권한이 있으면 생략한다.
 *    공유 해제는 구글 드라이브에서 폴더 '공유 → 링크 제한'으로 언제든 가능(역가능).
 * @param {string} folderId
 * @returns {{ alreadyShared: boolean }}
 */
async function setFolderAnyoneReader(folderId) {
  if (!folderId) throw new Error('folderId가 필요합니다.');
  const d = _getOAuthDrive() || _getReadDrive();
  if (!d) throw new Error('Drive 자격증명이 없습니다. (OAuth 또는 SA 필요)');

  // 현재 anyone 권한 유무 조회 (중복 생성 방지)
  const hasAnyone = async () => {
    try {
      const r = await d.permissions.list({
        fileId: folderId,
        fields: 'permissions(id, type, role)',
        supportsAllDrives: true,
      });
      return (r.data.permissions || []).some(p => p.type === 'anyone' && (p.role === 'reader' || p.role === 'writer'));
    } catch (e) {
      logger.warn(`[Drive] 폴더 권한 조회 실패(계속 진행): ${folderId} — ${e.message}`);
      return false;
    }
  };

  // 이미 링크공유(anyone)면 생략
  if (await hasAnyone()) return { alreadyShared: true };

  try {
    await d.permissions.create({
      fileId: folderId,
      requestBody: { role: 'reader', type: 'anyone' },
      supportsAllDrives: true,
    });
  } catch (e) {
    // 조회가 누락한 사이 이미 공유돼 있으면 구글이 중복 에러를 낸다 → 재확인 후 성공 처리
    if (await hasAnyone()) return { alreadyShared: true };
    throw e;
  }
  logger.info(`[Drive] 폴더 링크공유(anyone reader) 설정: ${folderId}`);
  return { alreadyShared: false };
}

/**
 * 캡처폴더 하위의 차수별 서브폴더 찾기/생성
 * 경로: DRIVE_ROOT / [캡처] 캠페인명 / 차수명(또는 탭명) /
 */
/* ★★ 서브폴더 위치 캐시 — 같은 (부모, 이름) 을 매 요청 Drive 에 다시 묻지 않는다.
   ★ 왜: `findFolderByName` 은 SA 로 먼저 묻고 못 찾으면 OAuth 로 한 번 더 묻는다(최대 왕복 2회).
     Drive 는 파일 크기와 무관하게 **왕복 하나당 0.8~1.5초**라(008 실측) 리뷰 캡처 제출
     4.1초 중 **0.9초가 이 조회 하나**였다(2026-09-23 실측).
   ★ 폴더 ID 는 거의 변하지 않는다 — 바뀌는 경우는 사람이 폴더를 지우거나 옮겼을 때뿐이고,
     그때는 업로드가 실패하면서 `invalidateSubFolderById` 가 그 자리에서 캐시를 비운다
     (다음 시도는 다시 물어 찾거나 새로 만든다 = 자가치유).
   ★ 프로세스 메모리 캐시다 — 재배포하면 비고, 인스턴스마다 따로 데워진다(정합성 문제 없음:
     같은 이름의 폴더를 두 번 만들지 않도록 Drive 조회 결과를 담을 뿐이다). */
const _subFolderCache = new Map();
const SUBFOLDER_TTL_MS = Number(process.env.DRIVE_SUBFOLDER_TTL_MS || 5 * 60 * 1000);
const SUBFOLDER_CACHE_MAX = 500;
const _subKey = (parentFolderId, name) => String(parentFolderId) + '\u0000' + String(name);

/** 그 폴더를 가리키던 캐시를 버린다(업로드가 실패하면 그 자리에서 부른다). */
function invalidateSubFolderById(folderId) {
  if (!folderId) return 0;
  // 미리 찾는 중인 조회가 이 폴더를 늦게 돌려줘도 저장하지 않게 적어 둔다(결정 566)
  for (const w of _subFolderWarming.values()) w.dropped.add(folderId);
  let n = 0;
  for (const [k, e] of _subFolderCache) {
    if (e && e.v && e.v.id === folderId) { _subFolderCache.delete(k); n++; }
  }
  return n;
}

/** 유효한(만료 전) 저장분 — 없으면 null. */
function _freshSubFolder(key) {
  const hit = _subFolderCache.get(key);
  return hit && (Date.now() - hit.ts) < SUBFOLDER_TTL_MS ? hit.v : null;
}

function _putSubFolder(key, folder) {
  // 오래된 항목부터 버려 메모리를 묶어 둔다(첫 항목 = 가장 먼저 들어온 것)
  if (_subFolderCache.size >= SUBFOLDER_CACHE_MAX) {
    const first = _subFolderCache.keys().next().value;
    if (first !== undefined) _subFolderCache.delete(first);
  }
  _subFolderCache.set(key, { v: folder, ts: Date.now() });
}

/* ★★ 결정 566 — 사진을 확인하는 동안(review-precheck) 옵션 폴더를 미리 **찾아만** 둔다.
   올리기(`getOrCreateSubFolder`)가 읽는 같은 저장소를 채운다. 이 함수는
   · 폴더를 만들지 않는다(만드는 것은 올리기뿐) · 「없음」은 저장하지 않는다 · 던지지 않는다
   · 유효한 저장분이 있으면 묻지도 시간을 늘리지도 않는다 · 같은 키는 한 번에 한 조회
   · 조회 중에 버려진 폴더(업로드 실패)는 늦게 돌아와도 저장하지 않는다. */
const _subFolderWarming = new Map();   // key → { done, dropped: Set<folderId> }

async function warmSubFolder(parentFolderId, subFolderName) {
  try {
    if (!parentFolderId || !subFolderName) return;
    const key = _subKey(parentFolderId, subFolderName);
    if (_freshSubFolder(key)) return;
    const running = _subFolderWarming.get(key);
    if (running) return await running.done;

    const entry = { done: null, dropped: new Set() };
    _subFolderWarming.set(key, entry);
    entry.done = findFolderByName(subFolderName, parentFolderId)
      .then((found) => {
        // 그사이 올리기가 저장했으면 그대로 둔다
        if (found && found.id && !entry.dropped.has(found.id) && !_freshSubFolder(key)) _putSubFolder(key, found);
      })
      .finally(() => { _subFolderWarming.delete(key); });
    await entry.done;
  } catch (err) {
    logger.warn(`[Drive] 폴더 미리 찾기 실패(무시): ${err && err.message}`);
  }
}

async function getOrCreateSubFolder(parentFolderId, subFolderName) {
  const key = _subKey(parentFolderId, subFolderName);
  const hit = _freshSubFolder(key);
  if (hit) return hit;

  // 기존 서브폴더 검색
  const existing = await findFolderByName(subFolderName, parentFolderId);
  // 없으면 생성 (OAuth 사용)
  const folder = existing || await createFolder(subFolderName, parentFolderId);

  if (folder && folder.id) _putSubFolder(key, folder);
  return folder;
}

// ═══════════════════════════════════════════════════════════
// 통합 폴더 구조 헬퍼 함수 (AI_REVIEW_FOLDER 기반)
//
// 새 폴더 구조:
//   AI_REVIEW_FOLDER (루트)
//   └── {시트제목} (캠페인=업체)
//       └── {탭명} (작업)
//           ├── [구매캡처]
//           └── [리뷰]
//               └── {옵션폴더} (선택)
// ═══════════════════════════════════════════════════════════

/**
 * 폴더 경로를 순서대로 탐색/생성하여 최종 폴더 ID를 반환
 * @param {string} rootFolderId - 루트 폴더 ID (AI_REVIEW_FOLDER_ID)
 * @param {string[]} folderNames - 생성할 폴더 경로 배열 (예: ['시트명', '탭명', '[구매캡처]'])
 * @returns {{ id, name, webViewLink, path: string[] }}
 */
async function ensureFolderPath(rootFolderId, folderNames) {
  let currentParentId = rootFolderId;
  const resolvedPath = [];

  for (const name of folderNames) {
    if (!name) continue;
    let folder = await findFolderByName(name, currentParentId);
    if (!folder) {
      folder = await createFolder(name, currentParentId);
      logger.info(`[Drive] 폴더 생성: "${name}" in ${currentParentId}`);
    }
    currentParentId = folder.id;
    resolvedPath.push(name);
  }

  return {
    id: currentParentId,
    path: resolvedPath,
    url: `https://drive.google.com/drive/folders/${currentParentId}`,
  };
}

/**
 * 캡처 폴더 경로 확보 (3단계: 시트제목 → 탭명 → [구매캡처])
 * @param {string} rootFolderId - AI_REVIEW_FOLDER_ID
 * @param {string} sheetTitle - 구글 시트 제목 (캠페인/업체명)
 * @param {string} tabName - 탭 이름
 * @returns {{ id, url, path }}
 */
async function ensureCaptureFolderPath(rootFolderId, sheetTitle, tabName) {
  return ensureFolderPath(rootFolderId, [sheetTitle, tabName, '[구매캡처]']);
}

/** 폴더 경로를 생성하지 않고 탐색한다. 중간 경로 하나라도 없으면 null. */
async function findFolderPath(rootFolderId, folderNames) {
  if (!rootFolderId) return null;
  let currentParentId = rootFolderId;
  let folder = null;
  for (const name of folderNames) {
    if (!name) continue;
    folder = await findFolderByName(name, currentParentId);
    if (!folder) return null;
    currentParentId = folder.id;
  }
  return folder ? {
    ...folder,
    url: folder.webViewLink || `https://drive.google.com/drive/folders/${folder.id}`,
  } : null;
}

/**
 * 현금영수증 전용 내부 폴더. 업체에 노출되는 [리뷰]·[구매캡처] 트리의 형제가 아니라
 * 별도 내부 루트 아래에 둔다. CASH_RECEIPT_FOLDER_ID가 있으면 그 전용 루트를 우선한다.
 */
async function ensureReceiptFolderPath(rootFolderId, sheetId, tabName, receiptLabel = '현금영수증') {
  const privateRootId = process.env.CASH_RECEIPT_FOLDER_ID || rootFolderId;
  if (!privateRootId || !sheetId || !tabName) return null;
  const prefix = process.env.CASH_RECEIPT_FOLDER_ID ? [] : ['[내부전용-현금영수증]'];
  return ensureFolderPath(privateRootId, [...prefix, sheetId, tabName, receiptLabel]);
}

/** 현금영수증 전용 내부 폴더를 생성 없이 찾는다. */
async function findReceiptFolderPath(rootFolderId, sheetId, tabName, receiptLabel = '현금영수증') {
  const privateRootId = process.env.CASH_RECEIPT_FOLDER_ID || rootFolderId;
  if (!privateRootId || !sheetId || !tabName) return null;
  const prefix = process.env.CASH_RECEIPT_FOLDER_ID ? [] : ['[내부전용-현금영수증]'];
  return findFolderPath(privateRootId, [...prefix, sheetId, tabName, receiptLabel]);
}

/**
 * 리뷰 폴더 경로 확보 (3~4단계: 시트제목 → 탭명 → [리뷰] → [옵션])
 * @param {string} rootFolderId - AI_REVIEW_FOLDER_ID
 * @param {string} sheetTitle - 구글 시트 제목 (캠페인/업체명)
 * @param {string} tabName - 탭 이름
 * @param {string} [optionFolderName] - 옵션 서브폴더 (선택)
 * @returns {{ id, url, path }}
 */
async function ensureReviewFolderPath(rootFolderId, sheetTitle, tabName, optionFolderName) {
  const pathParts = [sheetTitle, tabName, '[리뷰]'];
  if (optionFolderName) pathParts.push(optionFolderName);
  return ensureFolderPath(rootFolderId, pathParts);
}

/**
 * 동일 이름 파일이 존재하면 휴지통으로 이동 후 true 반환
 * @param {string} parentFolderId - 대상 폴더 ID
 * @param {string} fileName - 파일명
 * @returns {boolean} - 중복이 있어서 삭제했으면 true
 */
async function trashDuplicateFile(parentFolderId, fileName) {
  const escapedName = fileName.replace(/'/g, "\\'");
  const q = `name = '${escapedName}' and '${parentFolderId}' in parents and trashed = false`;
  const params = {
    q,
    fields: 'files(id, name)',
    pageSize: 10,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  };

  const d = _getUploadDrive();
  if (!d) return false;

  // SA → OAuth 순서로 검색
  let files = [];
  const sa = _getReadDrive();
  if (sa) {
    try {
      const res = await sa.files.list(params);
      files = res.data.files || [];
    } catch (_) {}
  }
  if (files.length === 0) {
    const oauth = _getOAuthDrive();
    if (oauth && oauth !== sa) {
      try {
        const res = await oauth.files.list(params);
        files = res.data.files || [];
      } catch (_) {}
    }
  }

  // 발견된 중복 파일들 휴지통 이동
  for (const file of files) {
    try {
      await d.files.update({
        fileId: file.id,
        requestBody: { trashed: true },
        supportsAllDrives: true,
      });
      logger.info(`[Drive] 중복 파일 휴지통 이동: "${file.name}" (${file.id})`);
    } catch (trashErr) {
      logger.warn(`[Drive] 중복 파일 삭제 실패 (${file.id}): ${trashErr.message}`);
    }
  }

  return files.length > 0;
}

/**
 * 리뷰 파일명 생성 규칙: {reviewerName}_{index}_{yyyyMMdd_HHmmss}.{ext}
 * @param {string} reviewerName - 리뷰어 이름
 * @param {number} index - 파일 순번 (1부터)
 * @param {string} mimeType - MIME 타입
 * @returns {string}
 */
function generateReviewFileName(reviewerName, index, mimeType) {
  // mimeType → 확장자 매핑
  const extMap = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/webp': 'webp',
  };
  const ext = extMap[mimeType] || 'jpg';

  // KST 타임스탬프
  const now = new Date();
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const ts = kst.toISOString().replace(/[-:T]/g, '').slice(0, 15).replace(/^(\d{8})(\d{6}).*/, '$1_$2');

  // 이름에서 특수문자 제거
  const safeName = (reviewerName || '익명').replace(/[\/\\:*?"<>|]/g, '_');

  return `${safeName}_${index}_${ts}.${ext}`;
}

/**
 * Google Drive URL에서 폴더 ID 추출
 */
function extractFolderIdFromUrl(url) {
  if (!url) return null;
  const m = (url || '').match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
  return m ? m[1] : null;
}

/**
 * OAuth Drive 상태 진단
 */
function getOAuthStatus() {
  const hasClientId     = !!process.env.DRIVE_OAUTH_CLIENT_ID;
  const hasClientSecret = !!process.env.DRIVE_OAUTH_CLIENT_SECRET;
  const hasRefreshToken = !!process.env.DRIVE_OAUTH_REFRESH_TOKEN;
  const oauthReady      = hasClientId && hasClientSecret && hasRefreshToken;

  return {
    oauthConfigured: oauthReady,
    oauthClientInitialized: !!oauthDrive,
    serviceAccountConfigured: !!drive,
    envVars: {
      DRIVE_OAUTH_CLIENT_ID: hasClientId ? '✅ set' : '❌ missing',
      DRIVE_OAUTH_CLIENT_SECRET: hasClientSecret ? '✅ set' : '❌ missing',
      DRIVE_OAUTH_REFRESH_TOKEN: hasRefreshToken ? '✅ set' : '❌ missing',
    },
  };
}

// ═══════════════════════════════════════════════════════════
// 중복 파일 감지/정리 (md5Checksum 기반)
// ═══════════════════════════════════════════════════════════

/**
 * 폴더 내 모든 파일의 md5Checksum 포함 메타데이터 조회
 * 페이징 처리로 1000건 이상도 지원
 * @param {string} folderId - Google Drive 폴더 ID
 * @returns {Array<{id, name, md5Checksum, createdTime, mimeType}>}
 */
async function listFolderFilesWithHash(folderId) {
  const q = `'${folderId}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'`;
  const allFiles = [];
  let pageToken = null;

  const d = _getReadDrive();
  if (!d) throw new Error('Google Drive API가 설정되지 않았습니다.');

  do {
    const params = {
      q,
      fields: 'nextPageToken, files(id, name, md5Checksum, createdTime, mimeType, size)',
      pageSize: 1000,
      pageToken: pageToken || undefined,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      orderBy: 'createdTime asc',
    };

    const res = await d.files.list(params);
    allFiles.push(...(res.data.files || []));
    pageToken = res.data.nextPageToken;
  } while (pageToken);

  return allFiles;
}

/**
 * 중복 파일 감지 (md5Checksum 기반)
 * - 동일 해시 그룹에서 가장 오래된 파일 1개만 유지, 나머지는 중복으로 표시
 * @param {string} folderId - Google Drive 폴더 ID
 * @returns {{ duplicates: Array<{keep: object, remove: Array<object>}>, totalFiles: number, duplicateGroups: number }}
 */
async function detectDuplicates(folderId) {
  const files = await listFolderFilesWithHash(folderId);
  
  // md5Checksum 기준 그룹핑
  const hashGroups = new Map();
  for (const file of files) {
    if (!file.md5Checksum) continue; // Google Docs 등 해시 없는 파일 제외
    if (!hashGroups.has(file.md5Checksum)) {
      hashGroups.set(file.md5Checksum, []);
    }
    hashGroups.get(file.md5Checksum).push(file);
  }

  // 중복 그룹만 필터 (2개 이상)
  const duplicates = [];
  for (const [hash, group] of hashGroups) {
    if (group.length < 2) continue;
    // createdTime ASC 정렬 (가장 오래된 것 유지)
    group.sort((a, b) => new Date(a.createdTime) - new Date(b.createdTime));
    duplicates.push({
      md5: hash,
      keep: group[0],           // 유지할 파일 (가장 오래된 것)
      remove: group.slice(1),   // 삭제 대상
    });
  }

  return {
    totalFiles: files.length,
    duplicateGroups: duplicates.length,
    duplicateFileCount: duplicates.reduce((sum, g) => sum + g.remove.length, 0),
    duplicates,
  };
}

/**
 * 중복 파일 일괄 휴지통 이동
 * @param {Array<{id: string, name: string}>} filesToTrash - 삭제 대상 파일 목록
 * @returns {{ success: number, failed: number, errors: Array }}
 */
async function trashFiles(filesToTrash) {
  const d = _getUploadDrive();
  if (!d) throw new Error('Google Drive API가 설정되지 않았습니다.');

  let success = 0;
  let failed = 0;
  const errors = [];

  for (const file of filesToTrash) {
    try {
      await d.files.update({
        fileId: file.id,
        requestBody: { trashed: true },
        supportsAllDrives: true,
      });
      success++;
      logger.info(`[Drive-Dedupe] 휴지통 이동: "${file.name}" (${file.id})`);
    } catch (err) {
      failed++;
      errors.push({ fileId: file.id, name: file.name, error: err.message });
      logger.warn(`[Drive-Dedupe] 삭제 실패: "${file.name}" (${file.id}) - ${err.message}`);
    }
  }

  return { success, failed, errors };
}

/** 자동 정리 도중 DB 반영이 실패했을 때 휴지통 이동을 되돌리는 보상 작업. */
async function restoreFiles(filesToRestore) {
  const d = _getUploadDrive();
  if (!d) throw new Error('Google Drive API가 설정되지 않았습니다.');

  let success = 0;
  let failed = 0;
  const errors = [];
  for (const file of filesToRestore) {
    try {
      await d.files.update({
        fileId: file.id,
        requestBody: { trashed: false },
        supportsAllDrives: true,
      });
      success++;
      logger.info(`[Drive-Dedupe] 휴지통 복구: "${file.name}" (${file.id})`);
    } catch (err) {
      failed++;
      errors.push({ fileId: file.id, name: file.name, error: err.message });
      logger.error(`[Drive-Dedupe] 휴지통 복구 실패: "${file.name}" (${file.id}) - ${err.message}`);
    }
  }
  return { success, failed, errors };
}

/**
 * 재귀적 폴더 파일 목록 조회 (서브폴더 포함)
 * - 루트 폴더 + 모든 하위 폴더의 파일을 평탄화하여 반환
 * @param {string} folderId - Google Drive 폴더 ID
 * @param {{ withOwners?: boolean }} [opts] - withOwners=true 면 소유자 정보 포함
 * @returns {Array<{id, name, md5Checksum, createdTime, mimeType, size, parentFolder, owners?}>}
 */
async function listFolderFilesRecursive(folderId, opts = {}) {
  const d = _getReadDrive();
  if (!d) throw new Error('Google Drive API가 설정되지 않았습니다.');

  const fileFields = ['id', 'name', 'md5Checksum', 'createdTime', 'mimeType', 'size'];
  if (opts.withOwners) fileFields.push('owners(emailAddress,displayName)');
  const filesFieldStr = `nextPageToken, files(${fileFields.join(', ')})`;

  const allFiles = [];

  async function _traverse(parentId, parentPath) {
    // 파일 + 폴더 모두 조회
    const q = `'${parentId}' in parents and trashed = false`;
    let pageToken = null;

    do {
      const params = {
        q,
        fields: filesFieldStr,
        pageSize: 1000,
        pageToken: pageToken || undefined,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        orderBy: 'createdTime asc',
      };

      const res = await d.files.list(params);
      const files = res.data.files || [];

      for (const file of files) {
        if (file.mimeType === 'application/vnd.google-apps.folder') {
          // 서브폴더 재귀 탐색
          await _traverse(file.id, parentPath ? `${parentPath}/${file.name}` : file.name);
        } else {
          allFiles.push({ ...file, parentFolder: parentPath || '(root)' });
        }
      }

      pageToken = res.data.nextPageToken;
    } while (pageToken);
  }

  await _traverse(folderId, '');
  return allFiles;
}

/**
 * 파일명에서 리뷰어 이름 추출
 * 패턴: {이름}_{순번}_{타임스탬프}.{확장자}
 *   예: 김수만_1_20260504_143022.jpg → "김수만"
 *       김수만_2.jpg → "김수만"
 *       김수만.jpg → "김수만"
 * @param {string} fileName
 * @returns {string|null}
 */
function extractReviewerNameFromFile(fileName) {
  if (!fileName) return null;
  // 확장자 제거
  const nameWithoutExt = fileName.replace(/\.[^.]+$/, '');
  // 패턴1: 이름_순번_타임스탬프
  const m1 = nameWithoutExt.match(/^(.+?)_\d+_\d{8}_\d{6}$/);
  if (m1) return m1[1].trim();
  // 패턴2: 이름_순번
  const m2 = nameWithoutExt.match(/^(.+?)_\d+$/);
  if (m2) return m2[1].trim();
  // 패턴3: 이름만
  return nameWithoutExt.trim();
}

// ═══════════════════════════════════════════════════════════
// 폴더 후보 검색 (gid/탭명 → Drive 폴더 찾기 & 재연결 지원)
// ═══════════════════════════════════════════════════════════

/**
 * 탭명으로부터 Drive 검색어 후보를 생성
 * 예) "6/1(쿠팡)엘라비에_기미쿠션 골드박스 90건"
 *   → ["6/1(쿠팡)엘라비에_기미쿠션 골드박스 90건", "엘라비에_기미쿠션 골드박스", "기미쿠션 골드박스"]
 * 건수(90↔100)가 바뀌어도 매칭되도록 후미 "N건/N차"와 선두 "날짜(채널)"를 떼어낸 변형을 함께 반환
 */
function deriveFolderSearchTerms(tabName) {
  const name = String(tabName || '').trim();
  const terms = [];
  const add = (t) => { const v = (t || '').trim(); if (v && v.length >= 2 && !terms.includes(v)) terms.push(v); };

  add(name);
  // 선두 날짜+채널 제거: "6/1(쿠팡)" / "6 / 1 (쿠팡)"
  let core = name.replace(/^\s*\d{1,2}\s*\/\s*\d{1,2}\s*(\([^)]*\))?\s*/, '');
  // 후미 건수/차수 제거: " 90건", " 2차"
  core = core.replace(/\s*\d+\s*건\s*$/, '').replace(/\s*\d+\s*차\s*$/, '').trim();
  add(core);
  // 첫 언더스코어 이후(상품 핵심부) — "엘라비에_기미쿠션 골드박스" → "기미쿠션 골드박스"
  const base = core || name;
  if (base.includes('_')) {
    add(base.split('_').slice(1).join('_').replace(/\s*\d+\s*건\s*$/, '').trim());
  }
  return terms;
}

/**
 * 폴더명 부분일치 전역 검색 — SA + OAuth 결과를 병합 (소유자가 달라도 누락 방지)
 * @returns {Promise<Array<{id,name,webViewLink,parents,owner,createdTime}>>}
 */
async function searchFolders(nameContains, opts = {}) {
  const limit = opts.limit || 30;
  const safe = String(nameContains || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").trim();
  if (!safe) return [];
  const params = {
    q: `name contains '${safe}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: 'files(id, name, webViewLink, parents, owners(emailAddress), createdTime)',
    pageSize: Math.min(limit, 100),
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
    orderBy: 'createdTime desc',
  };

  const byId = new Map();
  const sa = _getReadDrive();
  const oauth = _getOAuthDrive();
  for (const [client, label] of [[sa, 'SA'], [oauth, 'OAuth']]) {
    if (!client) continue;
    if (label === 'OAuth' && client === sa) continue;
    try {
      const res = await client.files.list(params);
      for (const f of (res.data.files || [])) {
        if (byId.has(f.id)) continue;
        byId.set(f.id, {
          id: f.id,
          name: f.name,
          webViewLink: f.webViewLink || `https://drive.google.com/drive/folders/${f.id}`,
          parents: f.parents || [],
          owner: (f.owners && f.owners[0] && f.owners[0].emailAddress) || '',
          createdTime: f.createdTime || '',
        });
      }
    } catch (e) {
      logger.warn(`[Drive] ${label} searchFolders 실패: ${e.message}`);
    }
  }
  return [...byId.values()];
}

/**
 * 임의의 Drive 쿼리로 파일을 검색 — SA + OAuth 결과를 병합(소유자가 달라도 누락 방지)하고
 * limit 도달 시까지 페이지네이션한다. (예: fullText/이름/생성일 조건으로 고아 리뷰 캡처 탐색)
 * @param {string} q - Drive v3 files.list q 쿼리
 * @param {{limit?:number, fields?:string}} [opts]
 * @returns {Promise<Array<{id,name,parents,createdTime,owner,mimeType}>>}
 */
async function searchFiles(q, opts = {}) {
  const query = String(q || '').trim();
  if (!query) return [];
  const limit = opts.limit || 500;
  const fields = opts.fields || 'files(id, name, parents, createdTime, mimeType, owners(emailAddress))';
  const fieldStr = `nextPageToken, ${fields}`;

  const byId = new Map();
  const sa = _getReadDrive();
  const oauth = _getOAuthDrive();
  const stats = opts.stats || null; // 진단용: { sa, oauth, saError, oauthError }

  // 페이지네이션 수집 (주어진 params로 끝까지)
  const collect = async (client, params) => {
    let pageToken = null, count = 0;
    do {
      const res = await client.files.list({ ...params, pageToken: pageToken || undefined });
      const fl = res.data.files || [];
      count += fl.length;
      for (const f of fl) {
        if (byId.has(f.id)) continue;
        byId.set(f.id, {
          id: f.id,
          name: f.name,
          parents: f.parents || [],
          createdTime: f.createdTime || '',
          mimeType: f.mimeType || '',
          owner: (f.owners && f.owners[0] && f.owners[0].emailAddress) || '',
        });
      }
      pageToken = res.data.nextPageToken;
    } while (pageToken && byId.size < limit);
    return count;
  };

  // 풀 파라미터 → 실패 시 최소 파라미터로 재시도 (orderBy/allDrives 호환성 회피)
  const base = {
    q: query, fields: fieldStr, pageSize: Math.min(limit, 1000),
    supportsAllDrives: true, includeItemsFromAllDrives: true, orderBy: 'createdTime desc',
  };
  const minimal = { q: query, fields: fieldStr, pageSize: Math.min(limit, 1000) };

  for (const [client, label] of [[sa, 'SA'], [oauth, 'OAuth']]) {
    const key = label === 'SA' ? 'sa' : 'oauth';
    if (!client || (label === 'OAuth' && client === sa)) { if (stats) stats[key] = null; continue; }
    let count = 0, lastErr = null;
    for (const params of [base, minimal]) {
      try { count = await collect(client, params); lastErr = null; break; }
      catch (e) { lastErr = e.message; logger.warn(`[Drive] ${label} searchFiles 실패: ${e.message}`); }
    }
    if (stats) { stats[key] = count; if (lastErr) stats[key + 'Error'] = lastErr; }
  }
  return [...byId.values()];
}

/**
 * 폴더 하위 항목을 SA+OAuth 병합 조회 (소유자가 다른 폴더도 누락 없이)
 */
async function _listChildrenMerged(folderId) {
  const params = {
    q: `'${folderId}' in parents and trashed = false`,
    fields: 'files(id, name, mimeType)',
    pageSize: 1000,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  };
  const byId = new Map();
  const sa = _getReadDrive();
  const oauth = _getOAuthDrive();
  for (const [client, label] of [[sa, 'SA'], [oauth, 'OAuth']]) {
    if (!client) continue;
    if (label === 'OAuth' && client === sa) continue;
    try {
      const res = await client.files.list(params);
      for (const f of (res.data.files || [])) if (!byId.has(f.id)) byId.set(f.id, f);
    } catch (e) {
      logger.warn(`[Drive] ${label} _listChildrenMerged 실패: ${e.message}`);
    }
  }
  return [...byId.values()];
}

/**
 * 폴더 내부 진단: 파일수, 리뷰형식 파일수, 하위폴더 목록
 * 리뷰 업로드 파일명 패턴: {이름}_{순번}[_{yyyyMMdd_HHmmss}].{ext}
 */
async function inspectFolder(folderId) {
  const children = await _listChildrenMerged(folderId);
  const FOLDER = 'application/vnd.google-apps.folder';
  const files = children.filter(c => c.mimeType !== FOLDER);
  const subfolders = children.filter(c => c.mimeType === FOLDER).map(s => ({ id: s.id, name: s.name }));
  const reviewLikeCount = files.filter(f => /_\d+(?:_\d{8}_\d{6})?\.[a-zA-Z0-9]+$/.test(f.name || '')).length;
  return { fileCount: files.length, reviewLikeCount, subfolders };
}

/**
 * 폴더 메타(이름) 조회 — 부모 폴더명 표시용 (SA → OAuth 폴백)
 */
async function getFolderMeta(folderId) {
  if (!folderId) return null;
  const sa = _getReadDrive();
  const oauth = _getOAuthDrive();
  for (const client of [sa, oauth]) {
    if (!client) continue;
    try {
      const res = await client.files.get({ fileId: folderId, fields: 'id, name, owners(emailAddress)', supportsAllDrives: true });
      if (res.data) {
        const owner = (res.data.owners && res.data.owners[0] && res.data.owners[0].emailAddress) || '';
        return { id: res.data.id, name: res.data.name, owner };
      }
    } catch (_) {}
  }
  return null;
}

/**
 * content-disposition 헤더에서 파일명 추출 (없으면 null - 지어내지 않는다)
 */
function _filenameFromDisposition(v) {
  const s = String(v || '');
  if (!s) return null;
  // RFC 5987 filename*=UTF-8''... 우선, 없으면 filename="..."
  let m = /filename\*\s*=\s*[^']*''([^;]+)/i.exec(s);
  if (m) {
    const raw = m[1].trim();
    try { return decodeURIComponent(raw) || null; } catch (_) { return raw || null; }
  }
  m = /filename\s*=\s*"([^"]*)"/i.exec(s) || /filename\s*=\s*([^;]+)/i.exec(s);
  return (m && m[1].trim()) || null;
}

/**
 * Drive 파일 내용을 서버에서 다운로드 (비공개 파일 프록시 스트리밍용)
 *
 * ★★ 왕복 1회 - mime 은 media 응답 헤더가 준다.
 *   종전에는 파일 1장마다 files.get 을 **두 번**(메타 + 본문) 쳤고 프록시에 서버 캐시가
 *   없어서, 31KB 짜리 리뷰 캡처 한 장이 실측 2.0~2.6초였다(크기와 무관 = 왕복 지연이 지배).
 *   media 응답의 content-type 이 곧 그 파일의 mime 이므로 메타 조회가 필요 없다.
 * ★ 헤더로 못 알아낸 경우에만 메타 1회 폴백 - 헤더만 믿고 octet-stream 으로 접으면
 *   <img> 가 안 그려지는 조용한 회귀가 된다(종전 동작 복원 = fail-safe).
 * ★ name 계약 불변: 헤더(content-disposition) -> 메타 -> fileId 순으로 채운다.
 *   소비처 5곳은 buffer/mimeType 만 쓰지만 계약을 좁히지 않는다.
 *
 * @param {string} fileId
 * @returns {{ buffer: Buffer, mimeType: string, name: string }}
 */
async function downloadFile(fileId) {
  const clients = [_getOAuthDrive(), _getReadDrive()].filter(Boolean);
  if (clients.length === 0) throw new Error('Drive 읽기 클라이언트가 없습니다.');
  let lastErr = null;
  for (const d of clients) {
    try {
      const res = await d.files.get(
        { fileId, alt: 'media', supportsAllDrives: true },
        { responseType: 'arraybuffer' }
      );
      // gaxios 는 응답 헤더를 소문자 키 평범한 객체로 변환해 돌려준다
      const hdr = (res && res.headers) || {};
      let mimeType = String(hdr['content-type'] || hdr['Content-Type'] || '').split(';')[0].trim();
      let name = _filenameFromDisposition(hdr['content-disposition'] || hdr['Content-Disposition']);
      if (!mimeType || !name) {
        // 헤더로 못 알아낸 것만 메타 1회 (기본 경로는 왕복 1회)
        try {
          const meta = await d.files.get({ fileId, fields: 'mimeType, name', supportsAllDrives: true });
          mimeType = mimeType || (meta.data && meta.data.mimeType) || '';
          name = name || (meta.data && meta.data.name) || '';
        } catch (_) { /* 메타 실패해도 본문은 이미 받았다 */ }
      }
      return {
        buffer: Buffer.from(res.data),
        mimeType: mimeType || 'application/octet-stream',
        name: name || fileId,
      };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Drive 다운로드 실패');
}

// ═══════════════════════════════════════════════════════════
// 계정/쿼터 진단 + 소유권 점검·이전 (구글드라이브 용량 귀속 확인용)
//
// 구글드라이브 저장용량은 "파일 소유자(owner)" 계정에 귀속된다.
// - 업로드는 OAuth(DRIVE_OAUTH_REFRESH_TOKEN) 계정 소유로 생성되므로,
//   그 토큰이 어느 계정인지가 곧 "용량이 잡히는 계정"이다.
// - 아래 함수들은 (1) 현재 OAuth 계정/쿼터를 노출하고,
//   (2) 캡처/리뷰 폴더 내 파일을 소유자별로 집계하며,
//   (3) tnaks6325(=DRIVE_OWNER_EMAIL)로 소유권 이전을 시도한다.
// ═══════════════════════════════════════════════════════════

/**
 * 바이트를 사람이 읽기 쉬운 단위로 변환
 */
function _humanBytes(n) {
  if (n == null || isNaN(n)) return null;
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let v = Number(n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${i === 0 ? v : v.toFixed(v >= 10 ? 0 : 1)}${units[i]}`;
}

/**
 * 임의의 refresh token으로 OAuth Drive 클라이언트 생성
 * (소유권 이전 시 "현재 소유자(관리자)" 자격으로 행동해야 할 때 사용)
 */
function _buildOAuthDriveFromToken(refreshToken) {
  const clientId     = process.env.DRIVE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.DRIVE_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret || !refreshToken) return null;
  try {
    const oauth2Client = new google.auth.OAuth2(clientId, clientSecret);
    oauth2Client.setCredentials({ refresh_token: refreshToken });
    return google.drive({ version: 'v3', auth: oauth2Client });
  } catch (err) {
    logger.warn(`[Drive] 소스 토큰 OAuth 생성 실패: ${err.message}`);
    return null;
  }
}

/**
 * 현재 Drive 자격증명의 실제 계정/쿼터 진단
 * - OAuth 토큰이 실제로 어느 구글계정인지(emailAddress) + 저장용량 사용량을 반환
 * - 이 이메일이 곧 "구매캡처/리뷰 업로드 용량이 귀속되는 계정"
 * @returns {Promise<object>}
 */
async function getAccountDiagnostics() {
  const expectedOwnerEmail = process.env.DRIVE_OWNER_EMAIL || 'tnaks6325@gmail.com';
  const out = {
    expectedOwnerEmail,
    oauth: {
      configured: getOAuthStatus().oauthConfigured,
      email: null,
      displayName: null,
      matchesExpectedOwner: null,
      quota: null,
      error: null,
    },
    serviceAccount: {
      email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || null,
    },
  };

  const oauth = _getOAuthDrive();
  if (oauth) {
    try {
      const res = await oauth.about.get({ fields: 'user(displayName,emailAddress),storageQuota' });
      const u = (res.data && res.data.user) || {};
      const q = (res.data && res.data.storageQuota) || {};
      out.oauth.email = u.emailAddress || null;
      out.oauth.displayName = u.displayName || null;
      out.oauth.matchesExpectedOwner = out.oauth.email
        ? (out.oauth.email.toLowerCase() === expectedOwnerEmail.toLowerCase())
        : null;
      const limit = q.limit != null ? Number(q.limit) : null;
      const usage = q.usage != null ? Number(q.usage) : null;
      const usageInDrive = q.usageInDrive != null ? Number(q.usageInDrive) : null;
      out.oauth.quota = {
        limit, usage, usageInDrive,
        limitHuman: limit != null ? _humanBytes(limit) : '무제한/알수없음',
        usageHuman: usage != null ? _humanBytes(usage) : null,
        usageInDriveHuman: usageInDrive != null ? _humanBytes(usageInDrive) : null,
        usedPercent: (limit && usage != null) ? Math.round((usage / limit) * 1000) / 10 : null,
      };
    } catch (e) {
      out.oauth.error = e.message;
    }
  }

  return out;
}

/**
 * 폴더(들) 내 파일을 소유자별로 집계 (읽기 전용 — 안전)
 * @param {string[]} folderIds - 재귀 스캔할 폴더 ID 배열
 * @returns {Promise<{ totalFiles, totalBytes, totalHuman, owners, perFolder, errors }>}
 */
async function auditOwnership(folderIds) {
  const byOwner = new Map(); // email -> { fileCount, totalBytes, displayName }
  const perFolder = [];
  const errors = [];
  let totalFiles = 0;
  let totalBytes = 0;

  for (const folderId of folderIds) {
    if (!folderId) continue;
    let files = [];
    try {
      files = await listFolderFilesRecursive(folderId, { withOwners: true });
    } catch (e) {
      errors.push({ folderId, error: e.message });
      continue;
    }

    let folderBytes = 0;
    for (const f of files) {
      const size = f.size ? Number(f.size) : 0;
      const owner = (f.owners && f.owners[0] && f.owners[0].emailAddress) || '(unknown)';
      const displayName = (f.owners && f.owners[0] && f.owners[0].displayName) || '';
      if (!byOwner.has(owner)) byOwner.set(owner, { fileCount: 0, totalBytes: 0, displayName });
      const o = byOwner.get(owner);
      o.fileCount++;
      o.totalBytes += size;
      totalFiles++;
      totalBytes += size;
      folderBytes += size;
    }
    perFolder.push({ folderId, fileCount: files.length, totalBytes: folderBytes, totalHuman: _humanBytes(folderBytes) });
  }

  const owners = [...byOwner.entries()]
    .map(([email, v]) => ({
      email,
      displayName: v.displayName,
      fileCount: v.fileCount,
      totalBytes: v.totalBytes,
      totalHuman: _humanBytes(v.totalBytes),
    }))
    .sort((a, b) => b.totalBytes - a.totalBytes);

  return { totalFiles, totalBytes, totalHuman: _humanBytes(totalBytes), owners, perFolder, errors };
}

/**
 * 폴더(들) 내 "대상 소유자가 아닌" 파일의 소유권을 대상 계정으로 이전
 *
 * ⚠️ 구글 제약: 소유권 이전(permissions.create transferOwnership)은
 *    "현재 소유자" 자격으로만 가능하다.
 *    - 기본(default) 자격: OAuth(tnaks6325) → tnaks 소유 파일만 처리 가능,
 *      관리자(박세희/박은비) 소유 파일은 403으로 실패하며 failures에 기록된다.
 *    - opts.sourceRefreshToken(관리자 계정 토큰)을 주면 그 계정 소유 파일을
 *      tnaks6325로 실제 이전할 수 있다.
 *    - 소비자(Gmail) 계정 간 이전은 수신자 수락이 필요할 수 있다(에러로 표면화).
 *
 * 비파괴: 파일을 삭제/복사하지 않으며, 소유권만 변경(역이전 가능)한다.
 *
 * @param {string[]} folderIds
 * @param {{ targetOwnerEmail?, dryRun?, fromOwners?, sourceRefreshToken? }} opts
 *   - dryRun: 기본 true (계획만, 실제 변경 없음). false 여야 실제 이전.
 *   - fromOwners: 지정 시 해당 이메일 소유 파일만 대상(소문자 비교)
 */
async function transferOwnershipInFolders(folderIds, opts = {}) {
  const targetOwnerEmail = opts.targetOwnerEmail || process.env.DRIVE_OWNER_EMAIL || 'tnaks6325@gmail.com';
  const dryRun = opts.dryRun !== false; // 기본 true
  const fromOwners = (opts.fromOwners || []).map(s => String(s).toLowerCase()).filter(Boolean);

  const sourceClient = opts.sourceRefreshToken ? _buildOAuthDriveFromToken(opts.sourceRefreshToken) : null;
  const actClient = sourceClient || _getOAuthDrive() || _getReadDrive();
  if (!actClient) throw new Error('Drive 자격증명이 없습니다. (OAuth 또는 SA 필요)');

  const summary = { scanned: 0, alreadyOwned: 0, toTransfer: 0, transferred: 0, failed: 0, skipped: 0 };
  const actions = [];
  const failures = [];

  for (const folderId of folderIds) {
    if (!folderId) continue;
    let files = [];
    try {
      files = await listFolderFilesRecursive(folderId, { withOwners: true });
    } catch (e) {
      failures.push({ folderId, error: e.message });
      continue;
    }

    for (const f of files) {
      summary.scanned++;
      const ownerEmail = (f.owners && f.owners[0] && f.owners[0].emailAddress) || '';

      if (ownerEmail && ownerEmail.toLowerCase() === targetOwnerEmail.toLowerCase()) {
        summary.alreadyOwned++;
        continue;
      }
      if (fromOwners.length && !fromOwners.includes((ownerEmail || '').toLowerCase())) {
        summary.skipped++;
        continue;
      }

      summary.toTransfer++;
      if (dryRun) {
        actions.push({ fileId: f.id, name: f.name, currentOwner: ownerEmail || '(unknown)', size: f.size || '0', planned: true });
        continue;
      }

      try {
        await actClient.permissions.create({
          fileId: f.id,
          transferOwnership: true,
          requestBody: { role: 'owner', type: 'user', emailAddress: targetOwnerEmail },
          supportsAllDrives: true,
        });
        summary.transferred++;
        actions.push({ fileId: f.id, name: f.name, from: ownerEmail || '(unknown)', to: targetOwnerEmail, ok: true });
        logger.info(`[Drive-Owner] 소유권 이전: ${f.id} "${f.name}" ${ownerEmail || '(unknown)'} → ${targetOwnerEmail}`);
      } catch (e) {
        summary.failed++;
        failures.push({ fileId: f.id, name: f.name, currentOwner: ownerEmail || '(unknown)', error: e.message });
        logger.warn(`[Drive-Owner] 소유권 이전 실패: ${f.id} "${f.name}" (소유자=${ownerEmail || '?'}): ${e.message}`);
      }
    }
  }

  return { dryRun, targetOwnerEmail, usedSourceToken: !!sourceClient, summary, actions, failures };
}

// Backup-only read surface. These adapters do not expose mutation methods;
// this is a code boundary, not a claim that the credentials are read-only.
function getBackupReadClients() {
  const fields = 'id,name,parents,mimeType,size,md5Checksum,version,modifiedTime,trashed';
  return [{kind:'sa',client:_getReadDrive()}, {kind:'oauth',client:_getOAuthDrive()}]
    .filter(r => r.client).map(({kind,client}) => Object.freeze({
      kind,
      async getMetadata(fileId, signal) {
        const r = await client.files.get({fileId,fields,supportsAllDrives:true}, {timeout:30000,signal});
        return r.data;
      },
      async listChildren(folderId, pageToken, signal) {
        if (!/^[A-Za-z0-9_-]{10,200}$/.test(folderId)) throw new Error('BAD_DESCRIPTOR');
        const r = await client.files.list({q:`'${folderId}' in parents and trashed = false`,
          fields:`nextPageToken,incompleteSearch,files(${fields})`,pageSize:25,
          ...(pageToken ? {pageToken} : {}),supportsAllDrives:true,includeItemsFromAllDrives:true},
          {timeout:30000,signal});
        return r.data;
      },
      async download(fileId, signal) {
        const r = await client.files.get({fileId,alt:'media',supportsAllDrives:true},
          {responseType:'stream',timeout:30000,signal});
        return r.data;
      },
    }));
}

module.exports = {
  getBackupReadClients,
  invalidateSubFolderById,
  listFolderContents,
  downloadFile,
  createFolder,
  renameFile,
  moveAndRenameFile,
  moveFile,
  copyFile,
  getFileParents,
  findFolderByName,
  uploadFileBase64,
  removePublicLinks,
  listPermissionTypes,
  findFolderPath,
  setFolderAnyoneReader,
  getOrCreateSubFolder,
  warmSubFolder,
  getOAuthStatus,
  // 계정/쿼터 진단 + 소유권 점검·이전 (용량 귀속 확인)
  getAccountDiagnostics,
  auditOwnership,
  transferOwnershipInFolders,
  // 새 통합 폴더 구조 함수
  ensureFolderPath,
  ensureCaptureFolderPath,
  ensureReceiptFolderPath,
  findReceiptFolderPath,
  ensureReviewFolderPath,
  trashDuplicateFile,
  generateReviewFileName,
  extractFolderIdFromUrl,
  // 폴더 후보 검색 (찾기 & 재연결)
  deriveFolderSearchTerms,
  searchFolders,
  searchFiles,
  inspectFolder,
  getFolderMeta,
  // 중복 파일 정리
  listFolderFilesWithHash,
  listFolderFilesRecursive,
  detectDuplicates,
  trashFiles,
  restoreFiles,
  extractReviewerNameFromFile,
};

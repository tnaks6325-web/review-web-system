/**
 * photo-bundles.js — 포토사진 자동 분배(1단계) 직원 화면 (결정 511).
 *   ① 공고 수정 창의 세 줄: 「포토 사진」(묶음 수 · [사진 추가 · 묶음 확인]) · 「업체제공 이미지 사용」 · 「업체제공 이미지 첨부기한」(3·5·7일)
 *   ② 묶음 확인 창(㉠): 올리기 → AI 제안(백그라운드) → 사진 옮기기·묶음 합치기·나누기 → 확정. 이미 배정된 묶음은 잠금.
 * ★ 서버 입구 = `/api/trackb/photos/*`(워크데스크 SSO 토큰도 이 경로 아래에서만 통한다). 사진은 헤더 인증 fetch → blob 주소(주소·번호 노출 없음 · 공개 사진 통로 안 씀).
 * ★ 이 파일이 없거나 서버가 옛 버전(404)이면 줄 자체가 숨겨진다 — 「사진 준비 중」 같은 것으로 꾸미지 않는다(모르면 안 보임).
 * ★ 디자인: 기존 워크데스크 색·모양(--card · --line · --accent) 그대로. 화살표(↗)·이니셜 아바타·줄바꿈 알약 나열 없음.
 */
(function (global) {
  'use strict';

  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var base = function () { return (typeof API_BASE_URL !== 'undefined' ? API_BASE_URL : '') + '/api/trackb/photos'; };
  var hdr = function (json) { var h = typeof _getAuthHeaders === 'function' ? _getAuthHeaders() : {}; return json ? Object.assign({ 'Content-Type': 'application/json' }, h) : h; };
  /* ★ 결정 525 — 묶음 버전 번호: 서버가 준 번호를 고칠 때 함께 보낸다(다른 곳에서 먼저 바뀌었으면 서버가 409). 번호가 없으면(옛 서버) 보내지 않는다 = 종전. */
  var ver = function () { return W && W.data && W.data.version != null ? W.data.version : undefined; };
  var curId = function () { return typeof _recruitEditId !== 'undefined' ? _recruitEditId : null; };

  async function call(method, path, body) {
    var resp = await fetch(base() + path, { method: method, headers: hdr(method !== 'GET'), body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
    var j = await resp.json().catch(function () { return {}; });
    /* 서버 기본 오류 처리는 HTTP 200 + error 필드로 오기도 한다 — 성공으로 읽지 않는다 */
    if (!resp.ok || j.ok === false || (j.ok !== true && j.error)) {
      var e = new Error(j.error || '잠시 뒤 다시 시도해 주세요.'); e.status = resp.status; e.code = j.code; throw e;
    }
    return j;
  }

  /* ── 스타일(한 번) ───────────────────────────────────────── */
  function ensureStyle() {
    if (document.getElementById('pbwStyle')) return;
    var st = document.createElement('style'); st.id = 'pbwStyle';
    st.textContent = [
      '.pbw-ov{position:fixed;inset:0;z-index:12000;background:rgba(15,23,42,.45);display:flex;align-items:center;justify-content:center;padding:18px}',
      '.pbw{background:var(--card,#fff);border:1px solid var(--line,#e3e8ef);border-radius:14px;box-shadow:0 10px 36px rgba(16,24,40,.22);width:min(1200px,100%);max-height:calc(100vh - 36px);display:flex;flex-direction:column;overflow:hidden}',
      '.pbw-head{display:flex;align-items:center;gap:12px;padding:12px 18px;border-bottom:1px solid var(--line,#e3e8ef);flex-wrap:wrap}.pbw-head b{font-size:15px;letter-spacing:0}.pbw-head .sub{color:var(--muted,#667085);font-size:12px;flex:1;min-width:0}',
      '.pbw-body{padding:16px 18px;background:var(--paper,#f6f7f9);overflow:auto;flex:1;min-height:0}',
      '.pbw-info{display:flex;gap:10px 18px;align-items:center;flex-wrap:wrap;padding:10px 12px;border:1px solid var(--accent-line,#b7d4fb);background:var(--accent-soft,#eaf3ff);border-radius:10px;font-size:12.5px;color:#12335f}.pbw-info b{color:var(--accent-deep,#0057b8)}',
      '.pbw-info.warn{border-color:#f0dcc0;background:var(--warn-soft,#fff7e8);color:#7a4a05}.pbw-info.bad{border-color:#f3c6c8;background:var(--bad-soft,#fef2f2);color:#b42318}',
      '.pbw-sum{display:flex;gap:6px 14px;flex-wrap:wrap;margin:12px 0 0;font-size:12px;color:var(--muted,#667085)}.pbw-sum b{color:var(--ink,#101828)}',
      '.pbw-tools{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:12px 0}.pbw-tools .sp{flex:1}',
      '.pbw-btn{font:inherit;font-size:12px;font-weight:600;padding:0 13px;height:32px;display:inline-flex;align-items:center;gap:6px;border-radius:9px;border:1px solid var(--line,#e3e8ef);background:var(--card,#fff);color:var(--ink,#101828);cursor:pointer;white-space:nowrap}',
      '.pbw-btn.pri{background:var(--accent,#007aff);color:#fff;border-color:var(--accent,#007aff)}.pbw-btn:disabled{background:var(--card2,#f2f4f7);color:var(--faint,#98a2b3);border-color:var(--card2,#f2f4f7);cursor:not-allowed}.pbw-btn.bad{border-color:#f3b8ba;color:#b42318;background:#fff}',
      '.pbw-sel{display:flex;gap:8px 10px;align-items:center;flex-wrap:wrap;padding:9px 12px;margin:0 0 12px;border:1px solid var(--accent,#007aff);background:#fff;border-radius:10px;font-size:12.5px}',
      '.pbw-sel select{font:inherit;font-size:12px;font-weight:600;height:32px;border-radius:9px;border:1px solid var(--line2,#d0d5dd);padding:0 8px;background:#fff;color:var(--ink,#101828);max-width:100%}',
      '.pbw-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}',
      '.pbw-card{background:var(--card,#fff);border:1px solid var(--line,#e3e8ef);border-radius:12px;padding:12px;min-width:0}.pbw-card.draft{border:1.5px dashed var(--accent,#007aff)}',
      '.pbw-bh{display:flex;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap}.pbw-bh b{font-size:13.5px}.pbw-bh .cnt{color:var(--muted,#667085);font-size:12px;flex:1;min-width:0}.pbw-bh label{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--muted,#667085)}',
      '.pbw-chip{display:inline-flex;align-items:center;height:22px;padding:0 9px;border-radius:6px;font-size:11px;font-weight:700;white-space:nowrap}',
      '.pbw-chip.safe{background:var(--safe-soft,#e7f7ee);color:#11744A}.pbw-chip.warn{background:var(--warn-soft,#fff7e8);color:var(--warn,#b45309);border:1px solid #f0dcc0}.pbw-chip.acc{background:var(--accent-soft,#eaf3ff);color:var(--accent-deep,#0057b8);border:1px solid var(--accent-line,#b7d4fb)}.pbw-chip.draft{background:#fff;color:var(--muted,#667085);border:1px dashed var(--line2,#d0d5dd)}',
      '.pbw-th{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}',
      '.pbw-ph{position:relative;aspect-ratio:1/1;border-radius:8px;overflow:hidden;background:var(--card2,#f2f4f7);border:2px solid transparent;padding:0;cursor:pointer;min-width:0}.pbw-ph img{width:100%;height:100%;object-fit:cover;display:block}.pbw-ph.sel{border-color:var(--accent,#007aff);box-shadow:0 0 0 2px var(--accent-soft,#eaf3ff)}.pbw-ph.locked{cursor:default}',
      '.pbw-ph .lc{position:absolute;right:3px;top:3px;font-style:normal;font-size:11px;font-weight:700;color:var(--warn,#b45309);background:var(--warn-soft,#fff7e8);border:1px solid #f0dcc0;border-radius:5px;padding:0 5px;line-height:16px}',
      '.pbw-bd{margin:10px 0 0;font-size:12px;color:var(--muted,#667085)}.pbw-lock{margin:6px 0 0;font-size:11.5px;color:var(--faint,#98a2b3)}.pbw-act{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}',
      '.pbw-opt{display:flex;align-items:center;gap:8px;margin:0 0 10px;font-size:12px;color:var(--muted,#667085)}.pbw-opt select{font:inherit;font-size:12px;font-weight:600;flex:1;min-width:0;height:32px;border-radius:9px;border:1px solid var(--line2,#d0d5dd);padding:0 8px;background:#fff;color:var(--ink,#101828)}.pbw-opt.need select{border-color:var(--warn,#b45309)}.pbw-opt b{flex:1;min-width:0;color:var(--ink,#101828);overflow-wrap:anywhere}',
      '.pbw-optnote{margin:-4px 0 10px;font-size:11.5px;color:var(--warn,#b45309)}',
      '.pbw-tray{margin-top:12px;background:var(--card,#fff);border:1px solid var(--line,#e3e8ef);border-radius:12px;padding:12px}.pbw-tray .pbw-th{grid-template-columns:repeat(8,minmax(0,1fr))}',
      '.pbw-foot{display:flex;gap:10px;align-items:center;justify-content:flex-end;padding:12px 18px;border-top:1px solid var(--line,#e3e8ef);background:var(--card,#fff);flex-wrap:wrap}.pbw-foot .msg{flex:1;color:var(--muted,#667085);font-size:12px;min-width:200px}',
      '.pbw-empty{padding:28px 12px;text-align:center;color:var(--muted,#667085);font-size:13px}',
      '@media (max-width:900px){.pbw-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.pbw-tray .pbw-th{grid-template-columns:repeat(4,minmax(0,1fr))}}',
      '@media (max-width:640px){.pbw-ov{padding:0;align-items:stretch}.pbw{max-height:100vh;border-radius:0}.pbw-grid{grid-template-columns:1fr}.pbw-head,.pbw-body,.pbw-foot{padding-left:12px;padding-right:12px}.pbw-foot .pbw-btn,.pbw-sel .pbw-btn{flex:1;justify-content:center}}',
      '#recruitModal .rf-compact-main .pbw-rowbtn{height:26px;padding:0 10px;border:1px solid #D5DDE8;border-radius:6px;background:#fff;color:#0066cc;font:inherit;font-size:11px;font-weight:600;white-space:nowrap;cursor:pointer}',
      '#recruitModal .rf-compact-main .pbw-rowbtn:disabled{color:#98A2B3;cursor:not-allowed}',
      '#recruitModal .rf-compact-main .pbw-rowsum{font-size:11px;font-weight:700}',
      '#recruitModal .rf-compact-main .pbw-rowhint{margin:0;color:#617087;font-size:11px;line-height:1.5}',
      '#recruitModal .rf-compact-main .pbw-rowhelp{margin:6px 0 0;padding:9px 11px;border-radius:8px;background:#F5F7FA;border:1px solid #DCE3EC;color:#45536A;font-size:11.5px;line-height:1.55}',
    ].join('\n');
    document.head.appendChild(st);
  }

  /* ── 공고 수정 창의 세 줄 ──────────────────────────────── */
  var WAIT_CHOICES = [3, 5, 7];   // ★ 첨부기한은 3·5·7일 세 가지만(서버도 이 밖은 거절)
  /** 저장돼 있던 값이 3·5·7 밖(옛 설정)이면 화면은 가장 가까운 선택지로 보인다(동률은 긴 쪽 — 업체에 시간을 더 준다). 서버 값은 저장할 때까지 그대로. */
  function nearestWait(v) {
    var n = Number(v); if (!isFinite(n)) return 3;
    var best = 3; WAIT_CHOICES.forEach(function (c) { if (Math.abs(c - n) < Math.abs(best - n) || (Math.abs(c - n) === Math.abs(best - n) && c > best)) best = c; });
    return best;
  }
  var row = { campaignId: null, loaded: { use: false, wait: 3 }, use: false, wait: 3, raw: null, supported: false, enabled: true };
  function rowEls() { return { wrap: document.getElementById('rf_photo_rows'), sum: document.getElementById('rf_photo_sum'), hint: document.getElementById('rf_photo_hint'), btn: document.getElementById('rf_photo_open'), use: document.getElementById('rf_photo_use'), wait: document.getElementById('rf_photo_wait') }; }
  function paintRow() {
    var e = rowEls(); if (!e.wrap) return;
    document.querySelectorAll('#rf_photo_use_toggle button').forEach(function (b) { b.classList.toggle('active', (b.getAttribute('data-photo-use') === '1') === row.use); });
    document.querySelectorAll('#rf_photo_wait_toggle button').forEach(function (b) { b.classList.toggle('active', Number(b.getAttribute('data-photo-wait')) === row.wait); });
    if (e.use) e.use.value = row.use ? '1' : '0';
    if (e.wait) e.wait.value = String(row.wait);
    var note = document.getElementById('rf_photo_wait_tag'); if (note) note.textContent = (row.raw != null && WAIT_CHOICES.indexOf(row.raw) < 0 && row.wait === row.loaded.wait) ? '지금 저장된 값은 ' + row.raw + '일이에요' : row.wait === 3 ? '기본 3일' : row.wait + '일';
  }
  function hideRow(why) {
    var e = rowEls(); if (!e.wrap) return;
    e.wrap.hidden = true; e.wrap.style.display = 'none';
    row.campaignId = null; row.supported = false;
  }
  function showRow() { var e = rowEls(); if (!e.wrap) return; e.wrap.hidden = false; e.wrap.style.display = ''; }
  /** 공고 수정 창이 공고를 불러온 뒤 — 줄을 채운다. 새 공고(번호 없음)·리뷰어 공고수정 토큰·옛 서버(404)는 줄을 숨긴다. */
  async function mountRow(camp, campaignId) {
    ensureStyle();
    var e = rowEls(); if (!e.wrap) return;
    try {
      var scoped = false; try { scoped = typeof _rfIsReviewerScopedEditor === 'function' && _rfIsReviewerScopedEditor(); } catch (_) {}
      if (!campaignId || scoped) { hideRow(); return; }
      row.campaignId = String(campaignId);
      row.use = !!(camp && camp.photo_use === true);
      var w = Number(camp && camp.photo_wait_days); row.raw = Number.isInteger(w) ? w : null; row.wait = row.raw == null ? 3 : nearestWait(row.raw);
      row.loaded = { use: row.use, wait: row.wait };
      showRow(); paintRow();
      if (e.sum) e.sum.textContent = '불러오는 중…'; if (e.hint) e.hint.textContent = ''; if (e.btn) e.btn.disabled = true;
      var j = await call('GET', '/overview?campaignId=' + encodeURIComponent(row.campaignId));
      if (String(row.campaignId) !== String(campaignId)) return;
      row.supported = !!j.supported; row.enabled = j.enabled !== false;
      var c = j.counts || {};
      if (!row.enabled) { e.sum.textContent = '지금은 쓰지 않음'; e.hint.textContent = '사진 나눠 주기가 꺼져 있어요(관리자 설정).'; e.btn.disabled = true; return; }
      if (!row.supported) { e.sum.textContent = '이 공고는 쓸 수 없어요'; e.hint.textContent = j.reason || ''; e.btn.disabled = true; return; }
      e.sum.textContent = c.photos ? '묶음 ' + (c.bundles || 0) + '개 · 사진 ' + c.photos + '장' : '사진 없음';
      e.hint.textContent = c.photos ? '남음 ' + (c.free || 0) + ' · 누구에게 감 ' + (c.assigned || 0) + ' · 사용됨 ' + (c.used || 0) + ' · 확정 전 ' + (c.draft || 0) : '업체가 준 사진을 올리면 AI 가 배경별로 묶어 줘요.';
      e.btn.disabled = false;
    } catch (err) {
      if (err && (err.status === 404 || err.status === 401 || err.status === 403)) { hideRow(); return; }   // 옛 서버·권한 없음 = 줄 숨김(모르면 안 보임)
      if (e.sum) e.sum.textContent = '불러오지 못했어요'; if (e.hint) e.hint.textContent = '잠시 뒤 창을 다시 열어 주세요.'; if (e.btn) e.btn.disabled = true;
    }
  }
  function resetRow() { hideRow(); row.use = false; row.wait = 3; row.raw = null; row.loaded = { use: false, wait: 3 }; }
  function setUse(on, btn) { row.use = !!on; paintRow(); }
  function setWait(n, btn) { var v = Number(n); if (WAIT_CHOICES.indexOf(v) < 0) return; row.wait = v; paintRow(); }
  /** 공고 저장이 끝난 뒤 — 바뀐 설정만 보낸다. 실패해도 공고 저장은 이미 끝났으니 안내 문장만 돌려준다. */
  async function saveSettings(campaignId) {
    if (!row.campaignId || String(row.campaignId) !== String(campaignId) || !row.supported) return { ok: true, skipped: true };
    var body = { campaignId: String(campaignId) };
    if (row.use !== row.loaded.use) body.photoUse = row.use;
    if (row.wait !== row.loaded.wait) body.waitDays = row.wait;
    if (Object.keys(body).length === 1) return { ok: true, skipped: true };
    try { await call('POST', '/settings', body); row.loaded = { use: row.use, wait: row.wait }; return { ok: true }; }
    catch (err) { return { ok: false, error: '업체제공 이미지 설정이 저장되지 않았습니다 — ' + (err && err.message ? err.message : '잠시 뒤') + ' 다시 저장해 주세요' }; }
  }

  /* ── 묶음 확인 창(㉠) ─────────────────────────────────── */
  var W = null;   // { id, data, sel:Set, selB:Set, thumbs:Map, poll, busy, up:{done,total,fail} }
  function fileOf(id) { return base() + '/image?campaignId=' + encodeURIComponent(W.id) + '&itemId=' + id + '&thumb=1'; }
  var thumbQ = [], thumbRun = 0;
  function pumpThumbs() {
    while (thumbRun < 4 && thumbQ.length) {
      (function (job) {
        thumbRun++;
        fetch(job.url, { headers: hdr(false), cache: 'no-store' }).then(function (r) { if (!r.ok) throw new Error('x'); return r.blob(); })
          .then(function (b) { if (job.w !== W) return; var u = URL.createObjectURL(b); job.w.thumbs.set(job.id, u); document.querySelectorAll('img[data-pbi="' + job.id + '"]').forEach(function (im) { im.src = u; }); })
          .catch(function () { /* 못 불러온 사진은 빈 칸 */ }).then(function () { thumbRun--; pumpThumbs(); });
      })(thumbQ.shift());
    }
  }
  function want(id) { if (!W || W.thumbs.has(id) || thumbQ.some(function (j) { return j.id === id && j.w === W; })) return; thumbQ.push({ id: id, url: fileOf(id), w: W }); }
  function thumbHtml(p, locked) {
    var src = W.thumbs.get(p.id) || ''; if (!src) want(p.id);
    var sel = W.sel.has(p.id);
    return '<button type="button" class="pbw-ph' + (sel ? ' sel' : '') + (locked ? ' locked' : '') + '" data-pbp="' + p.id + '" aria-pressed="' + sel + '" aria-label="사진 ' + p.id + (locked ? '(이미 배정됨)' : '') + '"><img data-pbi="' + p.id + '" alt=""' + (src ? ' src="' + esc(src) + '"' : '') + '>' + (p.lowConf ? '<em class="lc">확인</em>' : '') + '</button>';
  }
  function statusChip(b) {
    if (b.assignment) return b.assignment.reviewed ? '<span class="pbw-chip safe">사용됨</span>' : '<span class="pbw-chip warn">누구에게 감</span>';
    return b.status === 'confirmed' ? '<span class="pbw-chip acc">남음</span>' : '<span class="pbw-chip draft">확정 전 · AI 제안</span>';
  }
  /* ── 옵션 지정(결정 573) — 옵션이 여러 개인 공고에서만. 서버가 options 를 주지 않으면(옵션 하나·옛 서버) 아무것도 그리지 않는다 ── */
  function optList() { var o = W && W.data && W.data.options; return Array.isArray(o) && o.length > 1 ? o : null; }
  function scopeOk(b) { var c = b.scope; return !!c && (c.all === true || (Array.isArray(c.keys) && c.keys.length > (Number(c.missing) || 0))); }
  /** 고를 수 있는 것 = 모든 옵션 공통 · 상품 통째(옵션이 둘 이상인 상품이 여럿일 때) · 옵션 하나씩. 값은 번호(옵션 이름을 속성에 그대로 넣지 않는다). */
  function optChoices() {
    var o = optList() || [], by = [], seen = {};
    o.forEach(function (x) { var k = String(x.product || ''); if (!k) return; if (!Object.prototype.hasOwnProperty.call(seen, k)) { seen[k] = by.length; by.push({ name: k, keys: [] }); } by[seen[k]].keys.push(x.key); });
    var out = [{ label: '모든 옵션 공통', scope: { all: true } }];
    if (by.length > 1) by.forEach(function (g) { if (g.keys.length > 1) out.push({ label: g.name + ' 전체 (옵션 ' + g.keys.length + '개)', scope: { keys: g.keys } }); });
    o.forEach(function (x) { out.push({ label: (by.length > 1 && x.product && String(x.label).indexOf(x.product) < 0 ? x.product + ' · ' : '') + x.label + (x.closed ? ' (마감된 옵션)' : ''), scope: { keys: [x.key] } }); });
    return out;
  }
  function sameScope(a, b) { if (!a || !b) return false; if (a.all || b.all) return !!a.all && !!b.all; return a.keys.slice().sort().join('\n') === (b.keys || []).slice().sort().join('\n'); }
  function scopeText(b) {
    if (!scopeOk(b)) return '안 정함';
    var hit = optChoices().filter(function (c) { return sameScope(b.scope, c.scope); })[0]; if (hit) return hit.label;
    return b.scope.keys.map(function (k) { var x = optList().filter(function (o) { return o.key === k; })[0]; return x ? x.label : ''; }).filter(Boolean).join(', ');
  }
  function optHtml(b, canUse) {
    if (!optList()) return '';
    if (b.assignment) return '<div class="pbw-opt"><span>옵션</span><b>' + esc(scopeText(b)) + '</b></div>';
    var ok = scopeOk(b), ch = optChoices(), at = -1;
    if (ok) ch.forEach(function (c, i) { if (at < 0 && sameScope(b.scope, c.scope)) at = i; });
    return '<div class="pbw-opt' + (ok ? '' : ' need') + '"><label for="pbwOpt' + b.id + '">옵션</label><select id="pbwOpt' + b.id + '" data-pbo="' + b.id + '"' + (canUse && !W.busy ? '' : ' disabled') + '>' +
      (at < 0 ? '<option value="" selected disabled>' + (ok ? esc(scopeText(b)) : '어느 옵션의 사진인가요?') + '</option>' : '') +
      ch.map(function (c, i) { return '<option value="' + i + '"' + (i === at ? ' selected' : '') + '>' + esc(c.label) + '</option>'; }).join('') + '</select></div>' +
      (!ok && b.scope ? '<p class="pbw-optnote">골라 둔 옵션이 공고에서 없어졌어요. 다시 골라 주세요.</p>' : '');
  }
  /** 옵션별 남음·기다림 — 어느 옵션 사진이 모자란지 한 줄로. */
  function optSumHtml() {
    var o = optList(), by = W.data.byOption; if (!o || !Array.isArray(by)) return '';
    /* short = 서버가 실제 배분 순서로 계산한 「사진을 못 받는 사람」. 묶음 하나가 여러 옵션에 걸치면 waiting-free 로는 모자람이 안 보인다. */
    var lack = function (x) { return x.short != null ? Number(x.short) || 0 : Math.max(0, Number(x.waiting) - Number(x.free)); };
    var short = by.filter(function (x) { return lack(x) > 0; }).map(function (x) { var hit = o.filter(function (y) { return y.key === x.key; })[0]; return '<span>' + esc(hit ? hit.label : x.key) + ' <b>' + lack(x) + '명</b></span>'; });
    var un = Number(W.data.unknownOption) || 0;
    return (short.length ? '<div class="pbw-sum"><span>사진이 모자란 옵션</span>' + short.join('') + '</div>' : '') +
      (un ? '<div class="pbw-info warn" style="margin-top:12px"><span>어느 옵션을 샀는지 알 수 없는 참여자가 ' + un + '명 있어요. 이분들께는 「모든 옵션 공통」 사진만 나가요.</span></div>' : '');
  }
  function render() {
    if (!W) return; var d = W.data, ov = document.getElementById('pbwOv'); if (!ov) return;
    var c = d.counts || {}, bundles = d.bundles || [], un = d.unclassified || [];
    var draft = bundles.filter(function (b) { return b.status !== 'confirmed' && !b.assignment; });
    var grouping = d.grouping && d.grouping.status === 'running';
    var info;
    if (!d.enabled) info = '<div class="pbw-info bad">지금은 사진 나눠 주기를 쓰지 않고 있어요(관리자 설정). 사진은 리뷰어에게 나가지 않아요.</div>';
    else if (!d.supported) info = '<div class="pbw-info bad">' + esc(d.reason || '이 공고는 사진을 나눠 줄 수 없어요.') + '</div>';
    else if (grouping) info = '<div class="pbw-info warn"><span><b>AI 가 사진을 묶는 중이에요.</b> 보통 10~30초 걸려요. 끝나면 이 화면이 저절로 바뀝니다.</span></div>';
    else if (d.grouping && d.grouping.status === 'failed' && un.length) info = '<div class="pbw-info warn"><span><b>AI 가 묶지 못했어요.</b> 사진은 아래 「묶음 못 정한 사진」에 있어요. [AI 로 다시 묶기]를 누르거나 손으로 묶어 주세요.</span></div>';
    else info = '<div class="pbw-info"><span><b>AI 는 제안만 해요.</b> ' + (draft.length ? '확정 전 묶음 ' + draft.length + '개는 [확정]을 눌러야 리뷰어에게 나갑니다.' : '확정된 묶음만 리뷰어에게 나갑니다.') + '</span><span>배경이 같은 사진끼리 한 묶음 = 리뷰어 한 명</span></div>';
    var sum = '<div class="pbw-sum"><span>묶음 <b>' + (c.bundles || 0) + '</b>개</span><span>남음 <b>' + (c.free || 0) + '</b></span><span>누구에게 감 <b>' + (c.assigned || 0) + '</b></span><span>사용됨 <b>' + (c.used || 0) + '</b></span><span>확정 전 <b>' + (c.draft || 0) + '</b></span><span>사진 <b>' + (c.photos || 0) + '</b>/' + (d.limit || 300) + '장</span></div>';
    var canUse = d.enabled && d.supported;
    var multi = !!optList(), need = multi ? bundles.filter(function (b) { return !b.assignment && !scopeOk(b); }).length : 0, needDraft = multi ? draft.filter(function (b) { return !scopeOk(b); }).length : 0;
    if (multi && need && canUse && !grouping) info += '<div class="pbw-info warn" style="margin-top:8px"><span><b>옵션을 안 고른 묶음이 ' + need + '개 있어요.</b> 묶음마다 어느 옵션의 사진인지 고르면, 그 옵션을 산 분께만 나가요.</span>' + (needDraft > 1 ? '<button type="button" class="pbw-btn" data-pba="scopeRest"' + (W.busy ? ' disabled' : '') + '>확정 전 묶음 모두 「모든 옵션 공통」으로</button>' : '') + '</div>';
    var nSel = W.sel.size, nB = W.selB.size;
    var tools = '<div class="pbw-tools"><button type="button" class="pbw-btn pri" data-pba="upload"' + (canUse && !W.busy ? '' : ' disabled') + '>사진 더 올리기</button>' +
      '<button type="button" class="pbw-btn" data-pba="merge"' + (canUse && nB >= 2 && !W.busy ? '' : ' disabled') + '>묶음 합치기' + (nB ? ' (' + nB + ')' : '') + '</button>' +
      '<button type="button" class="pbw-btn" data-pba="split"' + (canUse && nSel >= 1 && !W.busy ? '' : ' disabled') + ' title="고른 사진을 새 묶음으로 뺍니다">묶음 나누기</button>' +
      '<button type="button" class="pbw-btn" data-pba="regroup"' + (canUse && un.length && !grouping && !W.busy ? '' : ' disabled') + ' title="묶음 없는 사진을 AI 가 다시 묶습니다">AI 로 다시 묶기</button><span class="sp"></span>' +
      (W.up && W.up.total ? '<span class="pbw-sum" style="margin:0">올리는 중 <b>' + W.up.done + '</b>/' + W.up.total + (W.up.fail ? ' · 실패 <b>' + W.up.fail + '</b>' : '') + '</span>' : '') + '</div>';
    var movable = bundles.filter(function (b) { return !b.assignment; });
    var selbar = nSel ? '<div class="pbw-sel"><span>선택한 사진 <b>' + nSel + '장</b></span><select id="pbwTo" aria-label="옮길 묶음">' +
      movable.map(function (b) { return '<option value="' + b.id + '">묶음 ' + b.no + ' 로 옮기기</option>'; }).join('') +
      '<option value="new">새 묶음으로 빼기</option><option value="none">묶음 밖(미분류)으로</option></select>' +
      '<button type="button" class="pbw-btn pri" data-pba="move"' + (W.busy ? ' disabled' : '') + '>옮기기</button><button type="button" class="pbw-btn" data-pba="clear">선택 풀기</button><button type="button" class="pbw-btn bad" data-pba="del"' + (W.busy ? ' disabled' : '') + '>사진 지우기</button></div>' : '';
    var cards = bundles.map(function (b) {
      var locked = !!b.assignment;
      var bd = locked ? '<p class="pbw-bd">작업표 ' + b.assignment.rowIndex + '번 줄 · ' + (b.assignment.reviewed ? '리뷰 제출까지 끝남' : '리뷰 쓰는 중') + '</p><p class="pbw-lock">이미 리뷰어에게 보인 묶음이라 사진을 빼거나 옮길 수 없어요.</p>'
        : (b.status === 'confirmed' ? '<p class="pbw-bd">아직 아무도 안 받았어요</p>' : '');
      var act = (!locked && b.status !== 'confirmed') ? '<div class="pbw-act"><button type="button" class="pbw-btn pri" data-pba="confirm1" data-b="' + b.id + '"' + (canUse && !W.busy && (!multi || scopeOk(b)) ? '' : ' disabled') + '>이 묶음 확정</button></div>' : '';
      var pick = locked ? '' : '<label><input type="checkbox" data-pbb="' + b.id + '"' + (W.selB.has(b.id) ? ' checked' : '') + '> 합치기 선택</label>';
      return '<article class="pbw-card' + (b.status !== 'confirmed' && !locked ? ' draft' : '') + '"><header class="pbw-bh"><b>묶음 ' + b.no + '</b><span class="cnt">사진 ' + b.photos.length + '장</span>' + statusChip(b) + pick + '</header>' + optHtml(b, canUse) + '<div class="pbw-th">' + b.photos.map(function (p) { return thumbHtml(p, locked); }).join('') + '</div>' + bd + act + '</article>';
    }).join('');
    var tray = un.length ? '<div class="pbw-tray"><div class="pbw-bh"><b>묶음 못 정한 사진</b><span class="cnt">AI 가 어느 배경인지 못 정했어요 · ' + un.length + '장</span><span class="pbw-chip draft">리뷰어에게 안 나가요</span></div><div class="pbw-th">' + un.map(function (p) { return thumbHtml(p, false); }).join('') + '</div></div>' : '';
    var empty = !bundles.length && !un.length ? '<div class="pbw-empty">아직 올린 사진이 없어요. [사진 더 올리기]로 업체가 준 사진을 올려 주세요(한 작업에 ' + (d.limit || 300) + '장까지).</div>' : '';
    var foot = '<span class="msg">' + (needDraft ? '옵션을 안 고른 묶음 ' + needDraft + '개를 먼저 정하면 확정할 수 있어요.' : draft.length || un.length ? (draft.length ? '확정 전 묶음 ' + draft.length + '개' : '') + (draft.length && un.length ? ' · ' : '') + (un.length ? '못 정한 사진 ' + un.length + '장. 못 정한 사진은 그대로 두어도 확정할 수 있어요.' : '') : '모두 확정됐어요.') + '</span>' +
      '<button type="button" class="pbw-btn" data-pba="close">닫기</button><button type="button" class="pbw-btn pri" data-pba="confirmAll"' + (canUse && draft.length && !needDraft && !W.busy ? '' : ' disabled') + '>확정 전 묶음 확정 (' + draft.length + '개)</button>';
    ov.querySelector('.pbw-body').innerHTML = info + sum + optSumHtml() + tools + selbar + (cards ? '<div class="pbw-grid">' + cards + '</div>' : '') + tray + empty;
    ov.querySelector('.pbw-foot').innerHTML = foot;
    var err = W.err ? '<div class="pbw-info bad" style="margin-top:12px"><span>' + esc(W.err) + '</span>' + (W.errCode === 'version_conflict' ? '<button type="button" class="pbw-btn" data-pba="reload">새로 불러오기</button>' : '') + '</div>' : '';
    if (err) ov.querySelector('.pbw-body').insertAdjacentHTML('afterbegin', err);
    pumpThumbs();
  }
  async function refresh(keepErr) {
    if (!W) return; var w = W;
    try {
      var j = await call('GET', '/overview?campaignId=' + encodeURIComponent(w.id));
      if (W !== w) return;
      w.data = j; if (!keepErr) { w.err = ''; w.errCode = ''; }
      // 지워진 사진·묶음은 선택에서 뺀다
      var ids = new Set(); (j.bundles || []).forEach(function (b) { b.photos.forEach(function (p) { ids.add(p.id); }); }); (j.unclassified || []).forEach(function (p) { ids.add(p.id); });
      w.sel.forEach(function (id) { if (!ids.has(id)) w.sel.delete(id); });
      var bids = new Set((j.bundles || []).filter(function (b) { return !b.assignment; }).map(function (b) { return b.id; }));
      w.selB.forEach(function (id) { if (!bids.has(id)) w.selB.delete(id); });
      render(); schedulePoll();
    } catch (e) { if (W === w) { w.err = e.message || '불러오지 못했어요.'; render(); } }
  }
  function schedulePoll() {
    if (!W) return; clearTimeout(W.poll);
    if (W.data && W.data.grouping && W.data.grouping.status === 'running') { var w = W; W.poll = setTimeout(function () { if (W === w) refresh(); }, 3000); }
  }
  async function act(fn, okMsg) {
    if (!W || W.busy) return; var w = W; w.busy = true; w.err = ''; render();
    try { await fn(); } catch (e) { if (W === w) { w.err = e.message || '처리하지 못했어요.'; w.errCode = e.code || ''; } }
    if (W === w) { w.busy = false; await refresh(true); }
  }
  async function uploadFiles(files) {
    var list = Array.prototype.slice.call(files || []).filter(function (f) { return /^image\//i.test(f.type) || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name); });
    if (!W || !list.length) return;
    var w = W, room = (w.data.limit || 300) - ((w.data.counts && w.data.counts.photos) || 0);
    if (list.length > room) { w.err = '한 작업에 사진은 ' + (w.data.limit || 300) + '장까지예요. 지금 ' + Math.max(0, room) + '장만 더 올릴 수 있어요.'; list = list.slice(0, Math.max(0, room)); }
    if (!list.length) { render(); return; }
    w.busy = true; w.up = { done: 0, total: list.length, fail: 0 }; render();
    var next = 0, lastErr = '';
    var worker = async function () {
      while (next < list.length && W === w) {
        var f = list[next++];
        try {
          var dataUrl = await new Promise(function (res, rej) { var r = new FileReader(); r.onload = function () { res(String(r.result)); }; r.onerror = rej; r.readAsDataURL(f); });
          if (f.size > 6 * 1024 * 1024 && global.ImageShrink && typeof global.ImageShrink.fromDataUrl === 'function') { var sh = await global.ImageShrink.fromDataUrl(dataUrl, 2400, 0.9, { longest: true }); if (sh) dataUrl = sh; }
          await call('POST', '/upload', { campaignId: w.id, imageBase64: dataUrl.split(',')[1], mimeType: (/^data:([^;,]+)/.exec(dataUrl) || [])[1] || f.type || 'image/jpeg', fileName: f.name });
        } catch (e) { w.up.fail++; lastErr = e.message || ''; }
        w.up.done++; if (W === w) render();
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (W !== w) return;
    var ok = w.up.done - w.up.fail;
    if (w.up.fail) w.err = '사진 ' + w.up.fail + '장은 올리지 못했어요' + (lastErr ? ' — ' + lastErr : '') + '.';
    w.up = null;
    if (ok > 0) { try { await call('POST', '/group', { campaignId: w.id }); } catch (e) { w.err = (w.err ? w.err + ' ' : '') + 'AI 묶기를 시작하지 못했어요 — ' + (e.message || '') + ' [AI 로 다시 묶기]를 눌러 주세요.'; } }
    w.busy = false; await refresh(true);
  }
  function onClick(ev) {
    if (!W) return;
    var t = ev.target; var btn = t.closest && t.closest('[data-pba]'); var ph = t.closest && t.closest('[data-pbp]');
    if (ph && !ph.classList.contains('locked')) { var id = Number(ph.getAttribute('data-pbp')); if (W.sel.has(id)) W.sel.delete(id); else W.sel.add(id); render(); return; }
    if (!btn) return; var a = btn.getAttribute('data-pba');
    if (a === 'close') return close();
    if (a === 'upload') { var inp = document.getElementById('pbwFile'); if (inp) inp.click(); return; }
    if (a === 'clear') { W.sel.clear(); return render(); }
    if (a === 'move' || a === 'split') {
      var to = a === 'split' ? 'new' : (document.getElementById('pbwTo') || {}).value; var items = Array.from(W.sel);
      return act(async function () { await call('POST', '/move', { campaignId: W.id, itemIds: items, toBundleId: to === 'new' || to === 'none' ? to : Number(to), version: ver() }); W.sel.clear(); });
    }
    if (a === 'del') { if (!confirm('고른 사진 ' + W.sel.size + '장을 지울까요? (아직 리뷰어에게 안 간 사진만 지울 수 있어요)')) return; var dl = Array.from(W.sel); return act(async function () { await call('POST', '/delete', { campaignId: W.id, itemIds: dl, version: ver() }); W.sel.clear(); }); }
    if (a === 'merge') { var bl = Array.from(W.selB); return act(async function () { await call('POST', '/merge', { campaignId: W.id, bundleIds: bl, version: ver() }); W.selB.clear(); }); }
    if (a === 'confirm1') { var bid = Number(btn.getAttribute('data-b')); return act(async function () { await call('POST', '/confirm', { campaignId: W.id, bundleIds: [bid], version: ver() }); }); }
    if (a === 'confirmAll') return act(async function () { await call('POST', '/confirm', { campaignId: W.id, all: true, version: ver() }); });
    if (a === 'scopeRest') { /* 확정 전 묶음만 — 확정된 묶음은 고르는 즉시 리뷰어에게 나가므로 한꺼번에 바꾸지 않는다 */ var rest = (W.data.bundles || []).filter(function (b) { return !b.assignment && b.status !== 'confirmed' && !scopeOk(b); }).map(function (b) { return b.id; }); return rest.length ? setScope(rest, { all: true }) : undefined; }
    if (a === 'reload') return refresh();   // 결정 525 — 「다른 곳에서 먼저 바뀌었어요 — 새로 불러오기」
    if (a === 'regroup') return act(async function () { await call('POST', '/group', { campaignId: W.id }); });
  }
  function setScope(ids, scope) { return act(async function () { await call('POST', '/scope', { campaignId: W.id, bundleIds: ids, scope: scope, version: ver() }); }); }
  function onChange(ev) {
    var t = ev.target;
    if (t && t.getAttribute && t.getAttribute('data-pbo')) { var pick = optChoices()[Number(t.value)]; if (t.value !== '' && pick) setScope([Number(t.getAttribute('data-pbo'))], pick.scope); return; }
    if (t && t.getAttribute && t.getAttribute('data-pbb')) { var id = Number(t.getAttribute('data-pbb')); if (t.checked) W.selB.add(id); else W.selB.delete(id); render(); }
    if (t && t.id === 'pbwFile') { var fs = t.files; uploadFiles(fs).then(function () { t.value = ''; }); }
  }
  function close() {
    var ov = document.getElementById('pbwOv'); if (ov) ov.remove();
    if (W) { clearTimeout(W.poll); W.thumbs.forEach(function (u) { try { URL.revokeObjectURL(u); } catch (_) {} }); }
    thumbQ = []; var id = W && W.id; W = null;
    document.removeEventListener('keydown', onKey, true);
    if (id && row.campaignId && String(row.campaignId) === String(id)) mountRowSummary();   // 공고 창 요약만 다시 읽는다
  }
  async function mountRowSummary() {
    var e = rowEls(); if (!e.wrap || !row.campaignId) return;
    try { var j = await call('GET', '/overview?campaignId=' + encodeURIComponent(row.campaignId)); var c = j.counts || {};
      if (j.supported && j.enabled !== false) { e.sum.textContent = c.photos ? '묶음 ' + (c.bundles || 0) + '개 · 사진 ' + c.photos + '장' : '사진 없음'; e.hint.textContent = c.photos ? '남음 ' + (c.free || 0) + ' · 누구에게 감 ' + (c.assigned || 0) + ' · 사용됨 ' + (c.used || 0) + ' · 확정 전 ' + (c.draft || 0) : '업체가 준 사진을 올리면 AI 가 배경별로 묶어 줘요.';
        if (c.photos && !row.use && j.settings && j.settings.photoUse) { row.use = true; row.loaded.use = true; paintRow(); } }   // 첫 묶음이 확정되면 서버가 자동으로 켠다(결정 525) — 창의 토글도 따라간다
    } catch (_) { /* 요약만 — 조용히 */ }
  }
  function onKey(ev) { if (ev.key === 'Escape' && W) { ev.stopPropagation(); close(); } }
  function open(campaignId) {
    ensureStyle();
    var id = campaignId || row.campaignId || curId(); if (!id) return;
    close();
    W = { id: String(id), data: { counts: {}, bundles: [], unclassified: [], enabled: true, supported: true, limit: 300 }, sel: new Set(), selB: new Set(), thumbs: new Map(), poll: null, busy: false, up: null, err: '' };
    var ov = document.createElement('div'); ov.id = 'pbwOv'; ov.className = 'pbw-ov'; ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true'); ov.setAttribute('aria-label', '포토 사진 묶음 확인');
    ov.innerHTML = '<div class="pbw"><div class="pbw-head"><b>포토 사진 · 묶음 확인</b><span class="sub">사진을 올리면 AI 가 배경별로 묶고, 확인해 확정한 묶음만 리뷰어에게 나가요</span><button type="button" class="pbw-btn" data-pba="close">닫기</button></div><div class="pbw-body"><div class="pbw-empty">불러오는 중…</div></div><div class="pbw-foot"></div><input type="file" id="pbwFile" accept="image/jpeg,image/png,image/webp,image/heic,image/heif" multiple hidden></div>';
    document.body.appendChild(ov);
    ov.addEventListener('click', function (e) { if (e.target === ov) close(); else onClick(e); });
    ov.addEventListener('change', onChange);
    document.addEventListener('keydown', onKey, true);
    refresh();
  }

  global.PhotoBundles = { open: open, close: close, mountRow: mountRow, resetRow: resetRow, setUse: setUse, setWait: setWait, saveSettings: saveSettings, _state: function () { return { row: row, W: W }; } };
  global.rfPhotoSetUse = setUse; global.rfPhotoSetWait = setWait;
})(window);

'use strict';
/* 새 공고 종류 시험의 「일반 공고는 안 달라진다」 대조용 고정 기대값.
 * 예전에는 시험이 바탕 커밋(e308763c)을 `git show` 로 읽어 같은 입력으로 돌려 비교했다 — CI 의 얕은 체크아웃에는 그 커밋이 없어 깨졌다.
 * 이제는 바탕 커밋에서 같은 추출·렌더를 돌린 결과(문자열·객체)만 fixtures/newKindsBase.json 에 박아 두고 거기에 대조한다(검사 의미 불변 — 시험은 git 기록에 기대지 않는다). */
const FX = require('../fixtures/newKindsBase.json');
module.exports = { frozen: (key) => { if (!(key in FX)) throw new Error('고정 기대값 없음: ' + key); return FX[key]; } };

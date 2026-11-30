/**
 * receiptCaptureCheck.test.js — 영수증리뷰 4단계 회귀가드: 리뷰 캡처가 「그 매장의 네이버 방문자 리뷰」인지 자동 검사 (결정 440)
 * 실행: node tests/receiptCaptureCheck.test.js   (PGlite 필요 — PGLITE_MODULE 없으면 SKIP 이고 SKIP 은 통과가 아니다)
 *   DL_SOFT=1 → 실패해도 끝까지 돌려 실패 전부를 보여 준다(RED 확인용)
 *   FROZEN_DUMP=<파일> → 「다른 종류」 결과만 뽑아 그 파일에 쓰고 끝낸다(얼린 사본을 origin/main 에서 뽑을 때 쓴다)
 *
 * 위험:
 *  ① 영수증 탭의 리뷰 캡처가 「그 매장 방문자 리뷰」인지 아무도 모른다(검수에서 skip 만 되고 표시가 없다).
 *  ② 영수증 탭 제출마다 쓰지도 않는 상품 리뷰 판별 AI 가 돈다(1차 필터 + 2차 검수) — 비용 낭비. 판독 1번 + 1차 0번이어야 한다.
 *  ③ 못 읽음·AI 실패·계약 못 읽음·묶음 없음이 「통과」로 접힌다(담당자가 캡처를 안 열어 본다).
 *  ④ 검사가 리뷰어를 막는다(1차 필터 차단 · 제출 거절) — 담당자 표시만 해야 한다.
 *  ⑤ 영수증 탭 고치다가 다른 종류(리뷰·블로그·Q&A·예약리뷰)·현금영수증 칸의 결과가 바뀐다 — 얼린 사본과 글자 그대로 같아야 한다.
 *  ⑥ 1단계 안전핀(NOT_READY_WORK_KINDS = ['receipt'])이 풀린다.
 * ★ 실제 처리기(1차 필터 · 2차 검수 · 매분 재검수 스윕)를 PGlite(저장소 migrations 그대로)에서 돌린다.
 *   AI 는 가짜 전송(@google/generative-ai 자리에 가짜 모듈)으로만 답한다 — 외부 호출 0 · 운영 DB 0 · 가짜 이름·가짜 매장.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SOFT = process.env.DL_SOFT === '1';
const FROZEN_DUMP = process.env.FROZEN_DUMP || '';
let pass = 0;
const failed = [];
const t = (name, cond) => {
  if (cond) { pass++; console.log('  ✓ ' + name); return; }
  if (SOFT) { failed.push(name); console.log('  ✗ ' + name); return; }
  assert(cond, name);
};
const S = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

if (!process.env.PGLITE_MODULE) {
  console.log('SKIP embedded PostgreSQL regression (PGLITE_MODULE not set)');
  process.exit(0);
}

const SERVER = path.join(__dirname, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-receipt-step4-secret';
process.env.GEMINI_API_KEY = 'fake-key-for-test';   // 가짜 전송만 쓴다(아래 require.cache)
process.env.AI_REVIEW_FOLDER_ID = 'ROOT-FAKE';
process.env.ROOT_FOLDER_ID = process.env.ROOT_FOLDER_ID || 'root-folder-test';
delete process.env.GEMINI_API_KEYS;
delete process.env.BOOKING_CAPTURE_CHECK;

const TEMPLATE = { core: ['번호', '구매일자', '주문번호', '수취인', 'id', '연락처', '주소', '은행', '계좌번호', '예금주', '결제금액', '리뷰', '입금', '비고'] };
const PLACE = '가짜카페 역삼점';        // 영수증 오더의 매장 이름(상품 name)
const BK_PLACE = '가짜식당 강남점';     // 예약리뷰 오더의 매장 이름
const FID = (tag, n) => `fake_receipt_${tag}_${String(n).padStart(4, '0')}_abcdefghijk`;
const DAY = 86400000;
const kstYmd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
const T1 = kstYmd(Date.now() + DAY), T2 = kstYmd(Date.now() + 2 * DAY);

/* ── 가짜 AI 전송 — 판독 대상 이미지(base64)마다 정한 답을 돌려준다. 프롬프트 종류도 센다. ── */
const AI = { calls: [], answers: new Map(), fail: new Set() };
function _kindOfPrompt(parts) {
  const txt = (Array.isArray(parts) ? parts : [parts]).filter(p => typeof p === 'string').join('\n');
  if (/\[네이버 예약내역 판독\]/.test(txt)) return 'booking_reservation';
  if (/\[네이버 플레이스 방문자 리뷰 판독\]/.test(txt)) return 'booking_review';
  if (/이 이미지가 무엇인지 판별해/.test(txt)) return 'classify';
  return 'other';
}
class FakeGenAI {
  constructor(key) { this.key = key; }
  getGenerativeModel() {
    return {
      generateContent: async (req) => {
        const parts = Array.isArray(req) ? req : (req.contents ? req.contents[0].parts : [req]);
        const img = parts.find(p => p && typeof p === 'object' && p.inlineData);
        const data = img ? img.inlineData.data : '';
        const kind = _kindOfPrompt(parts);
        AI.calls.push({ kind, data });
        if (AI.fail.has(data)) { const e = new Error('fake model error 400'); e.status = 400; throw e; }
        const ans = AI.answers.get(kind + ':' + data) || AI.answers.get('*:' + data);
        return { response: { text: () => JSON.stringify(ans || { kind: 'other', confidence: 0.2 }) } };
      },
    };
  }
}
const genPath = require.resolve('@google/generative-ai');
require.cache[genPath] = { id: genPath, filename: genPath, loaded: true, exports: { GoogleGenerativeAI: FakeGenAI } };
const b64 = s => Buffer.from(s).toString('base64');
/** 한 사진에 대한 가짜 AI 답 한 벌: 상품 리뷰 판별(classify)과 매장 방문 리뷰 판독(booking_review)을 같이 정해 둔다 — 어느 길이 불려도 답은 있다. */
function setAnswers(data, { classify, review }) {
  if (classify) AI.answers.set('classify:' + data, classify);
  if (review) AI.answers.set('booking_review:' + data, review);
}
const GOOD_REVIEW = (place) => ({ screen: 'naver_place_review', confidence: 0.95, placeName: place, authorMask: '가짜**' });
const GOOD_CLASSIFY = { kind: 'review', confidence: 0.95, channel: 'naver', productName: '가짜상품', authorMask: '가짜**' };

async function openDb() {
  const { PGlite } = require(process.env.PGLITE_MODULE);
  const db = new PGlite();
  const dir = path.join(SERVER, 'migrations');
  // PGlite 에는 pg_trgm·pgcrypto 확장이 없다 — 확장 선언과 trgm 색인만 걷어 내고 같은 파일을 그대로 적용한다
  const strip = sql => sql.replace(/CREATE EXTENSION[^;]*;/gi, '').replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    try { await db.exec(sql); } catch (_) {
      try { await db.exec(strip(sql)); } catch (_) { /* 이 시험의 표와 무관한 파일 */ }
    }
  }
  return db;
}
function poolOf(db) {
  const query = async (sql, params) => {
    const r = await db.query(sql, params || []);
    return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length };
  };
  const pool = { query, connect: async () => ({ query: (...a) => pool.query(...a), release() {} }), on() {}, end: async () => {} };
  return pool;
}
function fakeRes() {
  const res = { statusCode: 200, body: null, headers: {} };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  res.setHeader = res.set;
  return res;
}
function handlerOf(router, method, p) {
  const layer = router.stack.find(l => l.route && l.route.path === p && l.route.methods[method]);
  return layer && layer.route.stack[layer.route.stack.length - 1].handle;
}

// ★ 얼린 사본 — 아래 JSON 은 고치기 전 코드(origin/main 7e9642a9)에서 FROZEN_DUMP 로 뽑은 값이다(뽑는 스크립트 = 이 파일 · 기록 `~/Documents/리뷰웹-운영기록/2026-11-30-영수증리뷰-4단계/frozen-dump.json`).
const FROZEN_OTHERS = {
  "review/good": {
    "precheck": {
      "ok": true,
      "verdict": "pass",
      "code": "ok",
      "message": "네이버 리뷰 화면으로 확인했어요.",
      "channel": "naver",
      "blocked": false,
      "duplicate": null
    },
    "inspect": {
      "status": "unverifiable",
      "checks": {
        "format": {
          "verdict": "pass",
          "kind": "review",
          "channel": "naver",
          "expectedChannel": "",
          "confidence": 0.95
        },
        "product": {
          "verdict": "skip",
          "reason": "no_expected",
          "evidence": "unknown",
          "expected": [],
          "ocr": "가짜상품",
          "primaryExpected": [],
          "canonicalSource": "none",
          "criteriaIncomplete": false,
          "comparison": {
            "kind": "insufficient",
            "reason": "no_expected",
            "candidate": "",
            "axes": {
              "expected": {
                "body": "",
                "dimensions": {},
                "unknown": [],
                "ambiguous": false
              },
              "observed": {
                "body": "가짜상품",
                "dimensions": {},
                "unknown": [],
                "ambiguous": false
              }
            },
            "score": 0,
            "rawScore": 0,
            "lengthRatio": 0,
            "version": "review-product-evidence-v2",
            "signature": "[\"review-product-evidence-v2\",[],\"가짜상품\",false]",
            "semanticSignature": "[\"review-product-evidence-v2\",false,[],\"[\\\"가짜상품\\\",[],[],false]\"]"
          }
        },
        "duplicate": {
          "verdict": "pass"
        },
        "similarity": {
          "verdict": "skip",
          "reason": "no_ocr",
          "evidence": "unknown"
        },
        "author": {
          "verdict": "pass",
          "ocr": "가짜**"
        }
      }
    }
  },
  "review/otherStore": {
    "precheck": {
      "ok": true,
      "verdict": "block",
      "code": "not_review",
      "message": "리뷰 화면이 아닌 것 같아요. 별점과 리뷰 내용이 함께 보이는 화면을 캡처해 주세요.",
      "channel": "naver",
      "blocked": true,
      "duplicate": null
    },
    "inspect": {
      "status": "fail",
      "checks": {
        "format": {
          "verdict": "fail",
          "kind": "other",
          "confidence": 0.9
        },
        "product": {
          "verdict": "skip",
          "reason": "no_expected",
          "evidence": "unknown",
          "expected": [],
          "ocr": "",
          "primaryExpected": [],
          "canonicalSource": "none",
          "criteriaIncomplete": false,
          "comparison": {
            "kind": "insufficient",
            "reason": "no_expected",
            "candidate": "",
            "axes": {
              "expected": {
                "body": "",
                "dimensions": {},
                "unknown": [],
                "ambiguous": false
              },
              "observed": {
                "body": "",
                "dimensions": {},
                "unknown": [],
                "ambiguous": false
              }
            },
            "score": 0,
            "rawScore": 0,
            "lengthRatio": 0,
            "version": "review-product-evidence-v2",
            "signature": "[\"review-product-evidence-v2\",[],\"\",false]",
            "semanticSignature": "[\"review-product-evidence-v2\",false,[],\"[\\\"\\\",[],[],false]\"]"
          }
        },
        "duplicate": {
          "verdict": "pass"
        },
        "similarity": {
          "verdict": "skip",
          "reason": "no_ocr",
          "evidence": "unknown"
        },
        "author": {
          "verdict": "skip",
          "reason": "mask_too_short"
        }
      }
    }
  },
  "review/aiFail": {
    "precheck": {
      "ok": true,
      "verdict": "skip",
      "code": "no_verdict",
      "message": "",
      "channel": "",
      "blocked": false,
      "duplicate": null
    },
    "inspect": {
      "status": "unverifiable",
      "checks": {
        "format": {
          "verdict": "skip",
          "reason": "no_ai",
          "evidence": "unknown"
        },
        "product": {
          "verdict": "skip",
          "reason": "no_expected",
          "evidence": "unknown",
          "expected": [],
          "ocr": "",
          "primaryExpected": [],
          "canonicalSource": "none",
          "criteriaIncomplete": false,
          "comparison": {
            "kind": "insufficient",
            "reason": "no_expected",
            "candidate": "",
            "axes": {
              "expected": {
                "body": "",
                "dimensions": {},
                "unknown": [],
                "ambiguous": false
              },
              "observed": {
                "body": "",
                "dimensions": {},
                "unknown": [],
                "ambiguous": false
              }
            },
            "score": 0,
            "rawScore": 0,
            "lengthRatio": 0,
            "version": "review-product-evidence-v2",
            "signature": "[\"review-product-evidence-v2\",[],\"\",false]",
            "semanticSignature": "[\"review-product-evidence-v2\",false,[],\"[\\\"\\\",[],[],false]\"]"
          }
        },
        "duplicate": {
          "verdict": "pass"
        },
        "similarity": {
          "verdict": "skip",
          "reason": "no_ocr",
          "evidence": "unknown"
        },
        "author": {
          "verdict": "skip",
          "reason": "mask_too_short"
        }
      }
    }
  },
  "blog/good": {
    "precheck": {
      "ok": true,
      "verdict": "skip",
      "code": "blog_tab",
      "message": "",
      "channel": "",
      "blocked": false,
      "duplicate": null
    },
    "inspect": {
      "status": "pass",
      "checks": {
        "format": {
          "verdict": "skip",
          "reason": "blog_tab",
          "kind": "review"
        },
        "product": {
          "verdict": "skip"
        },
        "duplicate": {
          "verdict": "pass"
        },
        "similarity": {
          "verdict": "skip"
        },
        "author": {
          "verdict": "pass",
          "ocr": "가짜**"
        }
      }
    }
  },
  "blog/otherStore": {
    "precheck": {
      "ok": true,
      "verdict": "skip",
      "code": "blog_tab",
      "message": "",
      "channel": "",
      "blocked": false,
      "duplicate": null
    },
    "inspect": {
      "status": "pass",
      "checks": {
        "format": {
          "verdict": "skip",
          "reason": "blog_tab",
          "kind": "other"
        },
        "product": {
          "verdict": "skip"
        },
        "duplicate": {
          "verdict": "pass"
        },
        "similarity": {
          "verdict": "skip"
        },
        "author": {
          "verdict": "skip",
          "reason": "mask_too_short"
        }
      }
    }
  },
  "blog/aiFail": {
    "precheck": {
      "ok": true,
      "verdict": "skip",
      "code": "blog_tab",
      "message": "",
      "channel": "",
      "blocked": false,
      "duplicate": null
    },
    "inspect": {
      "status": "pass",
      "checks": {
        "format": {
          "verdict": "skip",
          "reason": "blog_tab",
          "kind": ""
        },
        "product": {
          "verdict": "skip"
        },
        "duplicate": {
          "verdict": "pass"
        },
        "similarity": {
          "verdict": "skip"
        },
        "author": {
          "verdict": "skip",
          "reason": "mask_too_short"
        }
      }
    }
  },
  "qna/good": {
    "precheck": {
      "ok": true,
      "verdict": "skip",
      "code": "qna_tab",
      "message": "",
      "channel": "",
      "blocked": false,
      "duplicate": null
    },
    "inspect": {
      "status": "pass",
      "checks": {
        "format": {
          "verdict": "skip",
          "reason": "qna_tab",
          "kind": "review"
        },
        "product": {
          "verdict": "skip"
        },
        "duplicate": {
          "verdict": "pass"
        },
        "similarity": {
          "verdict": "skip"
        },
        "author": {
          "verdict": "pass",
          "ocr": "가짜**"
        }
      }
    }
  },
  "qna/otherStore": {
    "precheck": {
      "ok": true,
      "verdict": "skip",
      "code": "qna_tab",
      "message": "",
      "channel": "",
      "blocked": false,
      "duplicate": null
    },
    "inspect": {
      "status": "pass",
      "checks": {
        "format": {
          "verdict": "skip",
          "reason": "qna_tab",
          "kind": "other"
        },
        "product": {
          "verdict": "skip"
        },
        "duplicate": {
          "verdict": "pass"
        },
        "similarity": {
          "verdict": "skip"
        },
        "author": {
          "verdict": "skip",
          "reason": "mask_too_short"
        }
      }
    }
  },
  "qna/aiFail": {
    "precheck": {
      "ok": true,
      "verdict": "skip",
      "code": "qna_tab",
      "message": "",
      "channel": "",
      "blocked": false,
      "duplicate": null
    },
    "inspect": {
      "status": "pass",
      "checks": {
        "format": {
          "verdict": "skip",
          "reason": "qna_tab",
          "kind": ""
        },
        "product": {
          "verdict": "skip"
        },
        "duplicate": {
          "verdict": "pass"
        },
        "similarity": {
          "verdict": "skip"
        },
        "author": {
          "verdict": "skip",
          "reason": "mask_too_short"
        }
      }
    }
  },
  "booking/good": {
    "precheck": {
      "ok": true,
      "verdict": "skip",
      "code": "booking_tab",
      "message": "",
      "blocked": false,
      "duplicate": null
    },
    "inspect": {
      "status": "pass",
      "checks": {
        "format": {
          "verdict": "skip",
          "reason": "booking_tab",
          "kind": ""
        },
        "product": {
          "verdict": "skip"
        },
        "duplicate": {
          "verdict": "pass"
        },
        "similarity": {
          "verdict": "skip"
        },
        "author": {
          "verdict": "pass",
          "ocr": "가짜**"
        },
        "place": {
          "verdict": "pass",
          "kind": "naver_place_review",
          "ocr": "가짜식당 강남점",
          "confidence": 0.95
        }
      }
    }
  },
  "booking/otherStore": {
    "precheck": {
      "ok": true,
      "verdict": "skip",
      "code": "booking_tab",
      "message": "",
      "blocked": false,
      "duplicate": null
    },
    "inspect": {
      "status": "suspect",
      "checks": {
        "format": {
          "verdict": "skip",
          "reason": "booking_tab",
          "kind": ""
        },
        "product": {
          "verdict": "skip"
        },
        "duplicate": {
          "verdict": "pass"
        },
        "similarity": {
          "verdict": "skip"
        },
        "author": {
          "verdict": "pass",
          "ocr": "가짜**"
        },
        "place": {
          "verdict": "warn",
          "reason": "place_differs",
          "kind": "naver_place_review",
          "ocr": "진짜분식",
          "expected": "가짜식당 강남점",
          "confidence": 0.95
        }
      }
    }
  },
  "booking/aiFail": {
    "precheck": {
      "ok": true,
      "verdict": "skip",
      "code": "booking_tab",
      "message": "",
      "blocked": false,
      "duplicate": null
    },
    "inspect": {
      "status": "unverifiable",
      "checks": {
        "format": {
          "verdict": "skip",
          "reason": "booking_tab",
          "kind": ""
        },
        "product": {
          "verdict": "skip"
        },
        "duplicate": {
          "verdict": "pass"
        },
        "similarity": {
          "verdict": "skip"
        },
        "author": {
          "verdict": "skip",
          "reason": "mask_too_short"
        },
        "place": {
          "verdict": "skip",
          "evidence": "unknown",
          "reason": "ai_failed"
        }
      }
    }
  },
  "receiptTab/cashSlot/ok": {
    "status": "pass",
    "checks": {
      "receiptValidation": {
        "verdict": "pass",
        "status": "ok",
        "kind": "receipt",
        "confidence": 0.9,
        "businessNoMatched": true
      },
      "format": {
        "verdict": "pass",
        "kind": "other",
        "channel": "",
        "expectedChannel": "",
        "confidence": 0.2
      },
      "product": {
        "verdict": "skip"
      },
      "duplicate": {
        "verdict": "pass"
      },
      "similarity": {
        "verdict": "skip"
      },
      "author": {
        "verdict": "skip",
        "ocr": ""
      }
    }
  },
  "receiptTab/cashSlot/none": {
    "status": "suspect",
    "checks": {
      "receiptValidation": {
        "verdict": "warn",
        "status": "unverified",
        "reason": "receipt_validation_unavailable"
      },
      "format": {
        "verdict": "skip",
        "reason": "no_ai"
      },
      "product": {
        "verdict": "skip"
      },
      "duplicate": {
        "verdict": "skip"
      },
      "similarity": {
        "verdict": "skip"
      },
      "author": {
        "verdict": "skip",
        "ocr": ""
      }
    }
  }
};

(async () => {
  console.log('\n▶ 영수증리뷰 4단계 — 리뷰 캡처 자동 검사(그 매장의 네이버 방문자 리뷰인가)\n');
  const db = await openDb();
  const pool = poolOf(db);
  const poolPath = require.resolve('../src/db/pool');
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
  const q = (s, p) => pool.query(s, p);
  const wk = require('../src/utils/workKind');
  const SAVED_PIN = wk.NOT_READY_WORK_KINDS.slice();
  const rp = require('../src/services/receiptPool.service');
  const acc = require('../src/services/sheetlessAccept.service');
  const inspect = require('../src/services/reviewInspect.service');
  const bc = require('../src/services/bookingCaptureCheck.service');
  const diagRoutes = require('../src/routes/diag.routes');
  const precheckH = handlerOf(diagRoutes, 'post', '/review-precheck');
  const call = async (h, { body = {}, params = {}, query = {}, headers = {} } = {}) => {
    const res = fakeRes(); let err = null;
    await h({ body, params, query, headers, ip: '127.0.0.1', get: () => '', path: '/x', method: 'POST' }, res, e => { err = e; });
    if (err) throw err;
    return res;
  };

  /* ── 준비 ─────────────────────────────────────────────────── */
  await q(`INSERT INTO app_settings (key, value) VALUES ('worktable_template', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(TEMPLATE)]);
  await q(`INSERT INTO app_settings (key, value) VALUES ('company_business_no', '123-45-67890') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);

  // 영수증 탭을 실제 접수 길로 깐다(영수증 묶음 포함) — 2단계 처리기 그대로
  async function makeReceiptTab(tag, { n = 2, place = PLACE } = {}) {
    const TAB = `12월 가짜카페 영수증리뷰 ${tag}`, WO = `wo_receipt_step4_${tag}`;
    const receipts = Array.from({ length: n }, (_, i) => ({ file_id: FID(tag, i + 1) }));
    const spec = { name: place, url: 'https://map.naver.com/p/entry/place/0000000', option_schema_version: 2, product_mode: 'none',
      base: { pay: 0, count: n, daily: 0, review_type_mix: [] }, options: [], receipt: { review_deadline_days: 3, place_address: '서울 가짜구 가짜로 1', receipts } };
    const wo = { id: WO, title: TAB, work_kind: 'receipt', workboard_schema_version: 2, recruit_count: n, review_fee: 5000, pay_amount: 0, start_date: null,
      product_options_json: JSON.stringify([spec]) };
    await q(`INSERT INTO work_orders (id, title, work_kind, workboard_schema_version, recruit_count, review_fee, pay_amount, product_options_json, status)
             VALUES ($1, $2, 'receipt', 2, $3, 5000, 0, $4, 'published')`, [WO, TAB, n, wo.product_options_json]);
    for (const r of receipts) await rp.registerReceiptUpload(r.file_id, { source: 'upload:intranet', mimeType: 'image/jpeg' });
    const made = await acc.createSheetlessWorktable({ workOrder: wo, tabName: TAB, by: 'test' });
    await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, work_kind, sheetless, workboard_schema_version) VALUES ($1, $2, $3, 'receipt', TRUE, 2)`, [made.sheetId, TAB, made.gid]);
    await made.persist();
    return { sheetId: made.sheetId, tab: TAB, wo: WO };
  }
  const RT = await makeReceiptTab('main');                  // 영수증 탭(오더 매장 = PLACE)
  const RT_BROKEN = await makeReceiptTab('broken', { n: 1 });// 나중에 오더 계약을 깨 둔다
  await q(`UPDATE work_orders SET product_options_json = '[]' WHERE id = $1`, [RT_BROKEN.wo]);
  await q(`INSERT INTO tab_configs (sheet_id, tab_name, work_kind) VALUES ('receipt-nopool-sheet', '영수증 묶음 없는 탭', 'receipt')`);  // 탭 종류만 receipt · 묶음 없음
  const RT_NOPOOL = { sheetId: 'receipt-nopool-sheet', tab: '영수증 묶음 없는 탭' };

  // 다른 종류 탭(얼린 사본용)
  await q(`INSERT INTO tab_configs (sheet_id, tab_name, work_kind) VALUES ('plain-sheet', '일반 리뷰 탭', 'review')`);
  await q(`INSERT INTO tab_configs (sheet_id, tab_name, work_kind) VALUES ('blog-sheet', '블로그 탭', 'blog')`);
  await q(`INSERT INTO tab_configs (sheet_id, tab_name, work_kind) VALUES ('qna-sheet', 'Q&A 탭', 'qna')`);
  const bkPlace = { name: BK_PLACE, url: 'https://booking.naver.com/booking/6/bizes/000000', option_schema_version: 2, product_mode: 'none',
    base: { pay: 25000, count: 4, daily: 0, review_type_mix: [] }, options: [],
    booking: { pay_mode: 'refund', dates: [{ date: T1, count: 2 }, { date: T2, count: 2 }], review_deadline_days: 3, place_address: '서울 가짜구 가짜로 1' } };
  const BK_TAB = '12월 가짜식당 예약리뷰 4단계', BK_WO = 'wo_booking_for_receipt_step4';
  const bkWo = { id: BK_WO, title: BK_TAB, work_kind: 'booking', workboard_schema_version: 2, recruit_count: 4, review_fee: 5000, pay_amount: 100000, start_date: null,
    product_options_json: JSON.stringify([bkPlace]) };
  await q(`INSERT INTO work_orders (id, title, work_kind, workboard_schema_version, recruit_count, review_fee, pay_amount, product_options_json, status)
           VALUES ($1, $2, 'booking', 2, 4, 5000, 100000, $3, 'published')`, [BK_WO, BK_TAB, bkWo.product_options_json]);
  const bkMade = await acc.createSheetlessWorktable({ workOrder: bkWo, tabName: BK_TAB, by: 'test' });
  await q(`INSERT INTO tab_configs (sheet_id, tab_name, tab_gid, work_kind, sheetless, workboard_schema_version) VALUES ($1, $2, $3, 'booking', TRUE, 2)`, [bkMade.sheetId, BK_TAB, bkMade.gid]);
  await bkMade.persist();
  const OTHER_TABS = {
    review: { sheetId: 'plain-sheet', tabName: '일반 리뷰 탭' },
    blog: { sheetId: 'blog-sheet', tabName: '블로그 탭' },
    qna: { sheetId: 'qna-sheet', tabName: 'Q&A 탭' },
    booking: { sheetId: bkMade.sheetId, tabName: BK_TAB },
  };
  await q(`INSERT INTO reviewers (name, phone, bank_name, bank_account, account_holder, address)
           VALUES ('가짜하나', '01011112222', '가짜은행', '000-0000-0001', '가짜하나', '서울 가짜구')`);
  const rid = (await q(`SELECT id FROM reviewers WHERE phone8 = '11112222'`)).rows[0].id;
  const RS = require('../src/services/reviewerSession.service');
  const REVIEWER_H = { 'x-reviewer-token': RS.issueReviewerSession({ ownerReviewerId: rid, loginName: '가짜하나', loginPhone8: '11112222' }) };

  /* ── 얼린 사본: 다른 종류의 결과(고치기 전 코드에서 뽑은 것) ─────────────────────── */
  const SCN = {
    good: { review: place => GOOD_REVIEW(place), classify: GOOD_CLASSIFY },
    otherStore: { review: () => GOOD_REVIEW('진짜분식'), classify: { kind: 'other', confidence: 0.9, channel: 'naver' } },
    aiFail: null,
  };
  async function collectOthers() {
    const out = {};
    for (const [kind, tabInfo] of Object.entries(OTHER_TABS)) {
      for (const [scn, def] of Object.entries(SCN)) {
        const img = b64(`frozen-${kind}-${scn}`);
        if (def) setAnswers(img, { classify: def.classify, review: def.review(kind === 'booking' ? BK_PLACE : '가짜식당') });
        else AI.fail.add(img);
        const pre = await call(precheckH, { body: { base64: img, mimeType: 'image/jpeg', sheetId: tabInfo.sheetId, tabName: tabInfo.tabName, slotKey: 'review' } });
        const ins = await inspect.inspectSubmission({ base64: img, mimeType: 'image/jpeg', fileId: `FROZENFILE-${kind}-${scn}-0000`, sheetId: tabInfo.sheetId, tabName: tabInfo.tabName,
          rowIndex: 2, reviewerName: '가짜하나', slotKey: 'review' });
        out[`${kind}/${scn}`] = { precheck: pre.body, inspect: ins ? { status: ins.status, checks: ins.checks } : ins };
      }
    }
    // 현금영수증 칸(slotRole 'receipt') — 영수증 탭이어도 종전 그대로
    const cashImg = b64('frozen-cash-receipt');
    const cashOk = await inspect.inspectSubmission({ base64: cashImg, mimeType: 'image/jpeg', fileId: 'FROZENFILE-cash-ok-000000', sheetId: RT.sheetId, tabName: RT.tab,
      rowIndex: 2, reviewerName: '가짜하나', slotKey: 'receipt', slotRole: 'receipt',
      captureVerdict: { status: 'ok', got: 'receipt', confidence: 0.9, businessNo: '123-45-67890' } });
    const cashNone = await inspect.inspectSubmission({ mimeType: 'image/jpeg', fileId: 'FROZENFILE-cash-none-00000', sheetId: RT.sheetId, tabName: RT.tab,
      rowIndex: 2, reviewerName: '가짜하나', slotKey: 'receipt', slotRole: 'receipt' });
    out['receiptTab/cashSlot/ok'] = cashOk ? { status: cashOk.status, checks: cashOk.checks } : cashOk;
    out['receiptTab/cashSlot/none'] = cashNone ? { status: cashNone.status, checks: cashNone.checks } : cashNone;
    return out;
  }
  AI.calls.length = 0;
  const others = await collectOthers();
  const aiCallsForOthers = AI.calls.length;
  if (FROZEN_DUMP) {
    fs.writeFileSync(FROZEN_DUMP, JSON.stringify(others, null, 2));
    console.log(`얼린 사본 ${Object.keys(others).length}건을 ${FROZEN_DUMP} 에 썼다 (AI 호출 ${aiCallsForOthers}번)`);
    await db.close(); process.exit(0);
  }
  console.log('0) ★ 얼린 사본 대조 — 다른 종류(리뷰·블로그·Q&A·예약리뷰)와 현금영수증 칸은 고치기 전과 글자 그대로');
  t('T4-10 얼린 사본 건수(12 + 현금영수증 칸 2)', Object.keys(others).length === 14 && Object.keys(FROZEN_OTHERS).length === 14);
  for (const k of Object.keys(FROZEN_OTHERS)) {
    t(`T4-10/T4-9 ${k} — 1차 필터 응답·2차 검수 {status, checks} 가 얼린 사본과 같다`, JSON.stringify(others[k]) === JSON.stringify(FROZEN_OTHERS[k]));
  }
  t('T4-10 전체 JSON 이 바이트 그대로 같다', JSON.stringify(others) === JSON.stringify(FROZEN_OTHERS));
  t('T4-9 현금영수증 칸은 판독(readBookingCapture)을 부르지 않는다 — 사업자번호 대조 결과가 그대로', others['receiptTab/cashSlot/ok'].checks.receiptValidation.verdict === 'pass'
    && others['receiptTab/cashSlot/none'].checks.receiptValidation.verdict === 'warn'
    && !('place' in others['receiptTab/cashSlot/ok'].checks) && !('place' in others['receiptTab/cashSlot/none'].checks));

  /* ── 1) 1차 필터 — 영수증 탭은 AI 0번 ───────────────────────── */
  console.log('\n1) 1차 필터(첨부 즉시) — 영수증 탭은 AI 를 부르지 않는다');
  // 같은 사진을 앞서 낸 내 제출(다른 탭)을 깔아 둔다 — duplicate 가 응답에 실려야 한다
  const DUP_IMG = b64('receipt-tab-dup-photo');
  const dupHash = inspect.hashBase64(DUP_IMG);
  await q(`INSERT INTO review_index (reviewer_name, sheet_id, tab_name, row_index, is_submitted, phone8) VALUES ('가짜하나', 'plain-sheet', '일반 리뷰 탭', 7, TRUE, '11112222')`);
  await q(`INSERT INTO review_submissions (sheet_id, tab_name, row_index, reviewer_name, file_id, file_hash, uploaded_at) VALUES ('plain-sheet', '일반 리뷰 탭', 7, '가짜하나', 'DUPSOURCE-FILE-0000000000', $1, NOW())`, [dupHash]);
  AI.calls.length = 0;
  const preR = await call(precheckH, { headers: REVIEWER_H, body: { base64: b64('receipt-tab-photo-a'), mimeType: 'image/jpeg', sheetId: RT.sheetId, tabName: RT.tab, slotKey: 'review', reviewerName: '가짜하나' } });
  t('★★ T4-1 영수증 탭 1차 필터: verdict skip · code receipt_review_tab · 막지 않음', preR.body.ok === true && preR.body.verdict === 'skip' && preR.body.code === 'receipt_review_tab' && preR.body.blocked === false);
  t('★★ T4-1 영수증 탭 1차 필터는 AI 를 한 번도 부르지 않는다(상품 리뷰 판별 호출 제거 — 비용 순감)', AI.calls.length === 0);
  const preD = await call(precheckH, { headers: REVIEWER_H, body: { base64: DUP_IMG, mimeType: 'image/jpeg', sheetId: RT.sheetId, tabName: RT.tab, slotKey: 'review', rowIndex: 2, reviewerName: '가짜하나' } });
  t('★ T4-1 같은 파일 대조(duplicate)는 그대로 실린다(AI 0 인 채로)', preD.body.verdict === 'skip' && preD.body.code === 'receipt_review_tab' && preD.body.duplicate && preD.body.duplicate.fileId === 'DUPSOURCE-FILE-0000000000' && AI.calls.length === 0);
  t('T4-1 응답 모양 = 예약리뷰와 같은 모양(ok·verdict·code·message·blocked·duplicate — 화면은 channel 칸을 읽지 않는다)', JSON.stringify(Object.keys(preR.body)) === JSON.stringify(['ok', 'verdict', 'code', 'message', 'blocked', 'duplicate']));

  /* ── 2) 2차 검수 — 판독 한 번으로 매장 방문 리뷰 판정 ───────────── */
  console.log('\n2) 2차 검수 — 그 매장의 네이버 방문자 리뷰인가');
  const insp = (img, extra = {}) => inspect.inspectSubmission({ base64: img, mimeType: 'image/jpeg', fileId: 'RFILE-' + (extra.fid || 'x') + '-00000000000', sheetId: RT.sheetId, tabName: RT.tab,
    rowIndex: 2, reviewerName: extra.reviewer || '가짜하나', slotKey: 'review', ...(extra.over || {}) });
  const IMG_A = b64('receipt-review-good');
  setAnswers(IMG_A, { review: GOOD_REVIEW(PLACE + ' 강남점'), classify: GOOD_CLASSIFY });   // 오더 매장 + 지점 이름
  AI.calls.length = 0;
  const a1 = await insp(IMG_A, { fid: 'a1' });
  t('★★ T4-2 같은 매장 방문자 리뷰 = place pass · 전체 pass', a1 && a1?.checks.place && a1?.checks?.place?.verdict === 'pass' && a1?.status === 'pass');
  t('★★ T4-2 AI 는 판독 1번뿐(readBookingCapture · 상품 리뷰 판별 classify 0)', AI.calls.length === 1 && AI.calls[0].kind === 'booking_review');
  const stored = (await q(`SELECT status, checks, ocr_product FROM review_inspections WHERE file_id = $1`, ['RFILE-a1-00000000000'])).rows[0];
  t('T4-2 검수 기록(review_inspections)에 저장 — 리뷰검수 화면이 읽는 자리', stored && stored.status === 'pass' && stored.checks?.place?.verdict === 'pass');
  AI.calls.length = 0;
  await insp(IMG_A, { fid: 'a1b' });
  t('★ T4-2 같은 사진 재검수는 캐시(AI 호출 0)', AI.calls.length === 0);

  const IMG_B = b64('receipt-review-other-store');
  setAnswers(IMG_B, { review: GOOD_REVIEW('진짜분식'), classify: GOOD_CLASSIFY });
  const a2 = await insp(IMG_B, { fid: 'a2' });
  const IIT = require('../src/utils/inspectIssueTypes');
  t('★★ T4-3 다른 매장 리뷰 = warn(place_differs · 캡처·공고 매장 이름이 실린다) · 상태 suspect', a2?.checks?.place?.verdict === 'warn' && a2?.checks?.place?.reason === 'place_differs'
    && a2?.checks?.place?.ocr === '진짜분식' && a2?.checks?.place?.expected === PLACE && a2?.status === 'suspect');
  t('T4-3 리뷰검수 오류유형에 「매장 리뷰」(place)', IIT.issueTypesOf({ checks: a2?.checks || {} }).includes('place'));

  const IMG_C = b64('receipt-review-not-place-review');
  setAnswers(IMG_C, { review: { screen: 'other_review', confidence: 0.9, placeName: '' }, classify: GOOD_CLASSIFY });
  const a3 = await insp(IMG_C, { fid: 'a3' });
  t('★★ T4-4 방문자 리뷰 화면이 아님(확신) = warn(not_place_review) · 상태 suspect', a3?.checks?.place?.verdict === 'warn' && a3?.checks?.place?.reason === 'not_place_review' && a3?.status === 'suspect');

  const IMG_D = b64('receipt-review-ai-down');
  AI.fail.add(IMG_D);
  const a4 = await insp(IMG_D, { fid: 'a4' });
  t('★★ T4-5 AI 실패 = skip + evidence unknown(ai_failed) · 상태 unverifiable — 통과가 아니다', a4?.checks?.place?.verdict === 'skip' && a4?.checks?.place?.evidence === 'unknown'
    && a4?.checks?.place?.reason === 'ai_failed' && a4?.status === 'unverifiable' && a4?.status !== 'pass');
  const IMG_E = b64('receipt-review-low-confidence');
  setAnswers(IMG_E, { review: { screen: 'naver_place_review', confidence: 0.4, placeName: PLACE }, classify: GOOD_CLASSIFY });
  const a5 = await insp(IMG_E, { fid: 'a5' });
  t('★ T4-5 확신 < 0.7 = 모름(low_confidence · 통과 아님)', a5?.checks?.place?.evidence === 'unknown' && a5?.checks?.place?.reason === 'low_confidence' && a5?.status === 'unverifiable');
  const IMG_F = b64('receipt-review-place-unread');
  setAnswers(IMG_F, { review: { screen: 'naver_place_review', confidence: 0.95, placeName: '' }, classify: GOOD_CLASSIFY });
  const a6 = await insp(IMG_F, { fid: 'a6' });
  t('★ T4-5 매장 이름을 못 읽음 = 모름(place_unread · 통과 아님)', a6?.checks?.place?.evidence === 'unknown' && a6?.checks?.place?.reason === 'place_unread' && a6?.status === 'unverifiable');

  /* T4-6 기대 매장 모름 */
  const IMG_G = b64('receipt-review-no-expected-place');
  setAnswers(IMG_G, { review: GOOD_REVIEW(PLACE), classify: GOOD_CLASSIFY });
  const nopool = await insp(IMG_G, { fid: 'g1', over: { sheetId: RT_NOPOOL.sheetId, tabName: RT_NOPOOL.tab } });
  t('★★ T4-6 묶음 없는 영수증 탭 = 기대 매장 모름(no_expected_place) · 통과 아님', nopool?.checks?.place?.reason === 'no_expected_place' && nopool?.checks?.place?.evidence === 'unknown' && nopool?.status === 'unverifiable');
  t('T4-6 준비: 계약 깨진 오더는 매장 안내가 null', (await rp.placeInfoForTab(pool, RT_BROKEN.sheetId, RT_BROKEN.tab)) === null);
  const broken = await insp(IMG_G, { fid: 'g2', over: { sheetId: RT_BROKEN.sheetId, tabName: RT_BROKEN.tab } });
  t('★★ T4-6 계약 깨진 오더 = no_expected_place · 통과 아님', broken?.checks?.place?.reason === 'no_expected_place' && broken?.checks?.place?.evidence === 'unknown' && broken?.status === 'unverifiable');
  const origQuery = pool.query;
  pool.query = async (sql, params) => { if (/FROM receipt_pool p JOIN work_orders wo/.test(String(sql))) throw new Error('fake lookup failure'); return origQuery(sql, params); };
  let lookupFail;
  try { lookupFail = await insp(IMG_G, { fid: 'g3' }); } finally { pool.query = origQuery; }
  t('★★ T4-6 매장 조회가 실패해도 던지지 않고 = no_expected_place(모름) · 통과 아님', lookupFail && lookupFail?.checks?.place?.reason === 'no_expected_place' && lookupFail?.status === 'unverifiable');
  t('★★ T4-6 「모름」이 pass 로 접히는 길이 없다 — 위 모름 케이스 전부 place.verdict 가 pass 아님', [a4, a5, a6, nopool, broken, lookupFail].every(r => r?.checks?.place && r.checks.place.verdict !== 'pass' && r.status !== 'pass'));

  /* T4-7 격리 유지 + 같은 파일 검사 */
  console.log('\n3) 격리 유지 · 같은 파일 · 작성자 재사용');
  t('★★ T4-7 형식·상품명·본문겹침은 skip(receipt_review_tab) 그대로', a1?.checks?.format?.verdict === 'skip' && a1?.checks?.format?.reason === 'receipt_review_tab'
    && a1?.checks?.product?.verdict === 'skip' && a1?.checks?.similarity?.verdict === 'skip');
  const IMG_H = b64('receipt-review-same-photo-twice');
  setAnswers(IMG_H, { review: GOOD_REVIEW(PLACE), classify: GOOD_CLASSIFY });
  await q(`INSERT INTO review_submissions (sheet_id, tab_name, row_index, reviewer_name, file_id, file_hash, uploaded_at) VALUES ($1, $2, 3, '가짜둘', 'RSUB-FIRST-0000000000000', $3, NOW())`, [RT.sheetId, RT.tab, inspect.hashBase64(IMG_H)]);
  const dup2 = await insp(IMG_H, { fid: 'h2', reviewer: '가짜하나', over: { rowIndex: 2 } });
  t('★★ T4-7 같은 사진을 다른 사람이 또 냄 = 같은 파일 검사가 그대로 돈다(duplicate fail · 상태 fail)', dup2?.checks?.duplicate?.verdict === 'fail' && dup2?.checks?.duplicate?.matchFileId === 'RSUB-FIRST-0000000000000' && dup2?.status === 'fail');
  t('T4-7 같은 파일이어도 매장 판정은 그대로(place pass)', dup2?.checks?.place?.verdict === 'pass');

  /* T4-8 작성자 재사용이 판독 결과로 */
  await q(`INSERT INTO review_inspections (file_id, sheet_id, tab_name, row_index, reviewer_name, slot_key, status, checks, ocr_author) VALUES ('SEEDAUTHOR-FILE-000000', $1, $2, 5, '가짜다른사람', 'review', 'pass', '{}'::jsonb, '시험**')`, [RT.sheetId, RT.tab]);
  const IMG_I = b64('receipt-review-author-reuse');
  setAnswers(IMG_I, { review: { screen: 'naver_place_review', confidence: 0.95, placeName: PLACE, authorMask: '시험**' }, classify: GOOD_CLASSIFY });
  const au = await insp(IMG_I, { fid: 'i1', reviewer: '가짜하나' });
  t('★★ T4-8 판독이 읽은 작성자 표기(시험**)가 다른 리뷰어 줄에서 이미 쓰임 = author warn', au?.checks?.author?.verdict === 'warn' && au?.checks?.author?.ocr === '시험**');
  t('T4-8 검수 기록의 작성자 칸도 판독 결과(ocr_author)', ((await q(`SELECT ocr_author, ocr_product, ai_confidence FROM review_inspections WHERE file_id = 'RFILE-i1-00000000000'`)).rows[0] || {}).ocr_author === '시험**');
  const rec = (await q(`SELECT ocr_author, ocr_product, ai_confidence FROM review_inspections WHERE file_id = 'RFILE-a1-00000000000'`)).rows[0];
  t('★ 판독 결과가 기록 칸(ocr_product=읽은 매장 이름 · ai_confidence)에 그대로 들어간다 — 코드 변경 없이 영수증에도 맞다', rec && rec.ocr_product === PLACE + ' 강남점' && Number(rec.ai_confidence) === 0.95);

  /* T4-11 재검수 경로 — 매분 스윕이 같은 inspectSubmission 으로 영수증 탭 pending 줄에 checks.place 를 만든다 */
  console.log('\n4) 재검수 경로(스윕)');
  const SWEEP_IMG = b64('receipt-review-sweep-photo');
  setAnswers(SWEEP_IMG, { review: GOOD_REVIEW(PLACE), classify: GOOD_CLASSIFY });
  await q(`INSERT INTO review_submissions (sheet_id, tab_name, row_index, reviewer_name, file_id, uploaded_at, slot_key) VALUES ($1, $2, 2, '가짜하나', 'SWEEPFILE-0000000000000', NOW(), 'review')`, [RT.sheetId, RT.tab]);
  await q(`INSERT INTO review_inspections (file_id, sheet_id, tab_name, row_index, reviewer_name, slot_key, status, checks) VALUES ('SWEEPFILE-0000000000000', $1, $2, 2, '가짜하나', 'review', 'pending', '{}'::jsonb)`, [RT.sheetId, RT.tab]);
  const drive = require('../src/services/drive.service');
  const dlOrig = drive.downloadFile;
  drive.downloadFile = async (id) => { if (id !== 'SWEEPFILE-0000000000000') throw new Error('이 시험의 사진이 아님(스윕이 같이 집은 다른 줄)'); return { buffer: Buffer.from('receipt-review-sweep-photo'), mimeType: 'image/jpeg' }; };
  AI.calls.length = 0;
  let sweep;
  try { sweep = await inspect.runInspectSweep({ limit: 5 }); } finally { drive.downloadFile = dlOrig; }
  const sw = (await q(`SELECT status, checks FROM review_inspections WHERE file_id = 'SWEEPFILE-0000000000000'`)).rows[0];
  t('★★ T4-11 매분 재검수(스윕)도 영수증 탭이면 checks.place 가 생긴다(같은 inspectSubmission)', sw && sw?.checks.place && sw?.checks?.place?.verdict === 'pass' && sw?.status === 'pass' && sweep && sweep.done >= 1);
  t('T4-11 재검수도 그 사진에 AI 는 판독 1번뿐(판별 0)', AI.calls.filter(c => c.data === SWEEP_IMG).length === 1 && AI.calls.filter(c => c.data === SWEEP_IMG)[0].kind === 'booking_review');
  const reSrc = S('src/routes/reviewEdit.routes.js');
  t('T4-11 reviewEdit 의 inspectSubmission 은 현금영수증 칸(slotRole receipt)의 교체본 재검수 한 곳뿐 — 이 단계가 손대지 않았다',
    (reSrc.match(/inspectSubmission\(/g) || []).length === 1 && /isCashReceiptSlot\(tc\[0\]\?\.capture_slots[\s\S]{0,900}slotRole: 'receipt'/.test(reSrc));

  /* ── AI 호출 수(참여 1건당) ───────────────────────────────── */
  console.log('\n5) AI 호출 수');
  AI.calls.length = 0;
  const IMG_J = b64('receipt-one-participation');
  setAnswers(IMG_J, { review: GOOD_REVIEW(PLACE), classify: GOOD_CLASSIFY });
  await call(precheckH, { body: { base64: IMG_J, mimeType: 'image/jpeg', sheetId: RT.sheetId, tabName: RT.tab, slotKey: 'review' } });
  await insp(IMG_J, { fid: 'j1' });
  t('★★ 참여 1건(1차 필터 + 2차 검수) = AI 총 1번(판독 1 · 판별 0) — 종전은 판별 2번까지(순증 ≤ 0)', AI.calls.length === 1 && AI.calls[0].kind === 'booking_review');

  /* ── 4) 배선 · 새 비용 없음 · 안전핀 ──────────────────────── */
  console.log('\n6) 배선 · 비용 · 안전핀 · 모듈 불러오기');
  const isrc = S('src/services/reviewInspect.service.js');
  t('★ _bookingReview 줄은 글자 그대로(가드 receiptWorkKind 가 고정)', /const _bookingReview = isReview && exp\.workKind === 'booking';/.test(isrc));
  t('T4 2차: 영수증 갈래 선언 · 판독 조건 · classify 건너뜀이 같은 조각(_placeReview)', /const _receiptReview = isReview && exp\.workKind === 'receipt';/.test(isrc)
    && /const _placeReview = _bookingReview \|\| _receiptReview;/.test(isrc) && /if \(_placeReview && base64\) \{/.test(isrc) && /if \(base64 && !_placeReview\) \{/.test(isrc));
  t('★ 판독 호출은 한 곳뿐(영수증이 두 번째 호출·새 프롬프트를 만들지 않는다)', (isrc.match(/readBookingCapture\(/g) || []).length === 1);
  t('★ 판정은 judgeReview 한 곳(사본 0) · 기대 매장은 영수증 쪽 단일 출처 placeInfoForTab', (isrc.match(/judgeReview\(/g) || []).length === 1 && /require\('\.\/receiptPool\.service'\)\.placeInfoForTab\(_db\(\)/.test(isrc)
    && !/function placeNameMatches/.test(isrc));
  t('★ 작성자 재사용 검사가 판독 결과를 읽는다(_placeReview)', /const _authorMask = _placeReview \? \(bookingRead && bookingRead\.authorMask\) : \(cls && cls\.authorMask\);/.test(isrc));
  t('★ 격리 갈래(_isBlogTab · receipt_review_tab · 같은 파일 검사)는 그대로', /const _isBlogTab = exp\.workKind === 'blog' \|\| exp\.workKind === 'qna' \|\| exp\.workKind === 'booking' \|\| exp\.workKind === 'receipt';/.test(isrc)
    && /exp\.workKind === 'receipt' \? 'receipt_review_tab'/.test(isrc) && /checks\.duplicate = await classifyDuplicateContext\(\{\n\s*dup: await findDuplicate\(/.test(isrc));
  const dg = S('src/routes/diag.routes.js');
  t('★ 1차 필터: 예약·영수증 탭은 판별 AI 없이 정책 코드로 응답(사본 0 — precheckPolicy 의 code)', /if \(workKind === 'booking' \|\| workKind === 'receipt'\) return pass\(inspect\.precheckPolicy\(\{ classified: null, slotKey: 'review', reviewType, workKind \}\)\.code\);/.test(dg));
  t('★ 업로드 검수(verifyCapture)의 영수증 탭 리뷰 칸 건너뜀은 그대로 · 현금영수증 칸 판정(_isReceiptUpload)은 손대지 않음', /_isReceiptReviewUpload = _wk\.isReceiptKind\(_wkUp\);/.test(dg)
    && /const _isReceiptUpload = isCashReceiptSlot\(/.test(dg));
  const gsrc = S('src/services/gemini.service.js');
  t('★★ 판독 프롬프트·캐시 접두 그대로(새 프롬프트·새 모델·새 제공자 없음 — Q1 ①)', /const BOOKING_CACHE_VERSION = 'booking1';/.test(gsrc) && (gsrc.match(/new GoogleGenerativeAI\(/g) || []).length === 1
    && /\[네이버 플레이스 방문자 리뷰 판독\]/.test(gsrc) && /"영수증"/.test(gsrc.slice(gsrc.indexOf('const BOOKING_PROMPTS'), gsrc.indexOf('const BOOKING_CACHE_VERSION'))));
  t('★ 새 환경변수 없음 — 2차 검수 파일의 process.env 이름은 이 단계 전과 같은 집합', (() => {
    const names = new Set((isrc.match(/process\.env\.([A-Z0-9_]+)/g) || []).map(s => s.replace('process.env.', '')));
    return ['REVIEW_INSPECT', 'REVIEW_PRECHECK'].every(n => names.has(n)) && !names.has('RECEIPT_CAPTURE_CHECK') && !names.has('RECEIPT_REVIEW_CHECK');
  })());
  t('T4-13 영수증 검수 길의 모듈을 실제로 불러온다(문법·스코프 오류 없음)', (() => {
    try { require('../src/routes/diag.routes'); require('../src/routes/reviewEdit.routes'); require('../src/services/reviewInspect.service'); require('../src/services/gemini.service'); return true; } catch (e) { console.log(e); return false; }
  })());
  t('★★★ T4-12 안전핀 그대로 — NOT_READY_WORK_KINDS = [\'receipt\'] (이 시험은 목록을 건드리지 않는다)', JSON.stringify(wk.NOT_READY_WORK_KINDS) === JSON.stringify(['receipt']) && JSON.stringify(SAVED_PIN) === JSON.stringify(['receipt'])
    && wk.isWorkKindReady('receipt') === false);

  if (failed.length) {
    console.log(`\n❌ ${failed.length}개 실패 · ${pass}개 통과`);
    failed.forEach(n => console.log('  - ' + n));
    await db.close();
    process.exit(1);
  }
  console.log(`\n✅ ${pass}개 통과\n`);
  await db.close();
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });

const { Pool } = require('pg');
const { logger } = require('../utils/logger');

// Railway, Render 등 외부 PostgreSQL 서비스의 URL에 sslmode=require가 포함될 수 있음
const isProduction = process.env.NODE_ENV === 'production';
const connectionString = process.env.DATABASE_URL;
// The PR verification preview uses Railway's public PostgreSQL proxy, which
// presents a self-signed certificate. This opt-in only relaxes verification for
// the pg client; it never disables Node's global TLS verification.
const allowSelfSignedDatabaseCert = process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'false';
const databaseUrlRequestsSsl = /sslmode=require/.test(connectionString || '');

// ★ 제안D: 풀 크기 env 조정 가능(DB_POOL_MAX). 제출 폭주 시 err의 실제 원인이 시트 throttle가
//   아니라 PG 커넥션 풀 고갈이므로, Railway PG의 max_connections 한도 내에서 상향하면 제출 안정화.
//   기본값 = 프로덕션 50 / 개발 10(결정 571 — 2027-01-02 오픈 몰림 때 20 이 바닥났다. 운영 PG max_connections 500 ·
//   평상시 사용 33 · 서버 1대). DB_POOL_MAX 가 있으면 그 값이 이긴다. ★ 서버를 여러 대로 늘리면 합이 PG 한도를 넘지 않는지 다시 본다.
//   ★ 풀만 키워서는 몰림이 안 풀린다 — 기다리는 신청이 연결을 쥐지 않게 하는 대기열(applyQueue)이 함께 있어야 한다.
const envPoolMax = parseInt(process.env.DB_POOL_MAX || '', 10);
const poolMax = Number.isInteger(envPoolMax) && envPoolMax > 0 ? envPoolMax : (isProduction ? 50 : 10);
const poolConfig = {
  connectionString,
  max: poolMax,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: isProduction ? 10000 : 5000,
};

// Railway PostgreSQL은 SSL 필수
if ((isProduction || databaseUrlRequestsSsl || allowSelfSignedDatabaseCert) && connectionString) {
  // Keep the established Railway production behavior unchanged. The explicit
  // preview flag is still scoped to this pg client for non-production checks.
  poolConfig.ssl = { rejectUnauthorized: isProduction ? false : !allowSelfSignedDatabaseCert };
}

const pool = new Pool(poolConfig);

pool.on('error', (err) => {
  logger.error('PostgreSQL pool error:', err.message);
  // 지연 require로 순환참조 회피 (errorLog.service → pool)
  try {
    require('../services/errorLog.service').logAbnormal({
      flow: 'db', category: 'db', source: 'db', severity: 'critical', error: err,
      context: { origin: 'pool.on(error)' },
    });
  } catch (_) { /* noop */ }
});

pool.on('connect', (client) => {
  logger.info('PostgreSQL: 새 연결 생성');
  // 결정 368 보강: 빌려 간(checked-out) 연결은 위 pool 'error' 수신기를 잃는다. 그 상태에서
  // 연결이 끊기면 처리 안 된 'error' 이벤트가 uncaughtException → 서버 전체 종료가 된다.
  // 기록만 한다 — 진행 중 쿼리는 그대로 실패로 돌아가고, 끊긴 연결은 pg 가 버린다.
  client.on('error', (err) => {
    logger.error('PostgreSQL client error:', err && err.message);
  });
});

module.exports = pool;

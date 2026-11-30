// 히트타일 - 이카운트(Ecount) 연동 중계서버
//
// 왜 필요한가: Google Apps Script(UrlFetchApp)는 요청마다 구글 클라우드의 서로 다른 IP로 나가서
// (34.x.x.x, 35.x.x.x, 107.x.x.x 등 매번 랜덤) 이카운트의 IP허용 방식과 근본적으로 안 맞는다.
// 그래서 고정 IP를 가진 이 작은 서버를 하나 두고, GAS -> 이 서버 -> 이카운트 순서로 우회한다.
// 이 서버의 IP 하나만 이카운트 [API인증키발급 > IP등록]에 등록해두면 된다.
//
// 이 서버는 GAS로부터만 호출된다고 가정하고, RELAY_SECRET 공유 비밀키로 간단히 인증한다.

require('dotenv').config();
const express = require('express');
const app = express();
app.use(express.json({ limit: '2mb' }));

const {
  ECOUNT_COM_CODE,
  ECOUNT_USER_ID,
  ECOUNT_API_CERT_KEY,
  ECOUNT_DOMAIN = 'sboapi', // 테스트키='sboapi', 정식키='oapi'
  RELAY_SECRET,
  PORT = 3000
} = process.env;

if (!ECOUNT_COM_CODE || !ECOUNT_USER_ID || !ECOUNT_API_CERT_KEY || !RELAY_SECRET) {
  console.error('환경변수 누락: ECOUNT_COM_CODE, ECOUNT_USER_ID, ECOUNT_API_CERT_KEY, RELAY_SECRET 모두 필요합니다.');
  process.exit(1);
}

// ---- 인증: GAS만 호출할 수 있도록 공유 비밀키 검사 ----
app.use((req, res, next) => {
  if (req.get('X-Relay-Secret') !== RELAY_SECRET) {
    return res.status(401).json({ ok: false, error: '인증 실패' });
  }
  next();
});

// ---- 이카운트 Zone/세션 캐시 (매 요청마다 새로 로그인하지 않도록) ----
let zoneCache = null; // { zone }
let sessionCache = null; // { sessionId, loggedInAt }

async function fetchZone() {
  if (zoneCache) return zoneCache.zone;
  const res = await fetch('https://sboapi.ecount.com/OAPI/V2/Zone', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ COM_CODE: ECOUNT_COM_CODE })
  });
  const data = await res.json();
  const zone = data && data.Data && data.Data.ZONE;
  if (!zone) throw new Error('이카운트 Zone 조회 실패: ' + JSON.stringify(data));
  zoneCache = { zone };
  return zone;
}

async function ecountLogin(forceRelogin) {
  if (sessionCache && !forceRelogin) return sessionCache.sessionId;
  const zone = await fetchZone();
  const res = await fetch(`https://${ECOUNT_DOMAIN}${zone}.ecount.com/OAPI/V2/OAPILogin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      COM_CODE: ECOUNT_COM_CODE,
      USER_ID: ECOUNT_USER_ID,
      API_CERT_KEY: ECOUNT_API_CERT_KEY,
      LAN_TYPE: 'ko-KR',
      ZONE: zone
    })
  });
  const data = await res.json();
  const sessionId = data && data.Data && data.Data.Datas && data.Data.Datas.SESSION_ID;
  if (!sessionId) throw new Error('이카운트 로그인 실패: ' + JSON.stringify(data));
  sessionCache = { sessionId, loggedInAt: Date.now() };
  return sessionId;
}

// ---- 이카운트 OAPI 호출 공통 헬퍼: 세션 만료 시 한 번 재로그인 후 재시도 ----
async function ecountCall(apiPath, body, retried) {
  const zone = await fetchZone();
  const sessionId = await ecountLogin(false);
  const url = `https://${ECOUNT_DOMAIN}${zone}.ecount.com${apiPath}?SESSION_ID=${encodeURIComponent(sessionId)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await res.json();

  // 세션 만료/무효로 보이는 에러면 한 번만 재로그인 후 재시도.
  // 실측해보니 세션이 끊겼을 때 Status="500" + Errors[].Code="EXP00001" + Message="Please login."
  // 형태로 오기도 해서(세션/session 단어가 전혀 없음), 코드/문구 둘 다로 넓게 잡는다.
  const errorText = JSON.stringify(data && (data.Errors || data.Error || '')) || '';
  const looksLikeSessionError = data && (
    data.Status === '401' ||
    /EXP00001/i.test(errorText) ||
    /session|세션|login|로그인/i.test(errorText)
  );
  if (looksLikeSessionError && !retried) {
    await ecountLogin(true);
    return ecountCall(apiPath, body, true);
  }
  return data;
}

// ---- 이카운트 응답 자체에 에러가 실려왔는지 판별 ----
// HTTP 요청은 성공(200)해도, 이카운트 OAPI는 본문 안에 Status/Errors/Error로 실패를 표시한다.
// 이걸 확인 안 하면(예전 버그) 실제로는 실패했는데도 ok:true로 잘못 응답하게 된다.
function ecountFailureMessage(data) {
  if (!data) return '이카운트로부터 응답을 받지 못했습니다.';
  if (data.Errors && data.Errors.length) {
    return data.Errors.map(function (e) { return e.Message || e.Code; }).join(' / ');
  }
  if (data.Error && (data.Error.Message || data.Error.Code)) {
    return data.Error.Message || ('에러코드 ' + data.Error.Code);
  }
  if (data.Status && String(data.Status) !== '200') {
    return '이카운트 응답 코드 ' + data.Status;
  }
  return null; // 실패 흔적 없음 -> 성공으로 간주
}

// ---- 거래처 등록/동기화 (SaveBasicCust) ----
// businessNo(사업자등록번호)가 이카운트의 실제 거래처코드다. 하이픈은 제거해서 보낸다.
app.post('/register-vendor', async (req, res) => {
  try {
    const { businessNo, custName } = req.body;
    if (!businessNo || !custName) throw new Error('businessNo, custName 필요');

    const data = await ecountCall('/OAPI/V2/AccountBasic/SaveBasicCust', {
      CustList: [{
        Line: 1,
        BulkDatas: {
          BUSINESS_NO: String(businessNo).replace(/\D/g, ''),
          CUST_NAME: custName
        }
      }]
    });
    const failMsg = ecountFailureMessage(data);
    if (failMsg) return res.json({ ok: false, error: failMsg, ecount: data });
    res.json({ ok: true, ecount: data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- 거래처 목록 조회 ----
// 구글시트(거래처코드관리/판매거래처)를 "이카운트 기준"으로 대조하려고 만들었던 라우트.
// 2026-10 확인: 이카운트 OAPI V2에는 거래처 조회 API가 없다(거래처는 AccountBasic/SaveBasicCust 저장만 제공).
// 처음에 이름을 추측해서 쓴 AccountBasic/GetBasicCustList는 운영서버(oapibb)에서
// "No HTTP resource was found that matches the request URI"로 실패했다.
// 없는 API를 계속 호출하면 이카운트 "시간당 연속 오류 제한"만 깎이므로, 이카운트를 부르지 않고
// unsupported 표시와 함께 바로 실패를 돌려준다. GAS(runVendorSyncAll)는 이 표시를 보고 대조를 건너뛴다.
app.post('/list-vendors', (req, res) => {
  res.json({
    ok: false,
    unsupported: true,
    error: '이카운트 OAPI에 거래처 목록 조회 API가 없습니다 (거래처는 SaveBasicCust 저장만 가능). 대조 기능은 사용할 수 없습니다.'
  });
});

// ---- 품목 등록/동기화 (SaveBasicProduct) ----
// prodCd는 우리 시스템에서 이미 채번한 코드를 그대로 쓴다(이카운트 PROD_CD는 자유 코드).
app.post('/register-item', async (req, res) => {
  try {
    const { prodCd, prodDes, spec, unit, inPrice, inPriceVat, outPrice, outPriceVat, custCd } = req.body;
    if (!prodCd || !prodDes) throw new Error('prodCd, prodDes 필요');

    const data = await ecountCall('/OAPI/V2/InventoryBasic/SaveBasicProduct', {
      ProductList: [{
        Line: 1,
        BulkDatas: {
          PROD_CD: prodCd,
          PROD_DES: prodDes,
          SIZE_FLAG: spec ? '1' : undefined,
          SIZE_DES: spec || undefined,
          UNIT: unit || 'EA',
          IN_PRICE: inPrice != null ? String(inPrice) : undefined,
          IN_PRICE_VAT: inPriceVat ? '1' : '0',
          OUT_PRICE: outPrice != null ? String(outPrice) : undefined,
          OUT_PRICE_VAT: outPriceVat ? '1' : '0',
          // 구매처(이카운트 거래처코드). 안 보내면 이카운트가 직전 품목의 구매처를 그대로 채운다
          CUST: custCd || undefined
        }
      }]
    });
    const failMsg = ecountFailureMessage(data);
    if (failMsg) return res.json({ ok: false, error: failMsg, ecount: data });
    res.json({ ok: true, ecount: data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- 품목 목록 조회 (GetBasicProductsList) ----
// 이카운트에서 품목을 수정/추가하면 구글시트(품목등록마스터)도 따라가도록, GAS가 주기적으로 이 목록을
// 가져가서 "이카운트 기준"으로 대조/보정한다(gas/ItemSync.js의 runItemSyncAll).
// /list-vendors와 마찬가지로 실제 계정에서 처음 돌려볼 때 debug:true로 원본 응답(raw)을 보고
// 리스트 경로/필드명이 맞는지 한 번 확인해야 한다. 다르면 아래 파싱 부분만 고치면 된다.
// API 이름(InventoryBasic/GetBasicProductsList)과 응답 위치(Data.Result)는 이카운트 OAPI 문서 기준으로 맞다.
// 단, 이 API는 이카운트 제한이 "10분에 1회"라 그보다 자주 부르면 실패한다.
// COMMA_FLAG는 "품목코드 자체에 콤마가 들어 있는지" 여부(기본 N)이지 천단위 콤마 옵션이 아니다.
function toNumberOrNull(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(String(v).replace(/,/g, ''));
  return isNaN(n) ? null : n;
}

app.post('/list-items', async (req, res) => {
  try {
    const body = { COMMA_FLAG: 'N' };
    if (req.body && req.body.prodCd) body.PROD_CD = req.body.prodCd;
    const data = await ecountCall('/OAPI/V2/InventoryBasic/GetBasicProductsList', body);
    const failMsg = ecountFailureMessage(data);
    if (failMsg) return res.json({ ok: false, error: failMsg, ecount: data });

    const list = (data && data.Data && (data.Data.Result || data.Data.Datas || data.Data.List)) || [];
    const items = list.map(function (p) {
      return {
        prodCd: String(p.PROD_CD || '').trim(),
        prodDes: String(p.PROD_DES || '').trim(),
        spec: String(p.SIZE_DES || p.SIZE || '').trim(),
        unit: String(p.UNIT || '').trim(),
        inPrice: toNumberOrNull(p.IN_PRICE),
        inPriceVat: p.IN_PRICE_VAT != null ? String(p.IN_PRICE_VAT).trim() : null,
        outPrice: toNumberOrNull(p.OUT_PRICE),
        outPriceVat: p.OUT_PRICE_VAT != null ? String(p.OUT_PRICE_VAT).trim() : null
      };
    }).filter(function (p) { return p.prodCd; });

    const payload = { ok: true, items: items, count: items.length };
    if (req.body && req.body.debug) payload.raw = data;
    res.json(payload);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- 매입전표 저장 (SavePurchases) ----
// rows: [{ date(YYYYMMDD), custCd, custDes, whCd, prodCd, prodDes, qty, unitPriceVat, supply, vat, remarks }]
// 한 번의 호출에 들어온 rows는 전부 같은 순번(UPLOAD_SER_NO)을 줘서 하나의 전표로 묶는다
// (한 번의 구매확정 = 거래명세서 한 장 = 전표 한 장이라는 전제).
// custCd(=사업자등록번호, register-vendor에서 이카운트 거래처코드로 쓰는 값)가 있으면 CUST_CD로
// 명시해서 이름 매칭에 기대지 않고 정확히 그 거래처에 붙게 한다. 없으면 CUST_DES만으로 보낸다.
app.post('/push-purchase', async (req, res) => {
  try {
    const { rows } = req.body;
    if (!rows || !rows.length) throw new Error('rows 필요');

    const PurchasesList = rows.map((r, i) => ({
      Line: i + 1,
      BulkDatas: {
        UPLOAD_SER_NO: '1',
        IO_DATE: r.date,
        // 이카운트 SaveSale · SavePurchases의 거래처코드 필드명은 CUST(품목 · 견적 · 주문 API와 같음).
        // 예전에 쓰던 CUST_CD만으로는 전표에 거래처 코드가 비어 들어갔다(2026-11-30 지오 11/30-4 · 11/30-8) → 둘 다 보낸다.
        ...(r.custCd ? { CUST: r.custCd, CUST_CD: r.custCd } : {}),
        CUST_DES: r.custDes,
        WH_CD: r.whCd,
        PROD_CD: r.prodCd,
        PROD_DES: r.prodDes,
        QTY: String(r.qty),
        USER_PRICE_VAT: String(r.unitPriceVat),
        SUPPLY_AMT: String(r.supply),
        VAT_AMT: String(r.vat),
        REMARKS: r.remarks || ''
      }
    }));

    const data = await ecountCall('/OAPI/V2/Purchases/SavePurchases', { PurchasesList });
    const failMsg = ecountFailureMessage(data);
    if (failMsg) return res.json({ ok: false, error: failMsg, ecount: data });
    res.json({ ok: true, ecount: data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- 판매전표 저장 (SaveSale) ----
// rows: [{ date(YYYYMMDD), custCd, custDes, whCd, prodCd, prodDes, qty, unitPriceVat, supply, vat, remarks }]
// 한 번의 호출에 들어온 rows는 전부 같은 순번(UPLOAD_SER_NO)을 줘서 하나의 전표로 묶는다.
// custCd(이카운트 거래처코드)가 있으면 CUST_CD로 보내 이름 매칭 없이 그 거래처 잔액에 잡히게 한다.
// SavePurchases와 구조는 동일하고, whCd는 출하창고(구매의 입고창고와 반대 방향)라는 점만 다르다.
app.post('/push-sale', async (req, res) => {
  try {
    const { rows } = req.body;
    if (!rows || !rows.length) throw new Error('rows 필요');

    const SaleList = rows.map((r, i) => ({
      Line: i + 1,
      BulkDatas: {
        UPLOAD_SER_NO: '1',
        IO_DATE: r.date,
        // 이카운트 SaveSale · SavePurchases의 거래처코드 필드명은 CUST(품목 · 견적 · 주문 API와 같음).
        // 예전에 쓰던 CUST_CD만으로는 전표에 거래처 코드가 비어 들어갔다(2026-11-30 지오 11/30-4 · 11/30-8) → 둘 다 보낸다.
        ...(r.custCd ? { CUST: r.custCd, CUST_CD: r.custCd } : {}),
        CUST_DES: r.custDes,
        WH_CD: r.whCd,
        PROD_CD: r.prodCd,
        PROD_DES: r.prodDes,
        QTY: String(r.qty),
        USER_PRICE_VAT: String(r.unitPriceVat),
        SUPPLY_AMT: String(r.supply),
        VAT_AMT: String(r.vat),
        REMARKS: r.remarks || '',
        // 현장명(배송주소) = 이카운트 판매입력 「현장명」 = 문자형식1(판매). 대표님 방침: 절대 빠지면 안 됨
        ...(r.site ? { U_MEMO1: r.site } : {})
      }
    }));

    const data = await ecountCall('/OAPI/V2/Sale/SaveSale', { SaleList });
    const failMsg = ecountFailureMessage(data);
    if (failMsg) return res.json({ ok: false, error: failMsg, ecount: data });
    res.json({ ok: true, ecount: data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// version: 서버에 어느 코드가 돌고 있는지 확인용(배포 뒤 curl /health 로 본다)
app.get('/health', (req, res) => res.json({ ok: true, version: '2026-11-30-cust-site' }));

app.listen(PORT, () => console.log('ecount relay listening on ' + PORT));

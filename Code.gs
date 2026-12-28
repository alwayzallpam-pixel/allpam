/**
 * 올팜팀자동매칭 - Google Apps Script 서버
 * 구조: GitHub Pages(화면) -> 이 웹앱(JSON API) -> Google Sheets(DB)
 *
 * 배포: 확장 프로그램 > Apps Script 에 이 파일 전체 붙여넣기
 *       배포 > 새 배포 > 웹 앱 / 실행: 나 / 액세스: 모든 사용자
 *       발급된 웹앱 URL을 index.html 의 CONFIG.API_URL 에 입력
 * 최초 1회: setup() 실행 (탭/헤더 생성 + 시트에 이미 있는 팀원 행 활성화)
 * 자동 탈퇴: installTrigger() 실행 (10분마다 autoLeaveCheck)
 * 관리용 탭: setupAdminSheet() 실행 (사용자비번 / 입장오류 / 방장설정 탭 생성, 다시 실행해도 안전)
 * 초기 데이터는 코드에 없음. '팀원기록' 탭의 팀/닉네임/비료링크 행을 읽어 활성화한다.
 */

var SPREADSHEET_ID = '1WVaPDX-QO3Fgona3ojDKNuhY5kbkLu-WGTKZW8Q4Oss';
var TEAM_SIZE = 4;
var AUTO_LEAVE_HOURS = 72;   // 3일 동안 체크가 없으면 자동 탈퇴
var SEED_GRACE_DAYS = 7;      // 비밀번호를 만든 날부터 자동 탈퇴 유예
var LEAVE_WAIT_HOURS = 12;   // '올팜그만하기'를 누른 뒤 자동으로 빠지기까지
var TOKEN_DAYS = 180;
var REJOIN_APPROVAL_LIMIT = 3;
var DEFAULT_RESET_HOUR = 4;   // 하루가 바뀌는 시각(한국 시간). 방장 화면에서 변경
var QR_LINK = 'https://alwayzshop.page.link/qXXmVsws8Fe9iNmu9';
var ALLOWED_HOSTS = ['alwayzshop.page.link', 'go-alwayz.ilevit.com', 'link.prod.ilevit.com'];

// 팀원기록 컬럼 (1-based)
var M = { TEAM:1, NICK:2, LINK:3, PIN_SET:4, PIN_DATE:5, STATUS:6, NOTE:7,
          ID:8, PIN_HASH:9, SALT:10, LAST_CHECK:11, JOINED:12, LEAVE_COUNT:13,
          TEAM_CHANGED:14, SCORE:15, LAST_ACTIVE:16, GRACE_UNTIL:17, LEAVE_REQ:18,
          CODE_FAIL:19, PIN_FAIL:20, LAST_FAIL:21, FAIL_KIND:22 };
var MEMBER_HEADERS = ['팀','닉네임','비료링크','비밀번호등록','비밀번호첫등록일','상태','비고',
  '회원ID','핀해시','솔트','마지막체크','가입일','탈퇴횟수','팀변경팝업','활동점수','마지막접속','유예종료','그만하기요청',
  '입장코드틀림','비밀번호틀림','마지막오류','틀린것'];
var WAIT_HEADERS = ['신청일시','닉네임','비료링크','상태','비고','회원ID','핀해시','솔트','탈퇴횟수'];
var EVENT_HEADERS = ['일시','닉네임','팀','이벤트','내용'];
var CHECK_HEADERS = ['날짜','누른회원ID','대상회원ID','일시'];
var SESSION_HEADERS = ['토큰해시','회원ID','만료일'];
var SETTING_HEADERS = ['키','값'];
var MAX_FAIL = 10; // 입장 코드·비밀번호를 이만큼 틀리면 10분 잠금
var SITE_URL = 'https://alwayzallpam-pixel.github.io/allpam/';
// 방장이 직접 보고 고치는 탭
var PIN_TAB = '사용자비번', ERROR_TAB = '입장오류', ADMIN_TAB = '방장설정';
var P = { ROOM:1, NICK:2, PIN_SET:3, CODE_FAIL:4, PIN_FAIL:5, LAST_FAIL:6, FAIL_KIND:7, NEW_PIN:8, RESULT:9, TEAM:10, ID:11, ROW:12 };
var PIN_TAB_HEADERS = ['방','닉네임','등록','입장코드 틀림','비밀번호 틀림','마지막 오류','틀린 것','새 비밀번호 ✏️','처리 결과','팀','회원ID','행'];

/* ================= 진입점 ================= */

// 팀 구성이나 행 위치가 바뀌는 작업만 한 명씩 순서대로 처리. 로그인·체크 등은 기다리지 않고 동시에 처리
var LOCK_ACTIONS = { adminChangePassword:true, register:true, adminApprove:true, adminReject:true, adminResetPin:true, adminDeleteMember:true };
var BUSY_MSG = '지금 접속이 많아요. 잠시 후 다시 해주세요.';

function doPost(e) {
  var lock = null;
  try {
    resetCache_();
    var req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (!ACTIONS.hasOwnProperty(req.action)) return json_({ ok:false, error:'알 수 없는 요청입니다.' });
    var fn = ACTIONS[req.action];
    if (LOCK_ACTIONS[req.action]) {
      var l = LockService.getScriptLock();
      if (!l.tryLock(20000)) return json_({ ok:false, busy:true, error:BUSY_MSG });
      lock = l;
    }
    var res = fn(req);
    if (_c.notify) res.notify = true; // 화면이 응답을 받은 뒤 뒤에서 'notify'를 불러 텔레그램을 보냄 (응답이 느려지지 않게)
    return json_(res);
  } catch (err) {
    return json_({ ok:false, error:String((err && err.message) || err) });
  } finally {
    if (lock || _c.peopleDirty) SpreadsheetApp.flush();
    if (_c.peopleDirty) cacheDel_('people');
    if (lock) lock.releaseLock();
  }
}
function doGet() { return json_({ ok:true, service:'올팜팀자동매칭' }); }
function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
function err_(msg) { return { ok:false, error:msg }; }
function authErr_() { return { ok:false, auth:true, error:'다시 로그인해 주세요.' }; }

/* ================= 액션 ================= */

var ACTIONS = {
  listPeople: function() {
    var cached = cacheGet_('people');
    if (cached) return { ok:true, people:JSON.parse(cached) };
    var list = activeMembers_().map(function(m){
      return { id:m.id, nickname:m.nickname, team:m.team, pinSet:!!m.pinHash };
    });
    cachePut_('people', JSON.stringify(list), 60);
    return { ok:true, people:list };
  },
  claimPin: function(req) {          // 처음 비밀번호 만들기 (입장 코드 필요)
    var m = findMember_(req.memberId);
    if (!m || m.status !== '활동중') return err_('팀원을 찾을 수 없어요.');
    if (m.pinHash) {
      // 등록은 됐는데 응답을 못 받아 다시 누른 경우: 같은 비밀번호면 그대로 들어가기
      if (!locked_('pin_' + m.id, MAX_FAIL) && verifyPin_(m, req.pin)) return loginResult_(m);
      return err_('이미 비밀번호가 있어요. 비밀번호를 입력해 주세요.');
    }
    if (locked_('code_' + m.id, MAX_FAIL)) return err_('시도가 많아 잠시 잠겼어요. 10분 뒤 다시 해주세요.');
    if (!checkEntryCode_(req.entryCode)) {
      fail_('code_' + m.id); recordFail_(m, '입장 코드');
      return err_(CODE_ERR);
    }
    if (!validPin_(req.pin)) return err_('비밀번호는 숫자 4자리예요.');
    clearFail_('code_' + m.id);
    m.graceUntil = new Date(Date.now() + SEED_GRACE_DAYS * 86400000).toISOString(); // 유예는 비밀번호를 만든 때부터
    setPin_(m, req.pin);
    logEvent_(m.nickname, m.team, '비밀번호등록', '첫 등록');
    return loginResult_(m);
  },
  loginPin: function(req) {
    var m = findMember_(req.memberId);
    if (!m || m.status !== '활동중') return err_('팀원을 찾을 수 없어요.');
    if (!m.pinHash) return err_('먼저 비밀번호를 만들어 주세요.');
    if (locked_('pin_' + m.id, MAX_FAIL)) return err_('시도가 많아 잠시 잠겼어요. 10분 뒤 다시 해주세요.');
    if (!verifyPin_(m, req.pin)) {
      var n = fail_('pin_' + m.id); recordFail_(m, '비밀번호');
      return err_('비밀번호가 맞지 않아요. (' + n + '/' + MAX_FAIL + ')');
    }
    clearFail_('pin_' + m.id);
    return loginResult_(m);
  },
  me: function(req) {                // 토큰 자동 로그인 + 내 팀 정보
    var m = memberByToken_(req.token);
    if (!m) return authErr_();
    var team = teamView_(m);
    touch_(m);
    renewSession_(req.token);
    return { ok:true, me:publicMe_(m), team:team };
  },
  check: function(req) {             // 팀원 링크 눌렀어요
    var m = memberByToken_(req.token);
    if (!m) return authErr_();
    var target = findMember_(req.targetId);
    if (!target || target.status !== '활동중' || target.team !== m.team || target.id === m.id)
      return err_('팀원을 찾을 수 없어요.');
    var today = todayStr_();
    var dup = checks_().some(function(c){
      return c.date === today && c.actor === m.id && c.target === target.id;
    });
    if (!dup) {
      var row = [today, m.id, target.id, nowIso_()];
      sheet_('_체크기록', CHECK_HEADERS).appendRow(row);
      if (_c.checks) _c.checks.push({ date:today, actor:m.id, target:target.id, at:row[3] });
      m.score += 2;
    }
    m.lastCheck = nowIso_();
    m.lastActive = m.lastCheck;
    saveMember_(m, ['LAST_CHECK', 'SCORE', 'LAST_ACTIVE']);
    return { ok:true, me:publicMe_(m), team:teamView_(m) };
  },
  ackTeamChanged: function(req) {
    var m = memberByToken_(req.token);
    if (!m) return authErr_();
    m.teamChanged = '';
    saveMember_(m, ['TEAM_CHANGED']);
    return { ok:true };
  },
  requestLeave: function(req) {
    var m = memberByToken_(req.token);
    if (!m) return authErr_();
    if (!leaveAt_(m)) { // 이미 요청했으면 처음 시각을 그대로 유지
      m.leaveReq = nowIso_();
      saveMember_(m, ['LEAVE_REQ']);
      logEvent_(m.nickname, m.team, '그만하기요청', LEAVE_WAIT_HOURS + '시간 뒤 자동 처리');
    }
    return { ok:true, me:publicMe_(m), team:teamView_(m) };
  },
  register: function(req) {          // 신규 신청 -> 즉시 자동 매칭 시도 (입장 코드 필요)
    if (locked_('register', 30)) return err_('시도가 많아 잠시 잠겼어요. 10분 뒤 다시 해주세요.');
    if (!checkEntryCode_(req.entryCode)) { fail_('register'); return err_(CODE_ERR); }
    clearFail_('register');
    var nick = String(req.nickname || '').trim();
    var link = extractLink_(req.link);
    if (!nick || nick.length > 30) return err_('닉네임을 입력해 주세요.');
    if (/[<>"'`\\]/.test(nick) || /^[=+\-@]/.test(nick)) return err_('닉네임에 쓸 수 없는 기호가 있어요.');
    if (!validPin_(req.pin)) return err_('비밀번호는 숫자 4자리예요.');
    var linkErr = validateLink_(link);
    if (linkErr) return err_(linkErr);
    // 신청은 됐는데 응답을 못 받아 다시 누른 경우: 새로 만들지 않고 결과만 알려 줌
    var same = function(x){ return x.link === link && x.nickname === nick && verifyPin_(x, req.pin); };
    var done = activeMembers_().filter(same)[0], wait = waiting_().filter(same)[0];
    if (done) return { ok:true, matched:true, pendingApproval:false, waitingNumber:0 };
    if (wait) return { ok:true, matched:false, pendingApproval:wait.status === '승인대기', waitingNumber:waitingNumber_(wait.id) };
    var dupLink = activeMembers_().some(function(m){ return m.link === link; }) ||
      waiting_().some(function(w){ return w.link === link; });
    if (dupLink) return err_('이미 등록된 링크예요.');
    // 과거 탈퇴 이력(닉네임 또는 링크 일치)으로 재등록 횟수 산정
    var leaveCount = 0;
    members_().forEach(function(m){
      if (m.status !== '활동중' && (m.nickname === nick || m.link === link))
        leaveCount = Math.max(leaveCount, m.leaveCount || 0);
    });
    var salt = Utilities.getUuid();
    var w = {
      appliedAt: nowIso_(), nickname: nick, link: link,
      status: leaveCount >= REJOIN_APPROVAL_LIMIT ? '승인대기' : '대기',
      note: '', id: Utilities.getUuid(),
      pinHash: hash_(salt, String(req.pin)), salt: salt, leaveCount: leaveCount
    };
    appendWaiting_(w);
    logEvent_(nick, '', '신규신청', w.status === '승인대기' ? '방장 승인 대기' : '');
    if (w.status === '승인대기')
      return { ok:true, matched:false, pendingApproval:true, waitingNumber:waitingNumber_(w.id) };
    rebalance_();
    var matched = activeMembers_().some(function(m){ return m.id === w.id; });
    return { ok:true, matched:matched, pendingApproval:false,
             waitingNumber: matched ? 0 : waitingNumber_(w.id) };
  },

  /* ---- 방장 ---- */
  adminLogin: function(req) {
    var e = checkAdmin_(req); if (e) return e;
    return { ok:true, data:adminData_(), adminToken:newSession_(ADMIN_ID) };
  },
  adminData: function(req) {
    var e = checkAdmin_(req); if (e) return e;
    var data = adminData_();
    renewSession_(req.adminToken);
    return { ok:true, data:data };
  },
  adminSetTelegram: function(req) {  // 봇 토큰 연결: 봇에게 [시작]을 누른 사람을 자동으로 찾음
    var e = checkAdmin_(req); if (e) return e;
    var token = String(req.botToken || '').trim();
    if (!/^\d{6,}:[\w-]{30,}$/.test(token)) return err_('봇 토큰 모양이 아니에요. BotFather가 준 글자를 그대로 붙여 넣어 주세요.');
    var me = tgCall_(token, 'getMe', {});
    if (!me.ok) return err_('봇 토큰이 맞지 않아요. 다시 복사해 주세요.');
    var bot = me.result.username, up = tgCall_(token, 'getUpdates', { limit:100 });
    if (!up.ok) return err_('이 봇은 다른 프로그램에서 쓰고 있어요. 새 봇을 만들어 주세요.');
    var chats = up.result.map(function(u){ return u.message && u.message.chat; })
      .filter(function(c){ return c && c.type === 'private'; });
    if (!chats.length) return { ok:false, bot:bot, error:'텔레그램에서 @' + bot + ' 을 열고 [시작]을 누른 뒤 다시 [연결하기]를 눌러 주세요.' };
    var chat = chats[chats.length - 1], name = chat.first_name || chat.username || '';
    var sent = tgSend_(token, String(chat.id), '✅ <b>갑자 올팜</b> 알림이 연결됐어요.', false);
    if (!sent.ok) return err_('알림을 보내지 못했어요. 잠시 후 다시 해주세요.');
    PropertiesService.getScriptProperties().setProperties({ TG_TOKEN:token, TG_CHAT:String(chat.id), TG_BOT:bot, TG_NAME:name,
      TG_ROW:String(sheet_('이벤트기록', EVENT_HEADERS).getLastRow()), TG_ERR:'' });
    return { ok:true, data:adminData_() };
  },
  adminTestTelegram: function(req) {
    var e = checkAdmin_(req); if (e) return e;
    var p = PropertiesService.getScriptProperties();
    if (!p.getProperty('TG_TOKEN')) return err_('먼저 텔레그램을 연결해 주세요.');
    var r = tgSend_(p.getProperty('TG_TOKEN'), p.getProperty('TG_CHAT'), '🔔 시험 알림이에요. 잘 도착했어요!', false);
    return r.ok ? { ok:true } : err_('보내지 못했어요. 텔레그램에서 봇을 차단했는지 확인해 주세요.');
  },
  adminOffTelegram: function(req) {
    var e = checkAdmin_(req); if (e) return e;
    var p = PropertiesService.getScriptProperties();
    ['TG_TOKEN','TG_CHAT','TG_BOT','TG_NAME','TG_ROW','TG_ERR'].forEach(function(k){ p.deleteProperty(k); });
    return { ok:true, data:adminData_() };
  },
  notify: function() { flushNotices_(); return { ok:true }; },
  reportAbsent: function(req) {      // 팀원이 방장에게 미방문 팀원을 알림
    var m = memberByToken_(req.token);
    if (!m) return authErr_();
    var t = findMember_(req.targetId);
    if (!t || t.status !== '활동중' || t.team !== m.team || t.id === m.id) return err_('팀원을 찾을 수 없어요.');
    var key = 'rep_' + m.id + '_' + t.id;
    if (cacheGet_(key)) return err_('이미 알려 주셨어요. 방장이 확인할게요.');
    var text = String(req.text || '').replace(/[\u0000-\u001f|]+/g, ' ').trim().slice(0, 200);
    var days = {}, seen = {}, from = dayBefore_(6);
    checks_().forEach(function(c) {
      if (c.date < from) return;
      days[c.date] = true;
      if (c.actor === t.id) seen[c.date] = true;
    });
    logEvent_(m.nickname, m.team, '미방문알림', '대상: ' + t.nickname + ' | ' + (Object.keys(days).length
      ? '최근 ' + Object.keys(days).length + '일 중 ' + Object.keys(seen).length + '일 체크' : '체크 기록 없음') + ' | ' + text);
    cachePut_(key, '1', 21600);
    return { ok:true };
  },
  adminApprove: function(req) {
    var e = checkAdmin_(req); if (e) return e;
    var w = waiting_().filter(function(x){ return x.id === req.memberId; })[0];
    if (!w) return err_('대기자를 찾을 수 없어요.');
    w.status = '대기';
    saveWaiting_(w);
    logEvent_(w.nickname, '', '방장승인', '재등록 승인');
    rebalance_();
    return { ok:true, data:adminData_() };
  },
  adminReject: function(req) {
    var e = checkAdmin_(req); if (e) return e;
    var w = waiting_().filter(function(x){ return x.id === req.memberId; })[0];
    if (!w) return err_('대기자를 찾을 수 없어요.');
    logEvent_(w.nickname, '', '방장거절', '');
    removeWaiting_(w);
    return { ok:true, data:adminData_() };
  },
  adminResetPin: function(req) {
    var e = checkAdmin_(req); if (e) return e;
    var m = findMember_(req.memberId);
    if (!m) return err_('팀원을 찾을 수 없어요.');
    m.pinHash = ''; m.salt = ''; m.pinSet = '미등록'; m.pinDate = '';
    saveMember_(m, ['PIN_HASH', 'SALT', 'PIN_SET', 'PIN_DATE']);
    deleteSessions_(m.id);
    clearFail_('pin_' + m.id);
    clearFail_('code_' + m.id);
    clearFailRecord_(m);
    clearPinTab_(m.id);
    logEvent_(m.nickname, m.team, '비밀번호초기화', '방장');
    return { ok:true, data:adminData_() };
  },
  adminDeleteMember: function(req) {
    var e = checkAdmin_(req); if (e) return e;
    var m = findMember_(req.memberId);
    if (!m || m.status !== '활동중') return err_('팀원을 찾을 수 없어요.');
    removeMember_(m, '방장삭제');
    rebalance_();
    return { ok:true, data:adminData_() };
  },
  adminRestoreMember: function(req) { // 그만하기 요청 취소 (12시간이 지나기 전)
    var e = checkAdmin_(req); if (e) return e;
    var m = findMember_(req.memberId);
    if (!m || m.status !== '활동중') return err_('이미 팀에서 빠졌어요.');
    if (m.leaveReq) {
      m.leaveReq = '';
      saveMember_(m, ['LEAVE_REQ']);
      logEvent_(m.nickname, m.team, '그만하기복구', '방장');
    }
    return { ok:true, data:adminData_() };
  },
  adminSetEntryCode: function(req) {
    var e = checkAdmin_(req); if (e) return e;
    var code = String(req.entryCode || '').trim();
    if (!code) return err_('입장 코드를 입력해 주세요.');
    var salt = Utilities.getUuid();
    setSetting_('entrySalt', salt);
    setSetting_('entryHash', hash_(salt, code));
    setSetting_('entryNorm', hash_(salt, normCode_(code)));
    showInAdminTab_(2, code);
    logEvent_('방장', '', '입장코드설정', '');
    return { ok:true, data:adminData_() };
  },
  adminSetResetHour: function(req) {
    var e = checkAdmin_(req); if (e) return e;
    var h = String(req.hour == null ? '' : req.hour).trim();
    if (!/^\d{1,2}$/.test(h) || Number(h) > 23) return err_('0시부터 23시 사이로 골라 주세요.');
    setSetting_('resetHour', String(Number(h)));
    showInAdminTab_(3, Number(h));
    logEvent_('방장', '', '초기화시간설정', Number(h) + '시');
    return { ok:true, data:adminData_() };
  },
  adminChangePassword: function(req) {
    var e = checkAdmin_(req); if (e) return e;
    var pw = String(req.newPassword || '');
    if (pw.length < 4) return err_('비밀번호는 4자 이상으로 해주세요.');
    var salt = Utilities.getUuid();
    setSetting_('adminSalt', salt);
    setSetting_('adminHash', hash_(salt, pw));
    deleteSessions_(ADMIN_ID); // 다른 기기의 방장 로그인은 모두 풀림
    logEvent_('방장', '', '방장비밀번호변경', '');
    return { ok:true, adminToken:newSession_(ADMIN_ID) };
  }
};

/* ================= 초기 세팅 / 트리거 ================= */

/** 최초 1회 실행: 탭/헤더 생성 + 시트에 이미 있는 팀원 행 활성화 (멱등) */
function setup() {
  resetCache_();
  _c.checkHeaders = true;
  var sheet = sheet_('팀원기록', MEMBER_HEADERS);
  sheet_('대기목록', WAIT_HEADERS);
  sheet_('이벤트기록', EVENT_HEADERS);
  sheet_('_체크기록', CHECK_HEADERS);
  sheet_('_세션', SESSION_HEADERS);
  sheet_('_설정', SETTING_HEADERS);
  if (!getSetting_('adminHash')) {
    var salt = Utilities.getUuid();
    var firstPw = Utilities.getUuid().slice(0, 8);
    setSetting_('adminSalt', salt);
    setSetting_('adminHash', hash_(salt, firstPw));
    Logger.log('방장 임시 비밀번호: ' + firstPw + ' (방장 화면에서 바로 변경해 주세요)');
  }
  var last = sheet.getLastRow();
  if (last < 2) { Logger.log('팀원 행이 없습니다. 팀원기록 탭에 팀/닉네임/비료링크를 넣어주세요.'); return; }
  var vals = sheet.getRange(2, 1, last - 1, MEMBER_HEADERS.length).getValues();
  var grace = new Date(Date.now() + SEED_GRACE_DAYS * 86400000).toISOString();
  var activated = 0;
  vals.forEach(function(r, i) {
    if (!r[M.NICK - 1] || r[M.ID - 1]) return; // 닉네임 없거나 이미 활성화된 행은 건너뜀
    r[M.PIN_SET - 1] = r[M.PIN_SET - 1] || '미등록';
    r[M.STATUS - 1] = r[M.STATUS - 1] || '활동중';
    r[M.ID - 1] = Utilities.getUuid();
    r[M.JOINED - 1] = r[M.JOINED - 1] || nowIso_();
    r[M.LEAVE_COUNT - 1] = Number(r[M.LEAVE_COUNT - 1]) || 0;
    r[M.SCORE - 1] = Number(r[M.SCORE - 1]) || 0;
    r[M.GRACE_UNTIL - 1] = r[M.GRACE_UNTIL - 1] || grace;
    sheet.getRange(i + 2, 1, 1, MEMBER_HEADERS.length).setValues([r]);
    activated++;
  });
  if (activated) logEvent_('시스템', '', '초기세팅', activated + '명 활성화');
  Logger.log(activated + '명 활성화 완료 (이미 활성화된 행은 건너뜀)');
}

/** 10분마다 자동 탈퇴 검사 트리거 설치 (다시 실행하면 새로 바꿔 설치) */
function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'autoLeaveCheck') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('autoLeaveCheck').timeBased().everyMinutes(10).create();
  Logger.log('트리거 설치 완료');
}
function autoLeaveCheck() {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { resetCache_(); autoLeave_(); syncPinTab_(); }
  finally { SpreadsheetApp.flush(); if (_c.peopleDirty) cacheDel_('people'); lock.releaseLock(); }
  flushNotices_();
}

/* ================= 핵심 규칙 ================= */

/** 3일 미체크 자동 탈퇴 (비밀번호 미등록자와 유예 기간 내 멤버는 제외) */
function autoLeave_() {
  var now = Date.now(), removed = false;
  activeMembers_().slice().forEach(function(m) {
    if (m.leaveReq === 'Y') { m.leaveReq = nowIso_(); saveMember_(m, ['LEAVE_REQ']); } // 예전 방식 요청은 지금부터 12시간
    var leaveAt = leaveAt_(m);
    if (leaveAt && now >= leaveAt.getTime()) { removeMember_(m, '그만하기탈퇴'); removed = true; return; }
    var limit = deadline_(m);
    if (limit && now > limit.getTime()) { removeMember_(m, '자동탈퇴'); removed = true; }
  });
  if (removed) rebalance_();
  pruneChecks_();
}
/** 그만하기를 누른 사람이 빠지는 시각. 요청이 없으면 null */
function leaveAt_(m) {
  var t = m.leaveReq ? new Date(m.leaveReq).getTime() : NaN;
  return isNaN(t) ? null : new Date(t + LEAVE_WAIT_HOURS * 3600000);
}
/** 자동 탈퇴 시각. 비밀번호 미등록자는 null(자동 탈퇴 없음). 유예와 3일 중 더 늦은 쪽 */
function deadline_(m) {
  if (!m.pinHash) return null;
  var from = m.lastCheck || m.joined;
  var limit = (from ? new Date(from).getTime() : Date.now()) + AUTO_LEAVE_HOURS * 3600000;
  if (m.graceUntil) limit = Math.max(limit, new Date(m.graceUntil).getTime() || 0);
  return new Date(limit);
}

/** 빈자리 채우기(3→2→1명 팀 순) -> 대기자 4명 새 팀 -> 작은 팀 합치기 */
function rebalance_() {
  // 1) 대기자로 빈자리 채우기
  while (true) {
    var w = waiting_().filter(function(x){ return x.status === '대기'; })[0];
    if (!w) break;
    var teams = teamGroups_().filter(function(t){ return t.members.length < TEAM_SIZE; })
      .sort(function(a, b){
        return b.members.length - a.members.length || teamScore_(b) - teamScore_(a);
      });
    if (!teams.length) break;
    joinTeam_(w, teams[0].name);
  }
  // 2) 대기자 4명 이상이면 새 팀 생성
  while (waiting_().filter(function(x){ return x.status === '대기'; }).length >= TEAM_SIZE) {
    var name = newTeamName_();
    waiting_().filter(function(x){ return x.status === '대기'; })
      .slice(0, TEAM_SIZE).forEach(function(w){ joinTeam_(w, name, true); });
  }
  // 3) 작은 팀 합치기 (합쳐서 4 이하, 적은 쪽이 많은 쪽으로, 동수면 활동 점수 높은 팀 유지)
  while (true) {
    var groups = teamGroups_();
    var best = null;
    for (var i = 0; i < groups.length; i++) for (var j = 0; j < groups.length; j++) {
      if (i === j) continue;
      var src = groups[i], dst = groups[j];
      var sum = src.members.length + dst.members.length;
      if (sum > TEAM_SIZE) continue;
      if (src.members.length > dst.members.length) continue;
      if (src.members.length === dst.members.length && teamScore_(src) > teamScore_(dst)) continue;
      var cand = { src:src, dst:dst, sum:sum };
      if (!best || cand.sum > best.sum ||
          (cand.sum === best.sum && teamScore_(cand.dst) > teamScore_(best.dst))) best = cand;
    }
    if (!best) break;
    mergeTeams_(best.src, best.dst);
  }
}
function joinTeam_(w, teamName, isNewTeam) {
  var existing = activeMembers_().filter(function(m){ return m.team === teamName; });
  var m = {
    team: teamName, nickname: w.nickname, link: w.link,
    pinSet: '등록', pinDate: nowIso_(), status: '활동중', note: '',
    id: w.id, pinHash: w.pinHash, salt: w.salt, lastCheck: '',
    joined: nowIso_(), leaveCount: w.leaveCount || 0, teamChanged: '',
    score: 0, lastActive: '', graceUntil: '', leaveReq: ''
  };
  appendMember_(m);
  removeWaiting_(w);
  if (!isNewTeam) existing.forEach(function(x){ x.teamChanged = 'Y'; saveMember_(x, ['TEAM_CHANGED']); });
  logEvent_(m.nickname, teamName, '매칭', isNewTeam ? '새 팀' : '빈자리');
}
function mergeTeams_(src, dst) {
  src.members.forEach(function(m) {
    m.team = dst.name; m.teamChanged = 'Y'; saveMember_(m, ['TEAM', 'TEAM_CHANGED']);
    logEvent_(m.nickname, dst.name, '팀합치기', src.name + ' -> ' + dst.name);
  });
  dst.members.forEach(function(m){ m.teamChanged = 'Y'; saveMember_(m, ['TEAM_CHANGED']); });
}
function removeMember_(m, reason) {
  var oldTeam = m.team;
  m.status = '탈퇴'; m.team = ''; m.leaveCount = (m.leaveCount || 0) + 1;
  m.leaveReq = ''; m.teamChanged = '';
  saveMember_(m, ['TEAM', 'STATUS', 'LEAVE_COUNT', 'LEAVE_REQ', 'TEAM_CHANGED']);
  deleteSessions_(m.id);
  activeMembers_().filter(function(x){ return x.team === oldTeam; })
    .forEach(function(x){ x.teamChanged = 'Y'; saveMember_(x, ['TEAM_CHANGED']); });
  logEvent_(m.nickname, oldTeam, reason, '');
}
function newTeamName_() {
  var names = {};
  teamGroups_().forEach(function(t){ names[t.name] = true; });
  for (var n = 1; ; n++) {
    var name = '신규 ' + n + '팀';
    if (!names[name]) return name;
  }
}

/* ================= 화면용 데이터 ================= */

function publicMe_(m) { return { id:m.id, nickname:m.nickname, team:m.team }; }
function teamView_(m) {
  var mates = activeMembers_().filter(function(x){ return x.team === m.team && x.id !== m.id; });
  var limit = deadline_(m), leaveAt = leaveAt_(m);
  var today = todayStr_(), todayChecks = checks_().filter(function(c){ return c.date === today; });
  var pressedMine = 0;
  var mateViews = mates.map(function(x) {
    var pm = todayChecks.some(function(c){ return c.actor === x.id && c.target === m.id; });
    var ip = todayChecks.some(function(c){ return c.actor === m.id && c.target === x.id; });
    if (pm) pressedMine++;
    return { id:x.id, nickname:x.nickname, link:x.link, pressedMine:pm, iPressed:ip };
  });
  return {
    day: today, resetHour: resetHour_(),
    name: m.team, mates: mateViews, pressedMineCount: pressedMine,
    leaveDeadline: limit ? limit.toISOString() : '',
    leaveRequested: !!m.leaveReq,
    leaveAt: leaveAt ? leaveAt.toISOString() : '',
    teamChanged: m.teamChanged === 'Y'
  };
}
function adminData_() {
  var groups = teamGroups_();
  var now = Date.now();
  var events = events_();
  return {
    teamCount: groups.length,
    memberCount: activeMembers_().length,
    entryCodeSet: !!getSetting_('entryHash'),
    resetHour: resetHour_(),
    telegram: telegramState_(),
    waiting: waiting_().map(function(w){
      return { id:w.id, nickname:w.nickname, status:w.status, leaveCount:w.leaveCount || 0 };
    }),
    leaving: activeMembers_().filter(function(m){ return !!m.leaveReq; }).map(function(m) {
      var at = leaveAt_(m);
      return { id:m.id, nickname:m.nickname, team:m.team, leaveAt: at ? at.toISOString() : '' };
    }),
    soonLeave: activeMembers_().filter(function(m){
        var limit = deadline_(m);
        return !!limit && limit.getTime() - now <= 12 * 3600000;
      }).map(function(m){ return { nickname:m.nickname, team:m.team }; }),
    vacancies: groups.filter(function(t){ return t.members.length < TEAM_SIZE; })
      .map(function(t){ return { team:t.name, count:t.members.length }; }),
    teams: groups.map(function(t){
      return { name:t.name, members:t.members.map(function(m){
        return { id:m.id, nickname:m.nickname, pinSet:!!m.pinHash, leaveReq:!!m.leaveReq };
      }) };
    }),
    autoLeaveLog: events.filter(function(e){ return e.event === '자동탈퇴' || e.event === '그만하기탈퇴'; }).slice(-20).reverse(),
    events: events.slice(-50).reverse()
  };
}

/* ================= 인증 ================= */

function validPin_(pin) { return /^\d{4}$/.test(String(pin || '')); }
function hash_(salt, value) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
    salt + ':' + value, Utilities.Charset.UTF_8);
  return bytes.map(function(b){ return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}
function setPin_(m, pin) {
  m.salt = Utilities.getUuid();
  m.pinHash = hash_(m.salt, String(pin));
  m.pinSet = '등록';
  if (!m.pinDate) m.pinDate = nowIso_();
  saveMember_(m, ['PIN_SET', 'PIN_DATE', 'PIN_HASH', 'SALT', 'GRACE_UNTIL']);
}
function verifyPin_(m, pin) { return !!m.pinHash && hash_(m.salt, String(pin || '')) === m.pinHash; }
function checkEntryCode_(code) {
  var h = getSetting_('entryHash');
  if (!h) return false;
  var salt = getSetting_('entrySalt'), raw = String(code || '').normalize('NFKC').trim();
  var norm = getSetting_('entryNorm'), n = normCode_(raw);
  if (norm && n && hash_(salt, n) === norm) return true;
  // 띄어쓰기·괄호·대소문자만 다르게 적은 경우도 맞는 것으로 봄
  var bare = raw.replace(/[^0-9A-Za-z가-힣ㄱ-ㅎㅏ-ㅣ]/g, ''), seen = {};
  return [String(code || '').trim(), raw, raw.replace(/\s+/g, ''), bare].some(function(s) {
    return [s, s.toLowerCase(), s.toUpperCase(), s.charAt(0).toUpperCase() + s.slice(1).toLowerCase()].some(function(v) {
      if (!v || seen[v]) return false;
      seen[v] = true;
      return hash_(salt, v) === h;
    });
  });
}
/** 입장 코드 비교용: 글자와 숫자만 남기고 소문자로 */
function normCode_(code) {
  var s = String(code || '').normalize('NFKC').toLowerCase();
  return s.replace(/[^0-9a-z가-힣ㄱ-ㅎㅏ-ㅣ]/g, '') || s.trim();
}
var CODE_ERR = '입장 코드가 맞지 않아요. 카톡방 공지에 있는 최신 코드를 넣어 주세요.';
var ADMIN_ID = 'ADMIN'; // _세션 탭에서 방장 로그인을 구분하는 값
function checkAdmin_(req) {
  if (req.adminToken) {
    var s = sessionByToken_(req.adminToken);
    if (s && s.memberId === ADMIN_ID) return null;
    return { ok:false, adminAuth:true, error:'방장 비밀번호를 다시 넣어 주세요.' };
  }
  if (locked_('admin')) return err_('시도가 많아 잠시 잠겼어요. 10분 뒤 다시 해주세요.');
  var h = getSetting_('adminHash');
  if (!h || hash_(getSetting_('adminSalt'), String(req.password || '')) !== h) {
    fail_('admin');
    return err_('방장 비밀번호가 맞지 않아요.');
  }
  clearFail_('admin');
  return null;
}
function loginResult_(m) {
  var team = teamView_(m); // 읽기를 먼저 끝내고 저장은 한꺼번에 (응답이 빨라짐)
  m.score = (m.score || 0) + 1;
  m.lastActive = nowIso_();
  saveMember_(m, ['SCORE', 'LAST_ACTIVE']);
  clearFailRecord_(m);
  return { ok:true, token:newSession_(m.id), me:publicMe_(m), team:team };
}
function newSession_(memberId) {
  var token = Utilities.getUuid() + Utilities.getUuid(), h = hash_('token', token);
  var exp = new Date(Date.now() + TOKEN_DAYS * 86400000).toISOString();
  sheet_('_세션', SESSION_HEADERS).appendRow([h, memberId, exp]);
  _c.sessions = null;
  cachePut_('s_' + h, JSON.stringify([memberId, exp]), 21600);
  return token;
}
/** 계속 쓰는 사람은 로그인이 끊기지 않게 만료일을 다시 늘림 */
function renewSession_(token) {
  var s = sessionByToken_(token);
  if (!s || new Date(s.expires).getTime() - Date.now() > (TOKEN_DAYS - 60) * 86400000) return;
  var h = hash_('token', String(token)), row = sessions_().filter(function(x){ return x.tokenHash === h; })[0];
  var sh = sheet_('_세션', SESSION_HEADERS);
  if (!row || String(sh.getRange(row._row, 1).getValue()) !== h) return;
  var exp = new Date(Date.now() + TOKEN_DAYS * 86400000).toISOString();
  sh.getRange(row._row, 3).setValue(exp);
  cachePut_('s_' + h, JSON.stringify([s.memberId, exp]), 21600);
}
function sessionByToken_(token) {
  if (!token) return null;
  var h = hash_('token', String(token));
  var hit = cacheGet_('s_' + h), s;
  if (hit) { hit = JSON.parse(hit); s = { memberId:hit[0], expires:hit[1] }; }
  else {
    s = sessions_().filter(function(x){ return x.tokenHash === h; })[0];
    if (s) cachePut_('s_' + h, JSON.stringify([s.memberId, s.expires]), 21600);
  }
  return s && new Date(s.expires).getTime() > Date.now() ? s : null;
}
function memberByToken_(token) {
  var s = sessionByToken_(token);
  if (!s || s.memberId === ADMIN_ID) return null;
  var m = findMember_(s.memberId);
  return (m && m.status === '활동중') ? m : null;
}
function deleteSessions_(memberId) {
  // 다른 사람의 로그인이 잠깐이라도 사라져 보이지 않게 해당 행만 지움
  var sh = sheet_('_세션', SESSION_HEADERS);
  var mine = sessions_().filter(function(s){ return s.memberId === memberId; });
  if (!mine.length) return;
  mine.map(function(s){ return s._row; }).sort(function(a, b){ return b - a; })
    .forEach(function(row){ sh.deleteRow(row); });
  mine.forEach(function(s){ cacheDel_('s_' + s.tokenHash); });
  _c.sessions = null; // 행 번호가 밀리므로 다시 읽음
}
/* 시도 제한: 정해진 횟수(기본 5회)를 넘으면 마지막 실패부터 10분 잠금 */
function locked_(key, max) { return (Number(cacheGet_('f_' + key)) || 0) >= (max || 5); }
function fail_(key) {
  var n = (Number(cacheGet_('f_' + key)) || 0) + 1;
  cachePut_('f_' + key, String(n), 600);
  return n;
}
function clearFail_(key) { cacheDel_('f_' + key); }
/** 누가 무엇을 틀렸는지 시트에 남김. 입장에 성공하면 횟수를 지움 */
function recordFail_(m, kind) {
  var code = kind === '입장 코드';
  if (code) m.codeFail++; else m.pinFail++;
  m.lastFail = kstNow_(); m.failKind = kind;
  saveMember_(m, [code ? 'CODE_FAIL' : 'PIN_FAIL', 'LAST_FAIL', 'FAIL_KIND']);
  var n = code ? m.codeFail : m.pinFail;
  if (n % 5 === 0) logEvent_(m.nickname, m.team, '입장막힘', kind + ' ' + n + '번 틀림');
}
function clearFailRecord_(m) {
  if (!m.codeFail && !m.pinFail) return;
  m.codeFail = 0; m.pinFail = 0;
  saveMember_(m, ['CODE_FAIL', 'PIN_FAIL']);
}
function kstNow_() { return Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss'); }

/* ================= 시트에서 직접 관리 ================= */

/** 관리용 탭 만들기 (편집기에서 1회 실행, 다시 실행해도 안전) */
function setupAdminSheet() {
  resetCache_();
  _c.checkHeaders = true;
  sheet_('팀원기록', MEMBER_HEADERS);
  _c.checkHeaders = false;
  var ss = ss_();

  var a = ss.getSheetByName(ADMIN_TAB) || ss.insertSheet(ADMIN_TAB, 0);
  a.getRange('A1:C1').setValues([['항목', '값 ✏️', '설명']]);
  a.getRange('A2:A4').setValues([['입장 코드'], ['하루 초기화 시간'], ['입장 코드가 들어간 링크']]);
  a.getRange('C2:C4').setValues([['바꾸면 바로 적용됩니다. 비어 있으면 지금 코드를 그대로 씁니다.'],
    ['0~23 숫자 (새벽 4시 = 4)'], ['누르면 입장 코드가 자동으로 채워집니다. 우리 방에만 올려 주세요.']]);
  a.getRange('B2').setNumberFormat('@');
  a.getRange('B3').setNumberFormat('0').setValue(resetHour_());
  a.getRange('B4').setFormula('=IF(B2="","(입장 코드를 넣으면 나와요)","' + SITE_URL + '#code="&ENCODEURL(B2))');
  a.getRange('B2:B3').setBackground('#fff6cc');
  a.setColumnWidth(1, 170); a.setColumnWidth(2, 330); a.setColumnWidth(3, 420);
  headerStyle_(a, 3);

  var firstTime = !ss.getSheetByName(PIN_TAB);
  var p = ss.getSheetByName(PIN_TAB) || ss.insertSheet(PIN_TAB, 1);
  p.getRange(1, 1, 1, PIN_TAB_HEADERS.length).setValues([PIN_TAB_HEADERS]);
  p.getRange(2, P.NEW_PIN, p.getMaxRows() - 1, 1).setNumberFormat('@').setBackground('#fff6cc').setHorizontalAlignment('center');
  p.getRange(2, P.LAST_FAIL, p.getMaxRows() - 1, 1).setNumberFormat('mm-dd hh:mm');
  [60, 120, 70, 100, 100, 100, 90, 120, 190, 330].forEach(function(w, i){ p.setColumnWidth(i + 1, w); });
  p.getRange(1, P.NEW_PIN).setNote('숫자 4자리를 넣으면 그 사람 비밀번호가 바로 바뀝니다.\n"초기화"라고 넣으면 본인이 새로 만들 수 있습니다.');
  p.hideColumns(P.ID, 2);
  p.setFrozenColumns(P.NICK);
  headerStyle_(p, PIN_TAB_HEADERS.length);
  var area = p.getRange('D2:E');
  p.setConditionalFormatRules([
    SpreadsheetApp.newConditionalFormatRule().whenNumberGreaterThan(0).setBackground('#fde0dc').setBold(true).setRanges([area]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('미등록').setFontColor('#b06000').setRanges([p.getRange('C2:C')]).build()
  ]);

  var x = ss.getSheetByName(ERROR_TAB) || ss.insertSheet(ERROR_TAB, 2);
  x.getRange('A1:G1').setValues([['닉네임', '틀린 것', '입장코드 틀림', '비밀번호 틀림', '마지막 오류', '등록', '팀']]);
  x.getRange('A2').setFormula('=IFERROR(SORT(FILTER({팀원기록!B2:B,팀원기록!V2:V,팀원기록!S2:S,팀원기록!T2:T,팀원기록!U2:U,팀원기록!D2:D,팀원기록!A2:A},' +
    '팀원기록!F2:F="활동중",팀원기록!S2:S+팀원기록!T2:T>0),5,FALSE),"지금 막힌 사람이 없어요")');
  x.getRange('E2:E').setNumberFormat('mm-dd hh:mm');
  [130, 100, 110, 110, 110, 80, 380].forEach(function(w, i){ x.setColumnWidth(i + 1, w); });
  headerStyle_(x, 7);

  // 예전 방식으로 남아 있던 실패 횟수 옮기기
  if (firstTime) activeMembers_().forEach(function(m) {
    var n = Number(getSetting_('fail_pin_' + m.id)) || 0;
    if (!n || m.pinHash || m.codeFail) return;
    m.codeFail = n; m.failKind = '입장 코드'; m.lastFail = '';
    saveMember_(m, ['CODE_FAIL', 'FAIL_KIND']);
  });
  syncPinTab_();
  Logger.log('관리용 탭 준비 완료');
}
function headerStyle_(sh, n) {
  sh.setFrozenRows(1);
  sh.getRange(1, 1, 1, n).setFontWeight('bold').setBackground('#0b5d2a').setFontColor('#ffffff').setHorizontalAlignment('center');
}

/** '사용자비번' 탭의 명단을 현재 팀원과 맞춤 (새 팀원 추가, 빠진 팀원 정리) */
function syncPinTab_() {
  var sh = ss_().getSheetByName(PIN_TAB);
  if (!sh) return;
  var active = {}, have = {};
  activeMembers_().forEach(function(m){ active[m.id] = m; });
  var rows = sh.getDataRange().getValues();
  for (var i = rows.length - 1; i >= 1; i--) {
    var id = String(rows[i][P.ID - 1] || '');
    if (!active[id] || have[id]) { sh.deleteRow(i + 1); continue; }
    have[id] = true;
    if (rows[i][P.ROOM - 1] !== roomOf_(active[id].team)) sh.getRange(i + 1, P.ROOM).setValue(roomOf_(active[id].team));
  }
  var add = activeMembers_().filter(function(m){ return !have[m.id]; });
  if (!add.length) return;
  var at = sh.getLastRow() + 1;
  if (at + add.length > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), at + add.length - sh.getMaxRows());
  sh.getRange(at, 1, add.length, P.ROW).setValues(add.map(function(m, i){ return pinTabRow_(m.id, roomOf_(m.team), at + i); }));
}
/** 회원ID만 고정하고 나머지는 '팀원기록'을 그대로 비춰 줌 */
function pinTabRow_(id, room, r) {
  var look = function(col){ return '=IFERROR(INDEX(팀원기록!' + col + ':' + col + ',$L' + r + ')&"")'; };
  var num = function(col){ return '=IFERROR(IF(INDEX(팀원기록!' + col + ':' + col + ',$L' + r + ')>0,INDEX(팀원기록!' + col + ':' + col + ',$L' + r + '),""),"")'; };
  return [room, look('B'), look('D'), num('S'), num('T'), num('U'), look('V'), '', '', look('A'), id, '=MATCH($K' + r + ',팀원기록!H:H,0)'];
}
function clearPinTab_(id) {
  try {
    var sh = ss_().getSheetByName(PIN_TAB);
    if (!sh) return;
    var rows = sh.getDataRange().getValues();
    for (var i = 1; i < rows.length; i++) if (String(rows[i][P.ID - 1]) === id) {
      sh.getRange(i + 1, P.NEW_PIN, 1, 2).setValues([['', '초기화됨 ' + kstNow_().slice(5, 16)]]);
      return;
    }
  } catch (e) {}
}
function showInAdminTab_(row, value) {
  try { var sh = ss_().getSheetByName(ADMIN_TAB); if (sh) sh.getRange(row, 2).setValue(value); } catch (e) {}
}

/** 시트에서 칸을 고치면 자동 실행 */
function onEdit(e) {
  if (!e || !e.range) return;
  _c = { ss:e.source };
  var sh = e.range.getSheet(), name = sh.getName();
  if (name === '팀원기록') { cacheDel_('people'); return; }
  if (name !== PIN_TAB && name !== ADMIN_TAB) return;
  var lock = LockService.getScriptLock(), got = lock.tryLock(15000);
  try {
    if (name === ADMIN_TAB) editAdminTab_(sh, e.range); else editPinTab_(sh, e.range);
  } finally {
    SpreadsheetApp.flush();
    if (_c.peopleDirty) cacheDel_('people');
    if (got) lock.releaseLock();
  }
}
function editPinTab_(sh, range) {
  var from = Math.max(2, range.getRow()), to = Math.min(range.getLastRow(), sh.getLastRow());
  for (var r = from; r <= to; r++) {
    var row = sh.getRange(r, 1, 1, P.ROW).getValues()[0], id = String(row[P.ID - 1] || '');
    var m = id && findMember_(id);
    if (!m || m.status !== '활동중') continue;
    if (range.getColumn() > P.NEW_PIN || range.getLastColumn() < P.NEW_PIN) { // 다른 칸을 잘못 고치면 원래대로
      var back = pinTabRow_(id, roomOf_(m.team), r);
      back[P.NEW_PIN - 1] = row[P.NEW_PIN - 1]; back[P.RESULT - 1] = '노란 칸만 고칠 수 있어요';
      sh.getRange(r, 1, 1, P.ROW).setValues([back]);
      continue;
    }
    var text = String(row[P.NEW_PIN - 1] == null ? '' : row[P.NEW_PIN - 1]).normalize('NFKC').trim(), at = kstNow_().slice(5, 16);
    if (!text) sh.getRange(r, P.RESULT).setValue('');
    else if (text === '초기화') {
      changePin_(m, '');
      sh.getRange(r, P.NEW_PIN, 1, 2).setValues([['', '초기화됨 ' + at]]);
    } else if (validPin_(text)) {
      changePin_(m, text);
      sh.getRange(r, P.RESULT).setValue('적용됨 ' + at);
    } else sh.getRange(r, P.RESULT).setValue('숫자 4자리 또는 초기화');
  }
}
/** 방장이 비밀번호를 정해 주거나(4자리) 비움(''). 이전 로그인은 모두 풀림 */
function changePin_(m, pin) {
  m.salt = pin ? Utilities.getUuid() : '';
  m.pinHash = pin ? hash_(m.salt, pin) : '';
  m.pinSet = pin ? '등록' : '미등록';
  m.pinDate = pin ? nowIso_() : '';
  if (pin) m.graceUntil = new Date(Date.now() + SEED_GRACE_DAYS * 86400000).toISOString();
  saveMember_(m, ['PIN_HASH', 'SALT', 'PIN_SET', 'PIN_DATE', 'GRACE_UNTIL']);
  clearFail_('pin_' + m.id); clearFail_('code_' + m.id);
  clearFailRecord_(m);
  deleteSessions_(m.id);
  logEvent_(m.nickname, m.team, pin ? '비밀번호지정' : '비밀번호초기화', '방장(시트)');
}
function editAdminTab_(sh, range) {
  var has = function(r){ return range.getColumn() <= 2 && range.getLastColumn() >= 2 && range.getRow() <= r && range.getLastRow() >= r; };
  var at = kstNow_().slice(5, 16);
  if (has(2)) {
    var code = String(sh.getRange(2, 2).getValue() || '').trim();
    if (code) {
      var salt = Utilities.getUuid();
      setSetting_('entrySalt', salt);
      setSetting_('entryHash', hash_(salt, code));
      setSetting_('entryNorm', hash_(salt, normCode_(code)));
      logEvent_('방장', '', '입장코드설정', '시트');
    }
    sh.getRange(2, 3).setValue(code ? '적용됨 ' + at : '비어 있으면 지금 코드를 그대로 씁니다.');
  }
  if (has(3)) {
    var h = String(sh.getRange(3, 2).getValue()).trim(), ok = /^\d{1,2}$/.test(h) && Number(h) <= 23;
    if (ok) { setSetting_('resetHour', String(Number(h))); logEvent_('방장', '', '초기화시간설정', Number(h) + '시 (시트)'); }
    sh.getRange(3, 3).setValue(ok ? '적용됨 ' + at : '0~23 숫자로 넣어 주세요.');
  }
}
/** 팀 이름에서 방 찾기 (index.html의 roomOf와 같은 규칙) */
var ROOM_FIX = [['올팜 07팀(소다', '01'], ['올팜 02팀(올팜칭구', '02'], ['올팜 03팀(Yemin', 'C']];
function roomOf_(team) {
  for (var i = 0; i < ROOM_FIX.length; i++) if (team.indexOf(ROOM_FIX[i][0]) === 0) return ROOM_FIX[i][1] + (i < 2 ? '번방' : '방');
  var out = team.replace(/\([^)]*\)/g, ' ( ').replace(/올팜/g, ' ');
  var m = out.match(/0?([12])\s*번방/) || out.match(/\(\s*0([12])\s*\+/);
  if (m) return '0' + m[1] + '번방';
  m = out.match(/(?:^|[^A-Za-z])([AVKSC])(?![A-Za-z])/i);
  return m ? m[1].toUpperCase() + '방' : '기타';
}

/* ================= 링크 검증 ================= */

/** 붙여 넣은 글에서 올팜 링크만 꺼냄 (한글·설명 글은 버림) */
function extractLink_(text) {
  var s = String(text || '').trim();
  var m = s.match(/(alwayzshop\.page\.link|go-alwayz\.ilevit\.com|link\.prod\.ilevit\.com)(\/[A-Za-z0-9\-._~%\/?=&+#:]+)/i);
  if (!m) return s;
  var path = m[2].replace(/[.,:]+$/, '');
  try { if (/[ㄱ-힝]/.test(decodeURIComponent(path))) path = path.split(/[?#]/)[0]; } catch (e) { path = path.split(/[?#]/)[0]; }
  return 'https://' + m[1].toLowerCase() + path;
}
function validateLink_(link) {
  if (!link || /\s/.test(link)) return '비료 링크를 붙여넣어 주세요.';
  var decoded = link;
  try { decoded = decodeURIComponent(link); } catch (e) { return '링크 형식이 맞지 않아요.'; }
  if (/[ㄱ-힝]/.test(link) || /[ㄱ-힝]/.test(decoded))
    return '한글 없이 링크만 붙여넣어 주세요.';
  var m = link.match(/^https:\/\/([^\/]+)\/.+/);
  if (!m || ALLOWED_HOSTS.indexOf(m[1].toLowerCase()) < 0)
    return '올팜 비료 링크가 아니에요. 링크를 다시 확인하고, 계속 안 되면 방장에게 문의해 주세요.';
  if (!/^[A-Za-z0-9\-._~%\/?=&+#:]+$/.test(link)) return '링크 형식이 맞지 않아요.';
  return null;
}

/* ================= 시트 접근 (실행 단위 캐시) ================= */

var _c = {};
function resetCache_() { _c = {}; }
function ss_() { return _c.ss || (_c.ss = SpreadsheetApp.openById(SPREADSHEET_ID)); }
function cacheGet_(key) { try { return CacheService.getScriptCache().get(key); } catch (e) { return null; } }
function cachePut_(key, value, sec) { try { CacheService.getScriptCache().put(key, value, sec); } catch (e) {} }
function cacheDel_(key) { try { CacheService.getScriptCache().remove(key); } catch (e) {} }
function sheet_(name, headers) {
  _c.sheets = _c.sheets || {};
  if (_c.sheets[name]) return _c.sheets[name];
  var ss = ss_(), sh = ss.getSheetByName(name);
  if (sh && !_c.checkHeaders) { _c.sheets[name] = sh; return sh; } // 머리글 점검은 setup에서만
  sh = sh || ss.insertSheet(name);
  var first = sh.getLastRow() >= 1
    ? sh.getRange(1, 1, 1, Math.max(headers.length, sh.getLastColumn())).getValues()[0] : [];
  if (first[0] !== headers[0] || first.length < headers.length || !first[headers.length - 1])
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
  _c.sheets[name] = sh;
  return sh;
}
function readRows_(name, headers) {
  return sheet_(name, headers).getDataRange().getValues().slice(1).map(function(r) {
    while (r.length < headers.length) r.push('');
    return r;
  });
}
function toIso_(v) {
  if (!v) return '';
  if (v instanceof Date) return v.toISOString();
  return String(v);
}
/** 시트가 날짜로 바꿔 저장한 값도 한국 날짜(yyyy-MM-dd)로 읽기 */
function dateStr_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'Asia/Seoul', 'yyyy-MM-dd');
  return String(v || '').slice(0, 10);
}
function nowIso_() { return new Date().toISOString(); }
/** 하루가 바뀌는 시각 (0~23시, 기본 새벽 4시) */
function resetHour_() {
  var v = getSetting_('resetHour');
  var n = Number(v);
  return v !== '' && n >= 0 && n <= 23 ? Math.floor(n) : DEFAULT_RESET_HOUR;
}
function todayStr_() {
  return Utilities.formatDate(new Date(Date.now() - resetHour_() * 3600000), 'Asia/Seoul', 'yyyy-MM-dd');
}

function members_() {
  if (!_c.members) {
    _c.members = readRows_('팀원기록', MEMBER_HEADERS)
      .map(function(r, i) {
        return {
          _row: i + 2, team:String(r[0] || ''), nickname:String(r[1] || ''),
          link:String(r[2] || ''), pinSet:String(r[3] || ''), pinDate:toIso_(r[4]),
          status:String(r[5] || ''), note:String(r[6] || ''), id:String(r[7] || ''),
          pinHash:String(r[8] || ''), salt:String(r[9] || ''), lastCheck:toIso_(r[10]),
          joined:toIso_(r[11]), leaveCount:Number(r[12]) || 0,
          teamChanged:String(r[13] || ''), score:Number(r[14]) || 0,
          lastActive:toIso_(r[15]), graceUntil:toIso_(r[16]), leaveReq:String(r[17] || ''),
          codeFail:Number(r[18]) || 0, pinFail:Number(r[19]) || 0, lastFail:r[20] || '', failKind:String(r[21] || '')
        };
      })
      .filter(function(m){ return m.nickname; });
  }
  return _c.members;
}
function memberRow_(m) {
  return [m.team, m.nickname, m.link, m.pinSet, m.pinDate, m.status, m.note, m.id,
    m.pinHash, m.salt, m.lastCheck, m.joined, m.leaveCount, m.teamChanged,
    m.score, m.lastActive, m.graceUntil, m.leaveReq,
    m.codeFail || '', m.pinFail || '', m.lastFail || '', m.failKind || ''];
}
/** 바뀐 칸만 저장 (동시에 저장해도 서로의 기록을 덮어쓰지 않게) */
function saveMember_(m, cols) {
  var sh = sheet_('팀원기록', MEMBER_HEADERS), row = memberRow_(m);
  if (cols.some(function(c){ return c === 'TEAM' || c === 'STATUS' || c === 'PIN_HASH'; })) _c.peopleDirty = true;
  var nums = cols.map(function(c){ return M[c]; }).sort(function(a, b){ return a - b; });
  for (var i = 0; i < nums.length; ) { // 붙어 있는 칸은 한 번에 저장
    var j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
    sh.getRange(m._row, nums[i], 1, j - i + 1).setValues([row.slice(nums[i] - 1, nums[j])]);
    i = j + 1;
  }
}
function appendMember_(m) {
  var sh = sheet_('팀원기록', MEMBER_HEADERS);
  sh.appendRow(memberRow_(m));
  m._row = sh.getLastRow();
  members_().push(m);
  _c.peopleDirty = true;
}
function activeMembers_() {
  return members_().filter(function(m){ return m.status === '활동중' && m.id; });
}
function findMember_(id) {
  return members_().filter(function(m){ return m.id === id; })[0] || null;
}
/** 마지막 접속만 기록 (10분에 한 번, 다른 칸은 건드리지 않음) */
function touch_(m) {
  if (m.lastActive && Date.now() - new Date(m.lastActive).getTime() < 10 * 60000) return;
  m.lastActive = nowIso_();
  sheet_('팀원기록', MEMBER_HEADERS).getRange(m._row, M.LAST_ACTIVE).setValue(m.lastActive);
}
function teamGroups_() {
  var map = {}, order = [];
  activeMembers_().forEach(function(m) {
    if (!map[m.team]) { map[m.team] = { name:m.team, members:[] }; order.push(map[m.team]); }
    map[m.team].members.push(m);
  });
  return order;
}
function teamScore_(t) {
  return t.members.reduce(function(s, m){ return s + (m.score || 0); }, 0);
}

function waiting_() {
  if (!_c.waiting) {
    _c.waiting = readRows_('대기목록', WAIT_HEADERS)
      .map(function(r, i) {
        return {
          _row: i + 2, appliedAt:toIso_(r[0]), nickname:String(r[1] || ''),
          link:String(r[2] || ''), status:String(r[3] || ''), note:String(r[4] || ''),
          id:String(r[5] || ''), pinHash:String(r[6] || ''), salt:String(r[7] || ''),
          leaveCount:Number(r[8]) || 0
        };
      })
      .filter(function(w){ return w.nickname; });
  }
  return _c.waiting;
}
function waitingRow_(w) {
  return [w.appliedAt, w.nickname, w.link, w.status, w.note, w.id, w.pinHash, w.salt, w.leaveCount];
}
function appendWaiting_(w) {
  var sh = sheet_('대기목록', WAIT_HEADERS);
  sh.appendRow(waitingRow_(w));
  w._row = sh.getLastRow();
  waiting_().push(w);
}
function saveWaiting_(w) {
  sheet_('대기목록', WAIT_HEADERS)
    .getRange(w._row, 1, 1, WAIT_HEADERS.length).setValues([waitingRow_(w)]);
}
function removeWaiting_(w) {
  sheet_('대기목록', WAIT_HEADERS).deleteRow(w._row);
  _c.waiting = null; // 행 번호가 밀리므로 다시 읽음
}
function waitingNumber_(id) {
  var list = waiting_();
  for (var i = 0; i < list.length; i++) if (list[i].id === id) return i + 1;
  return 0;
}

function checks_() {
  if (!_c.checks) {
    _c.checks = readRows_('_체크기록', CHECK_HEADERS).map(function(r) {
      return { date:dateStr_(r[0]), actor:String(r[1] || ''),
               target:String(r[2] || ''), at:toIso_(r[3]) };
    });
  }
  return _c.checks;
}
function pruneChecks_() {
  var all = checks_();
  if (all.length < 3000) return;
  var cutoff = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  // 오래된 기록은 맨 위부터 쌓여 있으므로 앞부분만 지움 (새로 추가되는 기록과 겹치지 않게)
  var old = 0;
  while (old < all.length && all[old].date < cutoff) old++;
  if (old) sheet_('_체크기록', CHECK_HEADERS).deleteRows(2, old);
  _c.checks = all.slice(old);
}
function sessions_() {
  if (!_c.sessions) {
    _c.sessions = readRows_('_세션', SESSION_HEADERS).map(function(r, i) {
      return { _row:i + 2, tokenHash:String(r[0] || ''), memberId:String(r[1] || ''), expires:toIso_(r[2]) };
    }).filter(function(s){ return s.tokenHash; });
  }
  return _c.sessions;
}
function events_() {
  return readRows_('이벤트기록', EVENT_HEADERS).map(function(r) {
    return { at:toIso_(r[0]), nickname:String(r[1] || ''), team:String(r[2] || ''),
             event:String(r[3] || ''), detail:String(r[4] || '') };
  }).filter(function(e){ return e.event; });
}
/* ================= 텔레그램 알림 ================= */
/* 토큰은 코드에 적지 않고 방장 화면에서 연결하면 스크립트 속성에만 저장됨 */

// 알림을 보낼 기록: [제목, 소리 여부]
var NOTICES = {
  '신규신청':['🌱 신규 신청', true], '매칭':['🤝 팀 매칭', false], '비밀번호등록':['✅ 첫 등록', false],
  '그만하기요청':['⏳ 올팜그만하기 요청', true], '그만하기탈퇴':['👋 그만하기 완료', false], '자동탈퇴':['📴 3일 미체크 자동 탈퇴', false],
  '팀합치기':['🔀 팀 합치기', false], '입장막힘':['🔐 입장에 막힌 사람', true], '미방문알림':['🔔 미방문 알림', true]
};
function tgCall_(token, method, payload) {
  try {
    var r = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/' + method,
      { method:'post', contentType:'application/json', payload:JSON.stringify(payload), muteHttpExceptions:true });
    return JSON.parse(r.getContentText());
  } catch (e) { return { ok:false, description:'연결 실패' }; } // 주소에 토큰이 있어 오류 내용은 남기지 않음
}
function tgSend_(token, chat, html, silent) {
  return tgCall_(token, 'sendMessage', { chat_id:chat, text:html, parse_mode:'HTML', disable_notification:!!silent, disable_web_page_preview:true });
}
function tgEsc_(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function telegramState_() {
  var p = PropertiesService.getScriptProperties().getProperties();
  return { on:!!p.TG_TOKEN, bot:p.TG_BOT || '', name:p.TG_NAME || '', error:p.TG_ERR || '' };
}
/** 아직 알리지 않은 기록을 모아 한 번에 보냄 */
function flushNotices_() {
  var props = PropertiesService.getScriptProperties(), p = props.getProperties();
  if (!p.TG_TOKEN || !p.TG_CHAT) return;
  var lock = LockService.getUserLock(); // 같은 알림이 두 번 가지 않게 (로그인 등 다른 작업과는 무관)
  if (!lock.tryLock(5000)) return;
  try {
    var from = Number(props.getProperty('TG_ROW')) || 0;
    var sh = sheet_('이벤트기록', EVENT_HEADERS), last = sh.getLastRow();
    if (!from || from > last) { props.setProperty('TG_ROW', String(last)); return; }
    if (last === from) return;
    from = Math.max(from, last - 60);
    var loud = false, list = sh.getRange(from + 1, 1, last - from, 5).getValues().filter(function(r){ return NOTICES[r[3]]; })
      .map(function(r) { loud = loud || NOTICES[r[3]][1]; return noticeText_(r); });
    var text = '', ok = true, send = function(){ if (text) { var r = tgSend_(p.TG_TOKEN, p.TG_CHAT, text, !loud); ok = ok && r.ok; text = ''; } };
    list.forEach(function(t) { if (text.length + t.length > 3500) send(); text += (text ? '\n\n' : '') + t; });
    send();
    props.setProperties(ok ? { TG_ROW:String(last), TG_ERR:'' } : { TG_ERR:'알림을 보내지 못했어요. 봇을 차단했는지 확인해 주세요.' });
  } finally { lock.releaseLock(); }
}
function noticeText_(r) {
  var event = String(r[3]), detail = String(r[4] || ''), team = String(r[2] || '');
  var where = team ? roomOf_(team) + ' · ' + team.replace(/\(.*$/, '').trim() : '';
  var s = '<b>' + NOTICES[event][0] + '</b>\n';
  if (event === '미방문알림') {
    var d = detail.split(' | ');
    return s + tgEsc_(d[0]) + '\n' + tgEsc_(d[1] || '') + '\n알린 사람: ' + tgEsc_(r[1]) + (where ? ' (' + tgEsc_(where) + ')' : '') +
      (d[2] ? '\n💬 ' + tgEsc_(d[2]) : '');
  }
  s += '닉네임: ' + tgEsc_(r[1]) + (where ? '\n팀: ' + tgEsc_(where) : '');
  if (event === '그만하기요청') s += '\n12시간 뒤 자동으로 빠져요. 되돌리려면 방장 화면에서 [복구]';
  else if (detail && event !== '비밀번호등록') s += '\n' + tgEsc_(detail);
  return s;
}
/** 오늘(초기화 시각 기준)부터 n일 전 날짜 */
function dayBefore_(n) {
  return Utilities.formatDate(new Date(Date.now() - resetHour_() * 3600000 - n * 86400000), 'Asia/Seoul', 'yyyy-MM-dd');
}

function logEvent_(nickname, team, event, detail) {
  if (NOTICES[event]) _c.notify = true;
  sheet_('이벤트기록', EVENT_HEADERS).appendRow([nowIso_(), nickname, team, event, detail || '']);
}

function settings_() {
  if (!_c.settings) {
    var cached = cacheGet_('settings');
    if (cached) return (_c.settings = JSON.parse(cached));
    _c.settings = {};
    readRows_('_설정', SETTING_HEADERS).forEach(function(r, i) {
      if (r[0]) _c.settings[String(r[0])] = { value:String(r[1] == null ? '' : r[1]), row:i + 2 };
    });
    cachePut_('settings', JSON.stringify(_c.settings), 60);
  }
  return _c.settings;
}
function getSetting_(key) {
  var s = settings_()[key];
  return s ? s.value : '';
}
function setSetting_(key, value) {
  cacheDel_('settings');
  if (!_c.settingsFresh) { _c.settings = null; _c.settingsFresh = true; } // 저장 전에는 시트에서 새로 읽음
  var all = settings_();
  var sh = sheet_('_설정', SETTING_HEADERS);
  if (all[key]) {
    sh.getRange(all[key].row, 2).setValue(value);
    all[key].value = value;
  } else {
    sh.appendRow([key, value]);
    all[key] = { value:value, row:sh.getLastRow() };
  }
  SpreadsheetApp.flush();
  cacheDel_('settings');
}

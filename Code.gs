/**
 * 올팜팀자동매칭 - Google Apps Script 서버
 * 구조: GitHub Pages(화면) -> 이 웹앱(JSON API) -> Google Sheets(DB)
 *
 * 배포: 확장 프로그램 > Apps Script 에 이 파일 전체 붙여넣기
 *       배포 > 새 배포 > 웹 앱 / 실행: 나 / 액세스: 모든 사용자
 *       발급된 웹앱 URL을 index.html 의 CONFIG.API_URL 에 입력
 * 최초 1회: setup() 실행 (탭/헤더 생성 + 시트에 이미 있는 팀원 행 활성화)
 * 자동 탈퇴: installTrigger() 실행 (1시간마다 autoLeaveCheck)
 * 초기 데이터는 코드에 없음. '팀원기록' 탭의 팀/닉네임/비료링크 행을 읽어 활성화한다.
 */

var SPREADSHEET_ID = '1WVaPDX-QO3Fgona3ojDKNuhY5kbkLu-WGTKZW8Q4Oss';
var DEFAULT_ADMIN_PASSWORD = '000057'; // 최초 setup 시 해시로 저장됨. 방장 화면에서 변경 권장
var TEAM_SIZE = 4;
var AUTO_LEAVE_HOURS = 48;
var SEED_GRACE_DAYS = 7;      // 기존 멤버 첫 체크 유예
var TOKEN_DAYS = 180;
var REJOIN_APPROVAL_LIMIT = 3;
var QR_LINK = 'https://go-alwayz.ilevit.com/AXi1/avrj8pt';
var ALLOWED_HOSTS = ['alwayzshop.page.link', 'go-alwayz.ilevit.com'];

// 팀원기록 컬럼 (1-based)
var M = { TEAM:1, NICK:2, LINK:3, PIN_SET:4, PIN_DATE:5, STATUS:6, NOTE:7,
          ID:8, PIN_HASH:9, SALT:10, LAST_CHECK:11, JOINED:12, LEAVE_COUNT:13,
          TEAM_CHANGED:14, SCORE:15, LAST_ACTIVE:16, GRACE_UNTIL:17, LEAVE_REQ:18 };
var MEMBER_HEADERS = ['팀','닉네임','비료링크','비밀번호등록','비밀번호첫등록일','상태','비고',
  '회원ID','핀해시','솔트','마지막체크','가입일','탈퇴횟수','팀변경팝업','활동점수','마지막접속','유예종료','그만하기요청'];
var WAIT_HEADERS = ['신청일시','닉네임','비료링크','상태','비고','회원ID','핀해시','솔트','탈퇴횟수'];
var EVENT_HEADERS = ['일시','닉네임','팀','이벤트','내용'];
var CHECK_HEADERS = ['날짜','누른회원ID','대상회원ID','일시'];
var SESSION_HEADERS = ['토큰해시','회원ID','만료일'];
var SETTING_HEADERS = ['키','값'];

/* ================= 진입점 ================= */

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    resetCache_();
    var req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var fn = ACTIONS[req.action];
    if (!fn) return json_({ ok:false, error:'알 수 없는 요청입니다.' });
    autoLeave_(); // 요청 처리 전 48시간 규칙 적용 (유예 기간 내 멤버는 제외됨)
    return json_(fn(req));
  } catch (err) {
    return json_({ ok:false, error:String((err && err.message) || err) });
  } finally {
    lock.releaseLock();
  }
}
function doGet() { return json_({ ok:true, service:'올팜팀자동매칭' }); }
function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
function err_(msg) { return { ok:false, error:msg }; }

/* ================= 액션 ================= */

var ACTIONS = {
  listPeople: function() {
    return { ok:true, people: activeMembers_().map(function(m){
      return { id:m.id, nickname:m.nickname, team:m.team, pinSet:!!m.pinHash };
    }) };
  },
  claimPin: function(req) {          // 처음 비밀번호 만들기 (입장 코드 필요)
    var m = findMember_(req.memberId);
    if (!m || m.status !== '활동중') return err_('팀원을 찾을 수 없어요.');
    if (m.pinHash) return err_('이미 비밀번호가 있어요. 비밀번호를 입력해 주세요.');
    if (locked_('pin_' + m.id)) return err_('시도가 많아 잠시 잠겼어요. 10분 뒤 다시 해주세요.');
    if (!checkEntryCode_(req.entryCode)) { fail_('pin_' + m.id); return err_('입장 코드가 맞지 않아요.'); }
    if (!validPin_(req.pin)) return err_('비밀번호는 숫자 4자리예요.');
    clearFail_('pin_' + m.id);
    setPin_(m, req.pin);
    logEvent_(m.nickname, m.team, '비밀번호등록', '첫 등록');
    return loginResult_(m);
  },
  loginPin: function(req) {
    var m = findMember_(req.memberId);
    if (!m || m.status !== '활동중') return err_('팀원을 찾을 수 없어요.');
    if (!m.pinHash) return err_('먼저 비밀번호를 만들어 주세요.');
    if (locked_('pin_' + m.id)) return err_('시도가 많아 잠시 잠겼어요. 10분 뒤 다시 해주세요.');
    if (!verifyPin_(m, req.pin)) { fail_('pin_' + m.id); return err_('비밀번호가 맞지 않아요.'); }
    clearFail_('pin_' + m.id);
    return loginResult_(m);
  },
  me: function(req) {                // 토큰 자동 로그인 + 내 팀 정보
    var m = memberByToken_(req.token);
    if (!m) return err_('다시 로그인해 주세요.');
    touch_(m);
    return { ok:true, me:publicMe_(m), team:teamView_(m) };
  },
  check: function(req) {             // 팀원 링크 눌렀어요
    var m = memberByToken_(req.token);
    if (!m) return err_('다시 로그인해 주세요.');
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
    saveMember_(m);
    return { ok:true };
  },
  ackTeamChanged: function(req) {
    var m = memberByToken_(req.token);
    if (!m) return err_('다시 로그인해 주세요.');
    m.teamChanged = '';
    saveMember_(m);
    return { ok:true };
  },
  requestLeave: function(req) {
    var m = memberByToken_(req.token);
    if (!m) return err_('다시 로그인해 주세요.');
    m.leaveReq = 'Y';
    saveMember_(m);
    logEvent_(m.nickname, m.team, '그만하기요청', '');
    return { ok:true };
  },
  register: function(req) {          // 신규 신청 -> 즉시 자동 매칭 시도
    var nick = String(req.nickname || '').trim();
    var link = String(req.link || '').trim();
    if (!nick || nick.length > 30) return err_('닉네임을 입력해 주세요.');
    if (!validPin_(req.pin)) return err_('비밀번호는 숫자 4자리예요.');
    var linkErr = validateLink_(link);
    if (linkErr) return err_(linkErr);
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
    return { ok:true, data:adminData_() };
  },
  adminData: function(req) {
    var e = checkAdmin_(req); if (e) return e;
    return { ok:true, data:adminData_() };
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
    saveMember_(m);
    deleteSessions_(m.id);
    clearFail_('pin_' + m.id);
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
  adminSetEntryCode: function(req) {
    var e = checkAdmin_(req); if (e) return e;
    var code = String(req.entryCode || '').trim();
    if (!code) return err_('입장 코드를 입력해 주세요.');
    var salt = Utilities.getUuid();
    setSetting_('entrySalt', salt);
    setSetting_('entryHash', hash_(salt, code));
    logEvent_('방장', '', '입장코드설정', '');
    return { ok:true, data:adminData_() };
  },
  adminChangePassword: function(req) {
    var e = checkAdmin_(req); if (e) return e;
    var pw = String(req.newPassword || '');
    if (pw.length < 4) return err_('비밀번호는 4자 이상으로 해주세요.');
    var salt = Utilities.getUuid();
    setSetting_('adminSalt', salt);
    setSetting_('adminHash', hash_(salt, pw));
    logEvent_('방장', '', '방장비밀번호변경', '');
    return { ok:true };
  }
};

/* ================= 초기 세팅 / 트리거 ================= */

/** 최초 1회 실행: 탭/헤더 생성 + 시트에 이미 있는 팀원 행 활성화 (멱등) */
function setup() {
  resetCache_();
  var sheet = sheet_('팀원기록', MEMBER_HEADERS);
  sheet_('대기목록', WAIT_HEADERS);
  sheet_('이벤트기록', EVENT_HEADERS);
  sheet_('_체크기록', CHECK_HEADERS);
  sheet_('_세션', SESSION_HEADERS);
  sheet_('_설정', SETTING_HEADERS);
  if (!getSetting_('adminHash')) {
    var salt = Utilities.getUuid();
    setSetting_('adminSalt', salt);
    setSetting_('adminHash', hash_(salt, DEFAULT_ADMIN_PASSWORD));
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

/** 1시간마다 자동 탈퇴 검사 트리거 설치 (최초 1회) */
function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'autoLeaveCheck') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('autoLeaveCheck').timeBased().everyHours(1).create();
  Logger.log('트리거 설치 완료');
}
function autoLeaveCheck() {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { resetCache_(); autoLeave_(); } finally { lock.releaseLock(); }
}

/* ================= 핵심 규칙 ================= */

/** 48시간 미체크 자동 탈퇴 (기존 멤버는 유예 종료 전까지 제외) */
function autoLeave_() {
  var now = Date.now(), removed = false;
  activeMembers_().slice().forEach(function(m) {
    if (now > deadline_(m).getTime()) { removeMember_(m, '자동탈퇴'); removed = true; }
  });
  if (removed) rebalance_();
  pruneChecks_();
}
function deadline_(m) {
  if (m.lastCheck) return new Date(new Date(m.lastCheck).getTime() + AUTO_LEAVE_HOURS * 3600000);
  if (m.graceUntil) return new Date(m.graceUntil);
  var base = m.joined ? new Date(m.joined).getTime() : Date.now();
  return new Date(base + AUTO_LEAVE_HOURS * 3600000);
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
  if (!isNewTeam) existing.forEach(function(x){ x.teamChanged = 'Y'; saveMember_(x); });
  logEvent_(m.nickname, teamName, '매칭', isNewTeam ? '새 팀' : '빈자리');
}
function mergeTeams_(src, dst) {
  src.members.forEach(function(m) {
    m.team = dst.name; m.teamChanged = 'Y'; saveMember_(m);
    logEvent_(m.nickname, dst.name, '팀합치기', src.name + ' -> ' + dst.name);
  });
  dst.members.forEach(function(m){ m.teamChanged = 'Y'; saveMember_(m); });
}
function removeMember_(m, reason) {
  var oldTeam = m.team;
  m.status = '탈퇴'; m.team = ''; m.leaveCount = (m.leaveCount || 0) + 1;
  m.leaveReq = ''; m.teamChanged = '';
  saveMember_(m);
  deleteSessions_(m.id);
  activeMembers_().filter(function(x){ return x.team === oldTeam; })
    .forEach(function(x){ x.teamChanged = 'Y'; saveMember_(x); });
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
  var today = todayStr_(), todayChecks = checks_().filter(function(c){ return c.date === today; });
  var pressedMine = 0;
  var mateViews = mates.map(function(x) {
    var pm = todayChecks.some(function(c){ return c.actor === x.id && c.target === m.id; });
    var ip = todayChecks.some(function(c){ return c.actor === m.id && c.target === x.id; });
    if (pm) pressedMine++;
    return { id:x.id, nickname:x.nickname, link:x.link, pressedMine:pm, iPressed:ip };
  });
  return {
    name: m.team, mates: mateViews, pressedMineCount: pressedMine,
    leaveDeadline: deadline_(m).toISOString(),
    leaveRequested: m.leaveReq === 'Y',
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
    waiting: waiting_().map(function(w){
      return { id:w.id, nickname:w.nickname, status:w.status, leaveCount:w.leaveCount || 0 };
    }),
    soonLeave: activeMembers_().filter(function(m){
        return deadline_(m).getTime() - now <= 12 * 3600000;
      }).map(function(m){ return { nickname:m.nickname, team:m.team }; }),
    vacancies: groups.filter(function(t){ return t.members.length < TEAM_SIZE; })
      .map(function(t){ return { team:t.name, count:t.members.length }; }),
    teams: groups.map(function(t){
      return { name:t.name, members:t.members.map(function(m){
        return { id:m.id, nickname:m.nickname, pinSet:!!m.pinHash, leaveReq:m.leaveReq === 'Y' };
      }) };
    }),
    autoLeaveLog: events.filter(function(e){ return e.event === '자동탈퇴'; }).slice(-20).reverse(),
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
  saveMember_(m);
}
function verifyPin_(m, pin) { return !!m.pinHash && hash_(m.salt, String(pin || '')) === m.pinHash; }
function checkEntryCode_(code) {
  var h = getSetting_('entryHash');
  if (!h) return false;
  return hash_(getSetting_('entrySalt'), String(code || '').trim()) === h;
}
function checkAdmin_(req) {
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
  m.score = (m.score || 0) + 1;
  m.lastActive = nowIso_();
  saveMember_(m);
  var token = Utilities.getUuid() + Utilities.getUuid();
  var exp = new Date(Date.now() + TOKEN_DAYS * 86400000).toISOString();
  sheet_('_세션', SESSION_HEADERS).appendRow([hash_('token', token), m.id, exp]);
  if (_c.sessions) _c.sessions.push({ tokenHash:hash_('token', token), memberId:m.id, expires:exp });
  return { ok:true, token:token, me:publicMe_(m), team:teamView_(m) };
}
function memberByToken_(token) {
  if (!token) return null;
  var h = hash_('token', String(token));
  var s = sessions_().filter(function(x){ return x.tokenHash === h; })[0];
  if (!s || new Date(s.expires).getTime() < Date.now()) return null;
  var m = findMember_(s.memberId);
  return (m && m.status === '활동중') ? m : null;
}
function deleteSessions_(memberId) {
  var keep = sessions_().filter(function(s){ return s.memberId !== memberId; });
  rewriteSheet_('_세션', SESSION_HEADERS, keep.map(function(s){
    return [s.tokenHash, s.memberId, s.expires];
  }));
  _c.sessions = keep;
}
/* 시도 제한: 5회 실패 시 10분 잠금 (_설정에 기록) */
function locked_(key) {
  var v = getSetting_('lock_' + key);
  return !!v && Number(v) > Date.now();
}
function fail_(key) {
  var n = (Number(getSetting_('fail_' + key)) || 0) + 1;
  setSetting_('fail_' + key, String(n));
  if (n >= 5) { setSetting_('lock_' + key, String(Date.now() + 10 * 60000)); setSetting_('fail_' + key, '0'); }
}
function clearFail_(key) {
  if (getSetting_('fail_' + key)) setSetting_('fail_' + key, '0');
  if (getSetting_('lock_' + key)) setSetting_('lock_' + key, '0');
}

/* ================= 링크 검증 ================= */

function validateLink_(link) {
  if (!link || /\s/.test(link)) return '비료 링크를 붙여넣어 주세요.';
  var decoded = link;
  try { decoded = decodeURIComponent(link); } catch (e) { return '링크 형식이 맞지 않아요.'; }
  if (/[ㄱ-힝]/.test(link) || /[ㄱ-힝]/.test(decoded))
    return '한글 없이 링크만 붙여넣어 주세요.';
  var m = link.match(/^https:\/\/([^\/]+)\/.+/);
  if (!m || ALLOWED_HOSTS.indexOf(m[1].toLowerCase()) < 0)
    return '올팜 비료 링크만 등록할 수 있어요.';
  return null;
}

/* ================= 시트 접근 (실행 단위 캐시) ================= */

var _c = {};
function resetCache_() { _c = {}; }
function ss_() { return SpreadsheetApp.openById(SPREADSHEET_ID); }
function sheet_(name, headers) {
  var ss = ss_();
  var sh = ss.getSheetByName(name) || ss.insertSheet(name);
  var first = sh.getLastRow() >= 1
    ? sh.getRange(1, 1, 1, Math.max(headers.length, sh.getLastColumn())).getValues()[0] : [];
  if (first[0] !== headers[0] || first.length < headers.length || !first[headers.length - 1])
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
  return sh;
}
function readRows_(name, headers) {
  var sh = sheet_(name, headers);
  var last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, headers.length).getValues();
}
function rewriteSheet_(name, headers, rows) {
  var sh = sheet_(name, headers);
  sh.clear();
  sh.getRange(1, 1, 1, headers.length).setValues([headers]);
  if (rows.length) sh.getRange(2, 1, rows.length, headers.length).setValues(rows);
}
function toIso_(v) {
  if (!v) return '';
  if (v instanceof Date) return v.toISOString();
  return String(v);
}
function nowIso_() { return new Date().toISOString(); }
function todayStr_() {
  return Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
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
          lastActive:toIso_(r[15]), graceUntil:toIso_(r[16]), leaveReq:String(r[17] || '')
        };
      })
      .filter(function(m){ return m.nickname; });
  }
  return _c.members;
}
function memberRow_(m) {
  return [m.team, m.nickname, m.link, m.pinSet, m.pinDate, m.status, m.note, m.id,
    m.pinHash, m.salt, m.lastCheck, m.joined, m.leaveCount, m.teamChanged,
    m.score, m.lastActive, m.graceUntil, m.leaveReq];
}
function saveMember_(m) {
  sheet_('팀원기록', MEMBER_HEADERS)
    .getRange(m._row, 1, 1, MEMBER_HEADERS.length).setValues([memberRow_(m)]);
}
function appendMember_(m) {
  var sh = sheet_('팀원기록', MEMBER_HEADERS);
  sh.appendRow(memberRow_(m));
  m._row = sh.getLastRow();
  members_().push(m);
}
function activeMembers_() {
  return members_().filter(function(m){ return m.status === '활동중' && m.id; });
}
function findMember_(id) {
  return members_().filter(function(m){ return m.id === id; })[0] || null;
}
function touch_(m) { m.lastActive = nowIso_(); saveMember_(m); }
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
      return { date:toIso_(r[0]).slice(0, 10), actor:String(r[1] || ''),
               target:String(r[2] || ''), at:toIso_(r[3]) };
    });
  }
  return _c.checks;
}
function pruneChecks_() {
  var all = checks_();
  if (all.length < 5000) return;
  var cutoff = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  var keep = all.filter(function(c){ return c.date >= cutoff; });
  rewriteSheet_('_체크기록', CHECK_HEADERS, keep.map(function(c){
    return [c.date, c.actor, c.target, c.at];
  }));
  _c.checks = keep;
}
function sessions_() {
  if (!_c.sessions) {
    _c.sessions = readRows_('_세션', SESSION_HEADERS).map(function(r) {
      return { tokenHash:String(r[0] || ''), memberId:String(r[1] || ''), expires:toIso_(r[2]) };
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
function logEvent_(nickname, team, event, detail) {
  sheet_('이벤트기록', EVENT_HEADERS).appendRow([nowIso_(), nickname, team, event, detail || '']);
}

function settings_() {
  if (!_c.settings) {
    _c.settings = {};
    readRows_('_설정', SETTING_HEADERS).forEach(function(r, i) {
      if (r[0]) _c.settings[String(r[0])] = { value:String(r[1] == null ? '' : r[1]), row:i + 2 };
    });
  }
  return _c.settings;
}
function getSetting_(key) {
  var s = settings_()[key];
  return s ? s.value : '';
}
function setSetting_(key, value) {
  var all = settings_();
  var sh = sheet_('_설정', SETTING_HEADERS);
  if (all[key]) {
    sh.getRange(all[key].row, 2).setValue(value);
    all[key].value = value;
  } else {
    sh.appendRow([key, value]);
    all[key] = { value:value, row:sh.getLastRow() };
  }
}

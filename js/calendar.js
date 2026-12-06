// ===== カスタム月カレンダー + 予定リスト =====
// Google Calendar API（OAuth）+ iCal URL ハイブリッド対応
// OAuth認証・トークン管理は js/google-auth.js に共通化されている

var currentDate = new Date();
var eventDays = new Set();
var eventDayColors = new Map(); // day -> color[]
var allEvents = [];
var filterMode = 'month';
var enableEventAdd = false;
var jumpToToday = true;

function loadCalendarEmbed() {
  chrome.storage.sync.get(['enableEventAdd', 'calJumpToToday'], function(data) {
    enableEventAdd = data.enableEventAdd === true;
    jumpToToday = data.calJumpToToday !== false;
    loadFilterMode(function() {
      renderFilterTabs();
      renderCalendar();
      fetchAllSources(true);
      if (enableEventAdd) initEventModal();
    });
  });
}

// ===== フィルタモード読み込み =====
function loadFilterMode(cb) {
  chrome.storage.sync.get('eventFilterMode', function(data) {
    filterMode = data.eventFilterMode || 'month';
    if (cb) cb();
  });
}

// ===== フィルタタブ描画 =====
function renderFilterTabs() {
  var card = document.getElementById('events-container').parentElement;
  var existing = card.querySelector('.filter-tabs');
  if (existing) existing.remove();
  var tabs = document.createElement('div');
  tabs.className = 'filter-tabs';
  var modes = [
    { id: 'month', label: '月' },
    { id: 'week', label: '週' },
    { id: 'day', label: '日' }
  ];
  modes.forEach(function(m) {
    var btn = document.createElement('button');
    btn.className = 'filter-tab' + (filterMode === m.id ? ' active' : '');
    btn.textContent = m.label;
    btn.setAttribute('data-mode', m.id);
    btn.addEventListener('click', function() {
      filterMode = m.id;
      chrome.storage.sync.set({ eventFilterMode: filterMode });
      card.querySelectorAll('.filter-tab').forEach(function(t) { t.classList.remove('active'); });
      this.classList.add('active');
      renderFilteredEvents();
    });
    tabs.appendChild(btn);
  });
  card.insertBefore(tabs, document.getElementById('events-container'));
}

// =============================================
// Google Calendar API でイベント取得
// =============================================
async function fetchEventsForAccount(account) {
  var token;
  try {
    token = await getValidGoogleToken(account);
  } catch(e) {
    console.error('Token error for', account.email, e);
    return [];
  }
  if (!token) return [];

  var now = new Date();
  var timeMin = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
  var timeMax = new Date(now.getFullYear(), now.getMonth() + 2, 1).toISOString();

  var calListRes;
  try {
    calListRes = await fetch(
      'https://www.googleapis.com/calendar/v3/users/me/calendarList',
      { headers: { 'Authorization': 'Bearer ' + token } }
    );
  } catch(e) { console.error('calendarList fetch error:', e); return []; }
  if (!calListRes.ok) { console.error('calendarList error:', calListRes.status); return []; }
  var calList = await calListRes.json();

  var events = [];
  var calendars = (calList.items || []).filter(function(c) { return c.accessRole === 'owner'; });

  var fetches = calendars.map(function(cal) {
    var url = 'https://www.googleapis.com/calendar/v3/calendars/' +
      encodeURIComponent(cal.id) + '/events?' +
      'timeMin=' + encodeURIComponent(timeMin) +
      '&timeMax=' + encodeURIComponent(timeMax) +
      '&singleEvents=true&orderBy=startTime&maxResults=100';
    return fetch(url, { headers: { 'Authorization': 'Bearer ' + token } })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        return (data.items || []).map(function(ev) {
          var startRaw = ev.start.dateTime || ev.start.date;
          var endRaw = ev.end ? (ev.end.dateTime || ev.end.date) : null;
          var meetingUrl = extractMeetingUrlFromGcal(ev);
          return {
            summary: ev.summary || '(無題)',
            start: new Date(startRaw),
            end: endRaw ? new Date(endRaw) : null,
            isAllDay: !ev.start.dateTime,
            meetingUrl: meetingUrl,
            calendarColor: account.color || cal.backgroundColor || '#6c63ff',
            calendarName: cal.summary,
            source: 'oauth'
          };
        });
      })
      .catch(function(e) { console.error('events fetch error:', e); return []; });
  });

  var results = await Promise.all(fetches);
  results.forEach(function(evs) { events = events.concat(evs); });
  return events;
}

// ===== Google Calendar イベントからの会議URL抽出 =====
function extractMeetingUrlFromGcal(ev) {
  if (ev.conferenceData && ev.conferenceData.entryPoints) {
    var videoEntry = ev.conferenceData.entryPoints.find(function(ep) { return ep.entryPointType === 'video'; });
    if (videoEntry) return videoEntry.uri;
  }
  var GCAL_MEETING_RE = /https?:\/\/(?:meet\.google\.com\/[a-z\-]+|zoom\.us\/j\/\d+|teams\.microsoft\.com\/l\/meetup-join\/[^\s"<]+)/i;
  if (ev.location) { var m = ev.location.match(GCAL_MEETING_RE); if (m) return m[0]; }
  if (ev.description) { var m2 = ev.description.match(GCAL_MEETING_RE); if (m2) return m2[0]; }
  return null;
}

// ===== iCal URL ストレージ =====
function getStoredIcalUrls() {
  return new Promise(function(resolve) {
    chrome.storage.sync.get('icalUrls', function(data) {
      resolve(data.icalUrls || []);
    });
  });
}

// =============================================
// 全ソース統合（OAuth + iCal）
// =============================================
async function fetchAllSources(renderList) {
  var oauthAccounts, icalUrls;
  try { oauthAccounts = await getGoogleAccounts(); } catch(e) { oauthAccounts = []; }
  try { icalUrls = await getStoredIcalUrls(); } catch(e) { icalUrls = []; }

  var enabledIcals = icalUrls.filter(function(c) { return c.enabled !== false; });

  if (oauthAccounts.length === 0 && enabledIcals.length === 0) {
    if (renderList) {
      document.getElementById('events-container').innerHTML =
        '<p class="loading">カレンダーが連携されていません。<br>設定画面から以下のいずれかを追加してください：<br>・Googleアカウントでログイン<br>・iCal URLを追加</p>';
    }
    return;
  }

  allEvents = [];

  var oauthFetches = oauthAccounts.map(function(account) {
    return fetchEventsForAccount(account);
  });

  var icalErrors = [];
  var icalFetches = enabledIcals.map(function(cal) {
    return fetch(cal.url).then(function(res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.text();
    }).then(function(text) {
      if (!text.includes('BEGIN:VCALENDAR')) throw new Error('iCalフォーマットではありません');
      var events = parseICalEvents(text);
      events.forEach(function(ev) { ev.calendarName = cal.name; ev.calendarColor = cal.color; ev.source = 'ical'; });
      return events;
    }).catch(function(err) {
      var msg = err.message || '';
      var friendly = msg.includes('HTTP 4') ? 'URLが間違っているか、アクセスできません'
        : msg.includes('HTTP 5') ? 'サーバーエラーが発生しました'
        : msg.includes('iCalフォーマット') ? 'iCalファイルとして読み込めませんでした'
        : 'URLに接続できません';
      icalErrors.push('「' + cal.name + '」: ' + friendly);
      return [];
    });
  });

  var allFetches = oauthFetches.concat(icalFetches);
  var results = await Promise.all(allFetches);
  results.forEach(function(evs) { allEvents = allEvents.concat(evs); });

  allEvents = deduplicateEvents(allEvents);
  allEvents.sort(function(a, b) { return a.start - b.start; });

  updateCalendarDots(currentDate);
  renderCalendar();
  if (renderList) {
    renderFilteredEvents();
    if (icalErrors.length > 0 && allEvents.length === 0) {
      var container = document.getElementById('events-container');
      if (container) container.innerHTML =
        '<p style="color:var(--danger);font-size:12px;padding:8px 0">iCal取得エラー:<br>' +
        icalErrors.map(function(e) { return escapeAttr(e); }).join('<br>') + '</p>';
    }
  }
}

// ===== 重複排除（OAuth優先） =====
function deduplicateEvents(events) {
  var seen = {};
  return events.filter(function(ev) {
    var key = ev.summary.trim().toLowerCase() + '|' + ev.start.getTime();
    if (seen[key]) {
      if (ev.source === 'oauth' && seen[key].source === 'ical') {
        seen[key].remove = true;
        seen[key] = ev;
        return true;
      }
      return false;
    }
    seen[key] = ev;
    return true;
  }).filter(function(ev) { return !ev.remove; });
}

// ===== カレンダーグリッド描画 =====
function renderCalendar() {
  var container = document.getElementById('calendar-container');
  var year = currentDate.getFullYear();
  var month = currentDate.getMonth();
  var monthNames = ['1月','2月','3月','4月','5月','6月','7月','8月','9月','10月','11月','12月'];
  var dayLabels = ['日','月','火','水','木','金','土'];
  var firstDay = new Date(year, month, 1).getDay();
  var daysInMonth = new Date(year, month + 1, 0).getDate();
  var today = new Date();

  var html = '<div class="cal-header">' +
    '<button class="cal-nav" id="cal-prev">‹</button>' +
    '<span class="cal-title">' + year + '年 ' + monthNames[month] + '</span>' +
    '<button class="cal-nav" id="cal-next">›</button>' +
    '</div><div class="cal-grid">';

  for (var i = 0; i < 7; i++) {
    var labelClass = 'cal-day-label';
    if (i === 0) labelClass += ' sun';
    if (i === 6) labelClass += ' sat';
    html += '<div class="' + labelClass + '">' + dayLabels[i] + '</div>';
  }
  for (var j = 0; j < firstDay; j++) {
    html += '<div class="cal-cell empty"></div>';
  }
  for (var day = 1; day <= daysInMonth; day++) {
    var isToday = today.getFullYear() === year && today.getMonth() === month && today.getDate() === day;
    var dayOfWeek = (firstDay + day - 1) % 7;
    var hasEvent = eventDays.has(day);
    var classes = 'cal-cell' + (enableEventAdd ? ' cal-clickable' : '');
    if (isToday) classes += ' today';
    if (dayOfWeek === 0) classes += ' sun';
    if (dayOfWeek === 6) classes += ' sat';
    var dotsHtml = '';
    if (hasEvent) {
      var colors = eventDayColors.get(day) || [];
      dotsHtml = '<div class="cal-dots">' +
        colors.slice(0, 3).map(function(c) {
          return '<span class="cal-dot" style="background:' + escapeAttr(c) + '"></span>';
        }).join('') +
        '</div>';
    }
    html += '<div class="' + classes + '" data-day="' + day + '" data-year="' + year + '" data-month="' + month + '">' +
      '<span class="cal-date">' + day + '</span>' +
      dotsHtml +
      '</div>';
  }
  html += '</div>';
  container.innerHTML = html;

  document.getElementById('cal-prev').addEventListener('click', function() {
    currentDate.setMonth(currentDate.getMonth() - 1);
    updateCalendarDots(currentDate);
    renderCalendar();
    if (filterMode === 'month') renderFilteredEvents();
  });
  document.getElementById('cal-next').addEventListener('click', function() {
    currentDate.setMonth(currentDate.getMonth() + 1);
    updateCalendarDots(currentDate);
    renderCalendar();
    if (filterMode === 'month') renderFilteredEvents();
  });
  // 日付セルクリックで予定追加モーダル
  container.querySelectorAll('.cal-clickable').forEach(function(cell) {
    cell.addEventListener('click', function() {
      var y = parseInt(this.getAttribute('data-year'));
      var m = parseInt(this.getAttribute('data-month'));
      var d = parseInt(this.getAttribute('data-day'));
      openEventModal(y, m, d);
    });
  });
}

// ===== 予定追加モーダル =====
function openEventModal(year, month, day) {
  var overlay = document.getElementById('event-modal-overlay');
  var dateStr = year + '-' + String(month + 1).padStart(2, '0') + '-' + String(day).padStart(2, '0');
  document.getElementById('event-date-input').value = dateStr;
  document.getElementById('event-title-input').value = '';
  document.getElementById('event-start-input').value = '09:00';
  document.getElementById('event-end-input').value = '10:00';
  document.getElementById('event-allday-input').checked = false;
  document.getElementById('event-location-input').value = '';
  document.getElementById('event-desc-input').value = '';
  var statusEl = document.getElementById('event-modal-status');
  if (statusEl) statusEl.textContent = '';
  toggleTimeInputs(false);
  overlay.classList.add('show');
  document.getElementById('event-title-input').focus();
}

function toggleTimeInputs(allDay) {
  var s = document.getElementById('event-start-input');
  var e = document.getElementById('event-end-input');
  s.disabled = allDay; e.disabled = allDay;
  s.style.opacity = allDay ? '0.3' : '1';
  e.style.opacity = allDay ? '0.3' : '1';
}

function initEventModal() {
  var overlay = document.getElementById('event-modal-overlay');
  if (!overlay) return;
  document.getElementById('event-allday-input').addEventListener('change', function() {
    toggleTimeInputs(this.checked);
  });
  document.getElementById('event-modal-cancel').addEventListener('click', function() {
    overlay.classList.remove('show');
  });
  document.getElementById('event-modal-save').addEventListener('click', handleSaveEvent);
  overlay.addEventListener('click', function(e) {
    if (e.target === overlay) overlay.classList.remove('show');
  });
}

// ===== 予定保存（Google Calendar APIへ直接POST） =====
async function handleSaveEvent() {
  var statusEl = document.getElementById('event-modal-status');
  var saveBtn = document.getElementById('event-modal-save');
  var overlay = document.getElementById('event-modal-overlay');
  var title = document.getElementById('event-title-input').value.trim();
  if (!title) return;
  var date = document.getElementById('event-date-input').value;
  var isAllDay = document.getElementById('event-allday-input').checked;
  var startTime = document.getElementById('event-start-input').value;
  var endTime = document.getElementById('event-end-input').value;
  var location = document.getElementById('event-location-input').value.trim();
  var description = document.getElementById('event-desc-input').value.trim();

  statusEl.textContent = '';
  var accounts = await getGoogleAccounts();
  if (accounts.length === 0) {
    statusEl.textContent = '先に設定画面からGoogleアカウントを連携してください。';
    return;
  }

  var body = { summary: title };
  if (location) body.location = location;
  if (description) body.description = description;
  var timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (isAllDay) {
    var nextDay = new Date(date);
    nextDay.setDate(nextDay.getDate() + 1);
    body.start = { date: date };
    body.end = { date: nextDay.toISOString().slice(0, 10) };
  } else {
    body.start = { dateTime: date + 'T' + startTime + ':00', timeZone: timeZone };
    body.end = { dateTime: date + 'T' + endTime + ':00', timeZone: timeZone };
  }

  saveBtn.disabled = true;
  statusEl.textContent = '保存中...';
  try {
    var token = await getValidGoogleToken(accounts[0]);
    var res = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    var data = await res.json();
    if (!res.ok) {
      throw new Error((data && data.error && data.error.message) || ('HTTP ' + res.status));
    }
    statusEl.textContent = '';
    overlay.classList.remove('show');
    fetchAllSources(true);
  } catch(e) {
    statusEl.textContent = '保存に失敗しました（' + (e.message || e) + '）';
  } finally {
    saveBtn.disabled = false;
  }
}

// ===== フィルタモードに応じた予定描画 =====
function renderFilteredEvents() {
  if (filterMode === 'week' || filterMode === 'day') {
    renderTimeGridView(filterMode);
    return;
  }
  var filtered = filterMonthEvents(allEvents, currentDate);
  renderICalEventsList(filtered);
  if (jumpToToday) scrollEventsToToday();
}

function scrollEventsToToday() {
  var container = document.getElementById('events-container');
  var todayEl = container && container.querySelector('[data-today]');
  if (todayEl) container.scrollTop = todayEl.offsetTop - container.offsetTop;
}

// =============================================
// 週/日表示: 時間軸グリッド
// =============================================
var TIMEGRID_HOUR_HEIGHT = 40; // px/時間
var timeGridNowTimer = null;

function getTimeGridDays(mode) {
  var now = new Date();
  if (mode === 'day') {
    return [new Date(now.getFullYear(), now.getMonth(), now.getDate())];
  }
  var weekStart = new Date(now);
  weekStart.setDate(now.getDate() - now.getDay());
  weekStart.setHours(0, 0, 0, 0);
  var days = [];
  for (var i = 0; i < 7; i++) {
    var d = new Date(weekStart);
    d.setDate(weekStart.getDate() + i);
    days.push(d);
  }
  return days;
}

function renderTimeGridView(mode) {
  var container = document.getElementById('events-container');
  var days = getTimeGridDays(mode);
  var dayLabels = ['日', '月', '火', '水', '木', '金', '土'];
  var today = new Date();
  var todayKey = today.toDateString();

  var eventsByDay = days.map(function(d) {
    var dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    var dayEnd = new Date(dayStart); dayEnd.setDate(dayEnd.getDate() + 1);
    return allEvents.filter(function(ev) {
      if (ev.isAllDay) {
        var evEnd = ev.end || ev.start;
        return ev.start < dayEnd && evEnd > dayStart;
      }
      return ev.start >= dayStart && ev.start < dayEnd;
    });
  });

  var html = '<div class="cal-timegrid" style="--tg-hour-h:' + TIMEGRID_HOUR_HEIGHT + 'px">';

  html += '<div class="cal-timegrid-header"><div class="cal-timegrid-gutter"></div><div class="cal-timegrid-daycols">';
  days.forEach(function(d) {
    var isToday = d.toDateString() === todayKey;
    html += '<div class="cal-timegrid-daycol-header' + (isToday ? ' today' : '') + '">' +
      (d.getMonth() + 1) + '/' + d.getDate() + '（' + dayLabels[d.getDay()] + '）</div>';
  });
  html += '</div></div>';

  // 終日イベント行（複数日にまたがる場合は週内の範囲でバー表示）
  html += '<div class="cal-timegrid-allday"><div class="cal-timegrid-gutter">終日</div><div class="cal-timegrid-allday-cols">';
  var alldaySeen = [];
  eventsByDay.forEach(function(evs) {
    evs.forEach(function(ev) {
      if (ev.isAllDay && alldaySeen.indexOf(ev) === -1) alldaySeen.push(ev);
    });
  });
  alldaySeen.forEach(function(ev) {
    var evEnd = ev.end || ev.start;
    var startIdx = 0, span = 0;
    days.forEach(function(d, idx) {
      var dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate());
      var dayEnd = new Date(dayStart); dayEnd.setDate(dayEnd.getDate() + 1);
      if (ev.start < dayEnd && evEnd > dayStart) {
        if (span === 0) startIdx = idx;
        span++;
      }
    });
    var leftPct = (startIdx / days.length) * 100;
    var widthPct = (span / days.length) * 100;
    html += '<div class="cal-timegrid-allday-bar" style="left:' + leftPct + '%;width:' + widthPct + '%;background:' +
      escapeAttr(ev.calendarColor || '#6c63ff') + '" title="' + escapeAttr(ev.summary) + '">' + escapeHtml(ev.summary) + '</div>';
  });
  html += '</div></div>';

  // 時間軸本体
  var totalHeight = TIMEGRID_HOUR_HEIGHT * 24;
  html += '<div class="cal-timegrid-body" id="cal-timegrid-scroll">';
  html += '<div class="cal-timegrid-hourlabels" style="height:' + totalHeight + 'px">';
  for (var h = 0; h < 24; h++) {
    html += '<div class="cal-timegrid-hourlabel" style="top:' + (h * TIMEGRID_HOUR_HEIGHT) + 'px">' + h + ':00</div>';
  }
  html += '</div><div class="cal-timegrid-daycols-body" style="height:' + totalHeight + 'px">';

  var todayIdx = -1;
  days.forEach(function(d, idx) {
    var isToday = d.toDateString() === todayKey;
    if (isToday) todayIdx = idx;
    html += '<div class="cal-timegrid-col' + (isToday ? ' today' : '') + '">';

    var timed = eventsByDay[idx].filter(function(ev) { return !ev.isAllDay; });
    timed.sort(function(a, b) { return a.start - b.start; });
    var lanes = [];
    timed.forEach(function(ev) {
      var laneIdx = lanes.findIndex(function(endTime) { return endTime <= ev.start; });
      if (laneIdx === -1) { laneIdx = lanes.length; lanes.push(ev.end || ev.start); }
      else { lanes[laneIdx] = ev.end || ev.start; }
      ev._lane = laneIdx;
    });
    var laneCount = Math.max(1, lanes.length);
    var dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    timed.forEach(function(ev) {
      var startMin = Math.max(0, (ev.start - dayStart) / 60000);
      var endDate = ev.end || new Date(ev.start.getTime() + 30 * 60000);
      var endMin = Math.min(24 * 60, (endDate - dayStart) / 60000);
      if (endMin <= startMin) endMin = startMin + 30;
      var topPx = (startMin / 60) * TIMEGRID_HOUR_HEIGHT;
      var heightPx = Math.max(16, ((endMin - startMin) / 60) * TIMEGRID_HOUR_HEIGHT - 2);
      var leftPct = (ev._lane / laneCount) * 100;
      var widthPct = (1 / laneCount) * 100;
      var timeStr = ev.start.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
      html += '<div class="cal-timegrid-event" style="top:' + topPx + 'px;height:' + heightPx + 'px;left:' +
        leftPct + '%;width:calc(' + widthPct + '% - 2px);border-left-color:' + escapeAttr(ev.calendarColor || '#6c63ff') +
        ';background:' + escapeAttr(ev.calendarColor || '#6c63ff') + '" title="' + escapeAttr(ev.summary) + '">' +
        '<span class="cal-timegrid-event-time">' + escapeHtml(timeStr) + '</span> ' +
        '<span class="cal-timegrid-event-title">' + escapeHtml(ev.summary) + '</span></div>';
    });
    html += '</div>';
  });

  if (todayIdx !== -1) {
    var nowMin = today.getHours() * 60 + today.getMinutes();
    var nowTopPx = (nowMin / 60) * TIMEGRID_HOUR_HEIGHT;
    html += '<div class="cal-timegrid-nowline" style="top:' + nowTopPx + 'px;left:' + ((todayIdx / days.length) * 100) +
      '%;width:' + ((1 / days.length) * 100) + '%"></div>';
  }

  html += '</div></div></div>';
  container.innerHTML = html;

  var scrollEl = document.getElementById('cal-timegrid-scroll');
  if (scrollEl) {
    var scrollToHour = (jumpToToday && todayIdx !== -1) ? Math.max(0, today.getHours() - 1) : 8;
    scrollEl.scrollTop = scrollToHour * TIMEGRID_HOUR_HEIGHT;
  }

  startTimeGridNowTimer();
}

function startTimeGridNowTimer() {
  if (timeGridNowTimer) clearInterval(timeGridNowTimer);
  timeGridNowTimer = setInterval(function() {
    if (filterMode !== 'week' && filterMode !== 'day') return;
    var nowLine = document.querySelector('.cal-timegrid-nowline');
    if (!nowLine) return;
    var now = new Date();
    nowLine.style.top = ((now.getHours() * 60 + now.getMinutes()) / 60 * TIMEGRID_HOUR_HEIGHT) + 'px';
  }, 60000);
}

// ===== iCal テキストパーサー =====
function parseICalEvents(text) {
  var events = [];
  var blocks = text.split('BEGIN:VEVENT');
  for (var i = 1; i < blocks.length; i++) {
    var block = blocks[i].split('END:VEVENT')[0];
    var summary = '', dtstart = null, dtend = null, isAllDay = false, rrule = null, exdates = [], meetingUrl = null;
    var lines = unfoldLines(block.split(/\r?\n/));
    for (var j = 0; j < lines.length; j++) {
      var line = lines[j];
      if (line.indexOf('SUMMARY:') === 0) summary = line.substring(8);
      else if (line.indexOf('DTSTART') === 0) { dtstart = parseICalDate(line); isAllDay = line.indexOf('VALUE=DATE:') !== -1; }
      else if (line.indexOf('DTEND') === 0) dtend = parseICalDate(line);
      else if (line.indexOf('RRULE:') === 0) rrule = line.substring(6);
      else if (line.indexOf('EXDATE') === 0) {
        var exVal = line.replace(/^EXDATE[^:]*:/, '');
        exVal.split(',').forEach(function(d) { var p = parseICalDateValue(d.trim()); if (p) exdates.push(p.toDateString()); });
      }
    }
    meetingUrl = extractMeetingUrl(block);
    if (dtstart) {
      if (rrule) { events = events.concat(expandRRule(rrule, dtstart, dtend, isAllDay, summary, meetingUrl, exdates)); }
      else { events.push({ summary: summary || '(無題)', start: dtstart, end: dtend, isAllDay: isAllDay, meetingUrl: meetingUrl }); }
    }
  }
  events.sort(function(a, b) { return a.start - b.start; });
  return events;
}
function unfoldLines(lines) {
  var result = [];
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].charAt(0) === ' ' || lines[i].charAt(0) === '\t') { if (result.length > 0) result[result.length - 1] += lines[i].substring(1); }
    else result.push(lines[i]);
  }
  return result;
}
function parseICalDate(line) { return parseICalDateValue(line.replace(/^[^:]*:/, '')); }
function parseICalDateValue(value) {
  var m = value.match(/(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?(Z)?/);
  if (!m) return null;
  var yr = parseInt(m[1]), mo = parseInt(m[2]) - 1, dy = parseInt(m[3]);
  if (m[4]) { var h = parseInt(m[4]), mn = parseInt(m[5]), sc = parseInt(m[6]); if (m[7]) return new Date(Date.UTC(yr, mo, dy, h, mn, sc)); return new Date(yr, mo, dy, h, mn, sc); }
  return new Date(yr, mo, dy);
}

// ===== RRULE 展開 =====
function expandRRule(rrule, dtstart, dtend, isAllDay, summary, meetingUrl, exdates) {
  var events = [], params = {};
  rrule.split(';').forEach(function(part) { var kv = part.split('='); if (kv.length === 2) params[kv[0]] = kv[1]; });
  var freq = params.FREQ, count = params.COUNT ? parseInt(params.COUNT) : null;
  var until = params.UNTIL ? parseICalDateValue(params.UNTIL) : null;
  var interval = params.INTERVAL ? parseInt(params.INTERVAL) : 1;
  var byDay = params.BYDAY ? params.BYDAY.split(',') : null;
  var duration = (dtend && dtstart) ? dtend.getTime() - dtstart.getTime() : 0;
  var maxOcc = count || 365;
  var dayMap = { SU:0, MO:1, TU:2, WE:3, TH:4, FR:5, SA:6 };
  var current = new Date(dtstart), added = 0;
  for (var iter = 0; iter < maxOcc * 7 && added < maxOcc; iter++) {
    if (until && current > until) break;
    var shouldAdd = true;
    if (freq === 'WEEKLY' && byDay) {
      shouldAdd = byDay.indexOf(Object.keys(dayMap).find(function(k) { return dayMap[k] === current.getDay(); })) !== -1;
    }
    if (shouldAdd && exdates.indexOf(current.toDateString()) === -1) {
      var evEnd = duration ? new Date(current.getTime() + duration) : null;
      events.push({ summary: summary || '(無題)', start: new Date(current), end: evEnd, isAllDay: isAllDay, meetingUrl: meetingUrl });
      added++;
    }
    if (freq === 'DAILY') current.setDate(current.getDate() + interval);
    else if (freq === 'WEEKLY') { if (byDay) current.setDate(current.getDate() + 1); else current.setDate(current.getDate() + 7 * interval); }
    else if (freq === 'MONTHLY') current.setMonth(current.getMonth() + interval);
    else if (freq === 'YEARLY') current.setFullYear(current.getFullYear() + interval);
    else break;
  }
  return events;
}

// ===== 会議URL抽出 =====
var MEETING_URL_RE = /https?:\/\/(?:meet\.google\.com\/[a-z\-]+|zoom\.us\/j\/\d+|teams\.microsoft\.com\/l\/meetup-join\/[^\s"<]+)/gi;
function extractMeetingUrl(vevent) {
  var xgc = vevent.match(/X-GOOGLE-CONFERENCE:(.*)/i);
  if (xgc && xgc[1].trim()) return xgc[1].trim();
  var loc = vevent.match(/LOCATION:(.*)/i);
  if (loc) { var m = loc[1].match(MEETING_URL_RE); if (m) return m[0]; }
  var desc = vevent.match(/DESCRIPTION:([\s\S]*?)(?=\r?\n[A-Z])/i);
  if (desc) { var m2 = desc[1].replace(/\\n/g, '\n').match(MEETING_URL_RE); if (m2) return m2[0]; }
  return null;
}

function filterMonthEvents(events, targetDate) {
  var year = targetDate.getFullYear(), month = targetDate.getMonth();
  return events.filter(function(ev) { return ev.start.getFullYear() === year && ev.start.getMonth() === month; });
}
function updateCalendarDots(targetDate) {
  var monthEvents = filterMonthEvents(allEvents, targetDate);
  eventDays.clear();
  eventDayColors.clear();
  monthEvents.forEach(function(ev) {
    var day = ev.start.getDate();
    eventDays.add(day);
    var color = ev.calendarColor || 'var(--accent)';
    if (!eventDayColors.has(day)) eventDayColors.set(day, []);
    var colors = eventDayColors.get(day);
    if (!colors.includes(color)) colors.push(color);
  });
}

// ===== 予定リスト描画（カラードット + ソースバッジ） =====
function renderICalEventsList(items) {
  var container = document.getElementById('events-container');
  if (!items || items.length === 0) {
    container.innerHTML = '<p style="color:var(--text-muted);">予定はありません</p>';
    return;
  }
  var groups = {}, groupDates = {}, dayNames = ['日','月','火','水','木','金','土'];
  var todayStr = new Date().toDateString();
  items.forEach(function(ev) {
    var d = ev.start;
    var groupKey = (d.getMonth()+1) + '/' + d.getDate() + '（' + dayNames[d.getDay()] + '）';
    groupDates[groupKey] = d.toDateString();
    if (!groups[groupKey]) groups[groupKey] = [];
    var timeStr = ev.isAllDay ? '終日'
      : ev.start.toLocaleTimeString('ja-JP',{hour:'2-digit',minute:'2-digit'}) + (ev.end ? ' \u2013 ' + ev.end.toLocaleTimeString('ja-JP',{hour:'2-digit',minute:'2-digit'}) : '');
    groups[groupKey].push({ time:timeStr, title:ev.summary, meetingUrl:ev.meetingUrl, start:ev.start, end:ev.end, calendarColor:ev.calendarColor||null, source:ev.source||'ical' });
  });
  var html = '';
  Object.keys(groups).forEach(function(groupLabel) {
    var isToday = groupDates[groupLabel] === todayStr;
    html += '<div class="event-group"' + (isToday ? ' data-today="true"' : '') + '><div class="event-date-header">' + groupLabel + '</div>';
    groups[groupLabel].forEach(function(item) {
      var borderStyle = item.calendarColor ? ' style="border-left:3px solid ' + escapeAttr(item.calendarColor) + '"' : '';
      html += '<div class="event-item"' + borderStyle + '>' +
        '<span class="event-time">' + escapeAttr(item.time) + '</span>' +
        '<span class="event-title">' + escapeAttr(item.title) + '</span>';
      if (item.meetingUrl && item.end) {
        html += '<a class="meeting-join-btn inactive" href="' + escapeAttr(item.meetingUrl) + '" target="_blank" rel="noopener" data-start="' + item.start.toISOString() + '" data-end="' + item.end.toISOString() + '"><span class="meeting-btn-icon">▶</span>参加</a>';
      }
      html += '</div>';
    });
    html += '</div>';
  });
  container.innerHTML = html;
  updateMeetingButtons();
}

function updateMeetingButtons() {
  var now = new Date();
  document.querySelectorAll('.meeting-join-btn').forEach(function(btn) {
    var start = new Date(btn.getAttribute('data-start'));
    var end = new Date(btn.getAttribute('data-end'));
    var fiveMinBefore = new Date(start.getTime() - 5 * 60000);
    if (now >= fiveMinBefore && now <= end) { btn.classList.add('active'); btn.classList.remove('inactive'); }
    else { btn.classList.remove('active'); btn.classList.add('inactive'); }
  });
}
	
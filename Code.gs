/**
 * 調整さん用 空き時間抽出ツール
 * Googleカレンダーから空き時間を抽出し、調整さん形式で出力する
 */

const WEEKDAY_NAMES = ['日', '月', '火', '水', '木', '金', '土'];
const HOLIDAY_CALENDAR_ID = 'ja.japanese#holiday@group.v.calendar.google.com';

/**
 * Webアプリのエントリーポイント
 */
function doGet(e) {
  var page = (e && e.parameter && e.parameter.page) ? e.parameter.page : 'index';
  var validPages = { 'index': true, 'slide': true };
  if (!validPages[page]) page = 'index';

  var titles = {
    'index': '調整さん 空き時間抽出ツール',
    'slide': '自己紹介スライドメーカー'
  };

  return HtmlService.createHtmlOutputFromFile(page)
    .setTitle(titles[page])
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/**
 * ユーザーがアクセスできるカレンダー一覧を返す
 */
function getCalendarList() {
  var calendars = CalendarApp.getAllCalendars();
  var result = [];
  for (var i = 0; i < calendars.length; i++) {
    var cal = calendars[i];
    // 祝日カレンダーはリストに含めない（内部で使用）
    if (cal.getId() === HOLIDAY_CALENDAR_ID) continue;
    result.push({
      id: cal.getId(),
      name: cal.getName(),
      selected: cal.isMyPrimaryCalendar()
    });
  }
  return result;
}

/**
 * メイン処理：空き時間スロットを生成する
 * @param {Object} params - UI から受け取るパラメータ
 * @return {string} 調整さん形式のテキスト
 */
function generateSlots(params) {
  var startDate = new Date(params.startDate);
  var endDate = new Date(params.endDate);
  var calendarIds = params.calendarIds;
  var slotDuration = params.slotDuration;       // 分単位
  var startInterval = params.startInterval;     // 分単位
  var weekdayStart = params.weekdayStart;       // "09:00"
  var weekdayEnd = params.weekdayEnd;           // "22:00"
  var weekdayBlockStart = params.weekdayBlockStart; // "09:00" or ""
  var weekdayBlockEnd = params.weekdayBlockEnd;     // "18:00" or ""
  var weekendStart = params.weekendStart;
  var weekendEnd = params.weekendEnd;
  var weekendBlockStart = params.weekendBlockStart;
  var weekendBlockEnd = params.weekendBlockEnd;
  var holidayAsWeekend = params.holidayAsWeekend;

  // 祝日一覧を取得
  var holidays = {};
  if (holidayAsWeekend) {
    holidays = getHolidays_(startDate, endDate);
  }

  // 各カレンダーから予定を取得してマージ
  var allEvents = getAllEvents_(calendarIds, startDate, endDate);

  var lines = [];
  var current = new Date(startDate);
  current.setHours(0, 0, 0, 0);

  var end = new Date(endDate);
  end.setHours(23, 59, 59, 999);

  while (current <= end) {
    var dateStr = formatDateHeader_(current);
    var dayOfWeek = current.getDay();
    var isWeekend = (dayOfWeek === 0 || dayOfWeek === 6);
    var isHoliday = holidays[toDateKey_(current)] === true;

    // 土日 or 祝日（祝日を土日扱いする場合）は weekend 設定、それ以外は weekday 設定
    var useWeekend = isWeekend || (holidayAsWeekend && isHoliday);

    var availStart, availEnd, blockStart, blockEnd;
    if (useWeekend) {
      availStart = parseTime_(weekendStart);
      availEnd = parseTime_(weekendEnd);
      blockStart = weekendBlockStart ? parseTime_(weekendBlockStart) : null;
      blockEnd = weekendBlockEnd ? parseTime_(weekendBlockEnd) : null;
    } else {
      availStart = parseTime_(weekdayStart);
      availEnd = parseTime_(weekdayEnd);
      blockStart = weekdayBlockStart ? parseTime_(weekdayBlockStart) : null;
      blockEnd = weekdayBlockEnd ? parseTime_(weekdayBlockEnd) : null;
    }

    // この日の候補スロットを生成
    var slots = generateDaySlots_(current, availStart, availEnd, blockStart, blockEnd, slotDuration, startInterval);

    // この日のイベントを取得（24時超え枠のため翌日4:00まで）
    var dayBase = new Date(current);
    dayBase.setHours(0, 0, 0, 0);
    var dayStart = new Date(dayBase);
    var dayEnd = new Date(dayBase.getTime() + 28 * 60 * 60000); // 翌4:00まで
    var dayEvents = filterEventsForDay_(allEvents, dayStart, dayEnd);

    // イベントと重なるスロットを除外
    for (var i = 0; i < slots.length; i++) {
      if (!isSlotBlocked_(slots[i], dayEvents)) {
        lines.push(dateStr + ' ' + formatTimeSlot_(slots[i], dayBase));
      }
    }

    // 次の日へ
    current.setDate(current.getDate() + 1);
  }

  return lines.join('\n');
}

// ========== 内部関数 ==========

/**
 * 祝日カレンダーから祝日のみを取得（地域のイベントを除外）
 * Calendar Advanced Service を使用してイベント種別でフィルタする。
 * Advanced Service が無効の場合は CalendarApp にフォールバックし、
 * 終日イベントのみを祝日とみなす簡易判定を行う。
 */
function getHolidays_(startDate, endDate) {
  var holidays = {};
  var fetchEnd = new Date(endDate.getTime() + 86400000);

  // 方法1: Calendar Advanced Service（正確なフィルタ）
  try {
    if (typeof Calendar !== 'undefined' && Calendar.Events) {
      var pageToken = null;
      do {
        var params = {
          timeMin: startDate.toISOString(),
          timeMax: fetchEnd.toISOString(),
          singleEvents: true,
          maxResults: 250
        };
        if (pageToken) params.pageToken = pageToken;
        var response = Calendar.Events.list(HOLIDAY_CALENDAR_ID, params);
        var items = response.items || [];
        for (var i = 0; i < items.length; i++) {
          var ev = items[i];
          // eventType が 'default'（通常のイベント＝祝日）のもののみ採用
          // 地域のイベントは eventType が 'focusTime' や description に特徴がある
          // Google の祝日カレンダーでは祝日は終日イベントで transparency='transparent' ではない
          // 最も確実な方法: イベント名にフィルタをかけず、終日イベントかつ非透過のものを祝日とする
          if (ev.start && ev.start.date && ev.transparency !== 'transparent') {
            holidays[ev.start.date] = true;
          }
        }
        pageToken = response.nextPageToken;
      } while (pageToken);
      return holidays;
    }
  } catch (e) {
    // Advanced Service が使えない場合はフォールバック
  }

  // 方法2: CalendarApp フォールバック（終日イベントのみ＝祝日とみなす）
  try {
    var cal = CalendarApp.getCalendarById(HOLIDAY_CALENDAR_ID);
    if (!cal) return holidays;
    var events = cal.getEvents(startDate, fetchEnd);
    for (var i = 0; i < events.length; i++) {
      if (events[i].isAllDayEvent()) {
        var d = events[i].getStartTime();
        holidays[toDateKey_(d)] = true;
      }
    }
  } catch (e) {
    // アクセスできない場合は無視
  }
  return holidays;
}

/**
 * 日付キー生成（"YYYY-MM-DD"）
 */
function toDateKey_(date) {
  return Utilities.formatDate(date, Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

/**
 * 複数カレンダーから全イベントを取得
 */
function getAllEvents_(calendarIds, startDate, endDate) {
  var allEvents = [];
  var fetchEnd = new Date(endDate.getTime() + 86400000); // 終了日も含む
  for (var i = 0; i < calendarIds.length; i++) {
    try {
      var cal = CalendarApp.getCalendarById(calendarIds[i]);
      if (!cal) continue;
      var events = cal.getEvents(startDate, fetchEnd);
      for (var j = 0; j < events.length; j++) {
        allEvents.push({
          start: events[j].getStartTime(),
          end: events[j].getEndTime(),
          allDay: events[j].isAllDayEvent()
        });
      }
    } catch (e) {
      // アクセスできないカレンダーはスキップ
    }
  }
  return allEvents;
}

/**
 * 指定日のイベントをフィルタ
 */
function filterEventsForDay_(allEvents, dayStart, dayEnd) {
  var result = [];
  for (var i = 0; i < allEvents.length; i++) {
    var ev = allEvents[i];
    // 終日イベント: その日の全時間をブロック
    if (ev.allDay) {
      var evDate = new Date(ev.start);
      evDate.setHours(0, 0, 0, 0);
      if (evDate.getTime() === dayStart.getTime()) {
        result.push({ start: dayStart, end: dayEnd });
      }
      continue;
    }
    // 通常イベント: 日と重なるか判定
    if (ev.start < dayEnd && ev.end > dayStart) {
      result.push(ev);
    }
  }
  return result;
}

/**
 * 1日分のスロット候補を生成
 */
function generateDaySlots_(date, availStart, availEnd, blockStart, blockEnd, slotDuration, startInterval) {
  var slots = [];
  var baseDate = new Date(date);
  baseDate.setHours(0, 0, 0, 0);

  var startMin = availStart.hours * 60 + availStart.minutes;
  var endMin = availEnd.hours * 60 + availEnd.minutes;

  for (var min = startMin; min + slotDuration <= endMin; min += startInterval) {
    var slotStart = new Date(baseDate.getTime() + min * 60000);
    var slotEnd = new Date(baseDate.getTime() + (min + slotDuration) * 60000);

    // ブロック時間帯と完全に重なるスロットを除外
    if (blockStart && blockEnd) {
      var bStartMin = blockStart.hours * 60 + blockStart.minutes;
      var bEndMin = blockEnd.hours * 60 + blockEnd.minutes;
      // スロットがブロック範囲内に少しでも重なれば除外
      if (min < bEndMin && (min + slotDuration) > bStartMin) {
        continue;
      }
    }

    slots.push({ start: slotStart, end: slotEnd });
  }

  return slots;
}

/**
 * スロットがイベントとかぶるか判定
 */
function isSlotBlocked_(slot, events) {
  for (var i = 0; i < events.length; i++) {
    var ev = events[i];
    if (slot.start < ev.end && slot.end > ev.start) {
      return true;
    }
  }
  return false;
}

/**
 * "HH:MM" を {hours, minutes} にパース
 */
function parseTime_(timeStr) {
  var parts = timeStr.split(':');
  return {
    hours: parseInt(parts[0], 10),
    minutes: parseInt(parts[1], 10)
  };
}

/**
 * 日付ヘッダー: "3/9(月)"
 */
function formatDateHeader_(date) {
  var m = date.getMonth() + 1;
  var d = date.getDate();
  var w = WEEKDAY_NAMES[date.getDay()];
  return m + '/' + d + '(' + w + ')';
}

/**
 * 時間スロット: "19:00～20:00"
 * baseDateはスロットが属する日の0:00
 */
function formatTimeSlot_(slot, baseDate) {
  return formatTime_(slot.start, baseDate) + '\uFF5E' + formatTime_(slot.end, baseDate);
}

/**
 * 時刻フォーマット: "HH:MM"（24時超え対応）
 */
function formatTime_(date, baseDate) {
  var diffMin = Math.round((date.getTime() - baseDate.getTime()) / 60000);
  var h = Math.floor(diffMin / 60);
  var m = diffMin % 60;
  return padZero_(h) + ':' + padZero_(m);
}

/**
 * ゼロ埋め
 */
function padZero_(n) {
  return n < 10 ? '0' + n : '' + n;
}

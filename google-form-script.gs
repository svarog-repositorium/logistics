// Скрипт для таблиці відповідей Google Форми (Розширення → Apps Script).
// Заголовки стовпців таблиці мають збігатися з ПИТАННЯМИ форми (див. HEADERS нижче).
const SERVER_URL = 'https://ВАШ-ДОМЕН/api/intake';
const TOKEN = 'ТОЙ-САМИЙ-INTAKE_TOKEN-що-на-сервері';
const HEADERS = {
  num: 'Номер заявки',
  from: 'Звідки',
  to: 'Куди',
  cargo: 'Вантаж',
  loadPhone: 'Телефон завантаження',
  unloadPhone: 'Телефон розвантаження',
  driver: 'Водій (логін)'
};

// Тригер: Тригери → Додати → onFormSubmit → «З таблиці» → «Під час надсилання форми»
function onFormSubmit(e) {
  const v = e.namedValues, body = {};
  Object.keys(HEADERS).forEach(function (k) { body[k] = ((v[HEADERS[k]] || [''])[0] || '').toString().trim(); });
  const r = UrlFetchApp.fetch(SERVER_URL, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'X-Intake-Token': TOKEN }, payload: JSON.stringify(body)
  });
  const row = e.range.getRow(), sh = e.range.getSheet(), col = sh.getLastColumn() + 1;
  if (sh.getRange(1, col).getValue() === '') sh.getRange(1, col).setValue('Результат');
  sh.getRange(row, col).setValue(r.getResponseCode() + ' ' + r.getContentText());
}

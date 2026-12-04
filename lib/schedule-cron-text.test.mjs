import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const { describeCron } = await jiti.import("./schedule-cron-text.ts");
const { enLocale } = await jiti.import("./i18n/messages/en.ts");

// The English pack's own strings, interpolated as the page's t() does.
const t = (key, params = {}) => enLocale.messages[key].replace(/\{(\w+)\}/g, (_, name) => String(params[name]));
const en = (expr) => describeCron(expr, "en-US", t);

test("times of day", () => {
  assert.equal(en("* * * * *"), "Every minute");
  assert.equal(en("*/15 * * * *"), "Every 15 minutes");
  assert.equal(en("30 * * * *"), "At minute 30 of every hour");
  assert.equal(en("0 */2 * * *"), "At minute 0, every 2 hours");
  assert.equal(en("0 9 * * *"), "At 09:00, every day");
  assert.equal(en("30 9,13 * * *"), "At 09:30 and 13:30, every day");
  assert.equal(en("0,30 9 * * *"), "At 09:00 and 09:30, every day");
  assert.equal(en("0 9-17 * * *"), "Every hour from 09:00 to 17:00");
});

test("days and months", () => {
  assert.equal(en("0 9 * * 1-5"), "At 09:00, on Monday through Friday");
  assert.equal(en("0 9 * * MON,WED,FRI"), "At 09:00, on Monday, Wednesday, and Friday");
  assert.equal(en("0 9 * * 0,7"), "At 09:00, on Sunday");
  assert.equal(en("0 0 1 * *"), "At 00:00, on day 1 of the month");
  assert.equal(en("0 0 1,15 * *"), "At 00:00, on day 1 and 15 of the month");
  assert.equal(en("0 0 1 jan *"), "At 00:00, on day 1 of the month, in January");
  assert.equal(en("0 8 * 6-8 *"), "At 08:00, in June through August");
});

test("seconds first: one fixed second is the same schedule", () => {
  assert.equal(en("0 0 9 * * 1-5"), "At 09:00, on Monday through Friday");
  assert.equal(en("*/10 * * * * *"), null);
});

test("forms it does not put in words give null", () => {
  for (const expr of ["", "0 9 * *", "0 9 L * *", "0 9 * * 1#2", "0 9 1 * 1", "*/5 9 * * *", "0 9 * * */2", "nonsense"]) {
    assert.equal(en(expr), null, expr);
  }
});

test("names come from the locale", () => {
  const zh = describeCron("0 9 * * 1-5", "zh-CN", t);
  assert.match(zh, /星期一/);
  assert.match(zh, /星期五/);
});

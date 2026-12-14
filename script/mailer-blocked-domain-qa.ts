// QA: the mailer never sends to myjesusjourney.life (no mail server there).
// Run: MAILER_TEST_OUTBOX=1 npx tsx script/mailer-blocked-domain-qa.ts
import assert from "node:assert/strict";

process.env.MAILER_TEST_OUTBOX = "1";
const { sendEmail, sendEmailDetailed, isUndeliverableAddress, testOutbox } = await import("../server/mailer");

for (const a of ["demo@myjesusjourney.life", "DEMO@MyJesusJourney.Life", "x@mail.myjesusjourney.life", "Demo <demo@myjesusjourney.life>", "ok@example.com, demo@myjesusjourney.life"]) {
  assert.equal(isUndeliverableAddress(a), true, a);
}
for (const a of ["admin@jesusjourney.life", "garydebest@gmail.com", "pastor@notmyjesusjourney.life"]) {
  assert.equal(isUndeliverableAddress(a), false, a);
}

const msg = { subject: "QA", html: "<p>QA</p>", text: "QA" };
assert.equal(await sendEmail({ ...msg, to: "demo@myjesusjourney.life" }), false);
assert.equal((await sendEmailDetailed({ ...msg, to: "demo@myjesusjourney.life" })).status, "skipped");
assert.equal(testOutbox.length, 0);

assert.equal(await sendEmail({ ...msg, to: "admin@jesusjourney.life" }), true);
assert.equal((await sendEmailDetailed({ ...msg, to: "pastor@example.com" })).status, "sent");
assert.equal(testOutbox.length, 2);

console.log("mailer blocked-domain QA passed");

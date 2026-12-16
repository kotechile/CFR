import { chromium } from "playwright";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
await mkdir("artifacts", { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
try {
  for (const width of [1440, 768, 390]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (e) => {
      if (e.type() === "error") errors.push(e.text());
    });
    await page.goto(process.env.CFR_TEST_ORIGIN ?? "http://127.0.0.1:5173");
    if (process.env.CFR_TEST_ORIGIN) {
      await page.getByRole("link", { name: "Pilot sign in" }).click();
      await page.getByLabel("Email").waitFor();
      await captureSignIn();
      await page.getByRole("link", { name: "Order Rescue Lab" }).click();
    }
    async function captureSignIn() {
      await page.screenshot({
        path: "artifacts/signin-" + width + ".png",
        fullPage: true,
      });
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
    }
    const button = (name) => page.getByRole("button", { name });
    const report = page.locator(".report");
    const capture = async (name) => {
      await page.screenshot({
        path: "artifacts/" + width + "-" + name + ".png",
        fullPage: true,
      });
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        name,
      );
    };
    await button("Expedite").waitFor();
    await page.evaluate(() => document.fonts.ready);
    assert.equal(await report.count(), 0);
    await capture("initial");
    assert(await button("Standard transfer").isDisabled());
    await button("Ship 910").focus();
    await page.keyboard.press("Tab");
    assert(
      await button("Expedite").evaluate((b) => b === document.activeElement),
    );
    await page.keyboard.press("Enter");
    await report.waitFor();
    assert.match(await report.innerText(), /\$253/);
    await capture("decision");
    await page.getByRole("switch").click();
    assert.match(await report.innerText(), /\$503/);
    await button("Edit assumptions").click();
    const freight = page.getByLabel("Expedite freight");
    await freight.fill("-1");
    await button("Apply changes").click();
    assert(await freight.evaluate((i) => !i.validity.valid));
    await capture("error");
    await freight.fill("1000");
    await button("Apply changes").click();
    await page.getByText(/Commercial review needed/).waitFor();
    assert.match(await report.innerText(), /-\$97/);
    assert.match(await report.innerText(), /\$153/);
    await capture("review");
    if (width === 1440)
      await page.pdf({
        path: "artifacts/brief.pdf",
        format: "A4",
        margin: { top: "12mm", bottom: "12mm", left: "12mm", right: "12mm" },
      });
    await button("12 h").click();
    assert.equal(await report.count(), 0);
    assert.equal(await page.locator(".option:disabled").count(), 2);
    await button("Ship 910").click();
    await capture("blocked");
    await button("144 h").click();
    await button("Ship 910").click();
    assert.match(await report.innerText(), /\$853/);
    await button("Reset exercise").click();
    assert.equal(await report.count(), 0);
    assert.equal(await page.getByRole("switch").isChecked(), false);
    assert.equal(await button(/^48 h$/).getAttribute("aria-pressed"), "true");
    await capture("reset");
    assert.deepEqual(errors, []);
    await page.close();
    console.log(width, "passed");
  }
} finally {
  await browser.close();
}

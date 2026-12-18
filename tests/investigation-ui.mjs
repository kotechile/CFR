import { chromium } from "playwright";
import assert from "node:assert/strict";
const browser = await chromium.launch({ channel: "chrome" });
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({
      viewport: { width, height: 920 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(4500);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (e) => {
      if (e.type() === "error") errors.push(e.text());
    });
    await page.goto("http://127.0.0.1:54110/");
    await page.getByText("Initial confirmation gap · 40 cases").waitFor();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await page.getByText("Confirmation reduced · 40 cases").waitFor();
    assert.equal(
      await page
        .locator("article h2")
        .evaluate((el) => el === document.activeElement),
      true,
    );
    await page.getByText("Next check · Allocation change log").waitFor();
    const shot = async (label) => {
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await page.screenshot({
        path: "artifacts/lab-" + width + "-" + label + ".png",
        fullPage: true,
      });
    };
    await shot("case");
    await page.getByText("Source records (7)").click();
    await page.getByText("TEST02-E2", { exact: false }).waitFor();
    await shot("records");
    await page.getByLabel("Available evidence").selectOption("orders");
    await page.getByText("Next check · Schedule revisions").waitFor();
    assert.equal(
      await page.getByText("Confirmation reduced · 40 cases").count(),
      0,
    );
    await page.getByLabel("Available evidence").selectOption("confirmations");
    await page.getByText("Next check · Fulfillment movements").waitFor();
    await page.getByLabel("Available evidence").selectOption("full");
    await page.getByText("Confirmation reduced · 40 cases").waitFor();
    await page.getByRole("button", { name: /TEST03/ }).click();
    await page
      .getByText("Promised after the requested date · 40 cases")
      .waitFor();
    await page.getByRole("button", { name: /TEST04/ }).click();
    await page.getByText("Picking gap · 40 cases").waitFor();
    await page.getByText("View read-only data request").click();
    await page.getByText(/Delivery line, task/).waitFor();
    await shot("request");
    assert.deepEqual(errors, []);
    console.log(
      width,
      "keyboard, evidence modes, citations, controls and layout passed",
    );
    await page.close();
  }
} finally {
  await browser.close();
}

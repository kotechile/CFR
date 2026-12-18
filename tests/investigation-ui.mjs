import { chromium } from "playwright";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const directory = mkdtempSync(join(tmpdir(), "cfr-lab-"));
const child = spawn(
  process.execPath,
  [
    "--experimental-strip-types",
    "tools/aichieve/lab/server.ts",
    "--test",
    directory,
  ],
  { stdio: ["ignore", "pipe", "inherit"] },
);
let browser;
try {
  await Promise.race([
    once(child.stdout, "data"),
    once(child, "exit").then(() => {
      throw Error("Lab server failed");
    }),
  ]);
  browser = await chromium.launch({ channel: "chrome" });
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
    await page.goto("http://127.0.0.1:54111/");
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
    const click = (name) => page.getByRole("button", { name }).click();
    await click("Save evidence");
    await page.getByText("Evidence saved and replay verified.").waitFor();
    await page.getByLabel("Analyst note").fill("Verify the lot hold.");
    await click("Add review");
    await page.getByText("Check v1", { exact: false }).waitFor();
    await page.getByLabel("Review type").selectOption("Correction");
    await page.getByLabel("Cite evidence").selectOption("1");
    await page.getByLabel("Analyst note").fill("Check the task timestamps.");
    await click("Add review");
    await page.getByText("Correction v2", { exact: false }).waitFor();
    await shot("memory");
    await page.reload();
    await page.getByText("Check the task timestamps.").waitFor();
    await page.getByLabel("Available evidence").selectOption("orders");
    await page.getByText("40 cases unresolved").waitFor();
    await click(/Replay TEST04/);
    await page.getByText("Picking gap · 40 cases").waitFor();
    await page.getByText("Supersedes v1").waitFor();
    page.once("dialog", (d) => d.accept());
    await click("Delete saved case");
    await page.getByText("Saved case and reviews deleted.").waitFor();
    assert.equal(await page.getByText(/Replay TEST04/).count(), 0);
    assert.deepEqual(errors, []);
    console.log(
      width,
      "keyboard, evidence modes, citations, controls and layout passed",
    );
    await page.close();
  }
} finally {
  await browser?.close();
  if (child.exitCode === null) {
    const stopped = once(child, "exit");
    child.kill();
    await stopped;
  }
  rmSync(directory, { recursive: true, force: true });
}

// Smoke test for the PDF renderer's browser: launches Playwright's headless
// Chromium exactly the way apps/api does and renders a one-page PDF.
//
//   node deploy/pdf-smoke.mjs                 (inside the opaltakt-api image)
//
// Used twice: by deploy/api.Dockerfile at build time (a missing system library
// fails the build) and by deploy/bin/deploy.sh after a release (a host that
// cannot start the browser is reported before anybody asks for a report).
//
// OSP_CHROMIUM_SANDBOX=on launches with Chromium's own sandbox enabled — see
// deploy/README.md, "Chromium sandbox".
import { createRequire } from "node:module";

const require = createRequire("/app/apps/api/package.json");
const { chromium } = require("playwright");

const sandbox = process.env.OSP_CHROMIUM_SANDBOX === "on";
const browser = await chromium.launch(sandbox ? { chromiumSandbox: true } : {});
try {
  const page = await browser.newPage();
  await page.setContent(
    "<html><body style=\"font-family:Inter,sans-serif\"><h1>OpalTakt</h1><p>Příliš žluťoučký kůň</p></body></html>",
    { waitUntil: "networkidle" },
  );
  const pdf = await page.pdf({ format: "A4", printBackground: true });
  const fonts = await page.evaluate(async () => {
    await document.fonts.ready;
    return getComputedStyle(document.body).fontFamily;
  });
  if (pdf.subarray(0, 5).toString("latin1") !== "%PDF-" || pdf.length < 1000) {
    throw new Error("renderer returned something that is not a PDF");
  }
  console.log(
    `pdf-smoke ok: ${pdf.length} bytes, chromium ${browser.version()}, sandbox=${sandbox ? "on" : "off"}, uid=${process.getuid?.()}, font-family=${fonts}`,
  );
} finally {
  await browser.close();
}

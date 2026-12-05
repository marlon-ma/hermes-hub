import { expect, test, type Page } from "@playwright/test";

// The Job Hunt tab, driven through a browser.
//
// Requires a preview-mode dev server at HERMES_E2E_BASE_URL (no Supabase,
// HERMES_ALLOW_INSECURE_LOCAL_PREVIEW=true). Preview serves the fixture in
// lib/hermes/preview-fixtures.ts, which is shaped exactly like what
// getJobHuntData returns — so a component that would break on real rows
// breaks here too. Gated the same way as the Composio suite so CI stays green
// until a preview environment exists for it.
test.skip(process.env.HERMES_E2E_JOB_HUNT !== "true", "needs a preview-mode dev server");

const DESKTOP = { height: 1000, width: 1440 };
const MOBILE = { height: 844, width: 390 };

async function openBoard(page: Page) {
  await page.goto("/job-hunt");
  await expect(page.getByRole("heading", { name: "Job Hunt", level: 1 })).toBeVisible();
}

test.describe("desktop", () => {
  test.use({ viewport: DESKTOP });

  test("the board shows the life of an application, left to right", async ({ page }) => {
    await openBoard(page);
    for (const label of ["In review", "Ready", "Applied", "Talking", "Closed"]) {
      await expect(page.getByRole("heading", { level: 2, name: label })).toBeVisible();
    }
    // Every column fits: the board may scroll on a narrow screen, but at this
    // width the last one must be on screen, not clipped past the edge.
    const closed = page.locator('.job-hunt-column[data-column="closed"]');
    const box = await closed.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x + box!.width).toBeLessThanOrEqual(DESKTOP.width);
  });

  test("a card carries the company, the role, and the match score", async ({ page }) => {
    await openBoard(page);
    const card = page.locator(".job-hunt-card", { hasText: "Senior Backend Engineer" });
    // Uppercased by CSS, so the DOM still carries the real casing.
    await expect(card.locator(".job-hunt-card-company")).toHaveText("Fabrikam");
    await expect(card.locator(".job-hunt-score")).toHaveText("88");
    await expect(card.locator(".job-hunt-score")).toHaveAttribute("data-band", "high");
  });

  test("the drawer accounts for an application that was already sent", async ({ page }) => {
    await openBoard(page);
    await page.locator(".job-hunt-card", { hasText: "Senior Backend Engineer" }).click();
    const drawer = page.locator(".task-drawer");
    await expect(drawer).toBeVisible();

    // Why it scored what it did.
    await expect(drawer.getByText("Match", { exact: true })).toBeVisible();
    await expect(drawer).toContainText("Nearly a direct match");

    // What went out, and the proof it went out — this is the whole point of
    // the drawer for a pipeline that sends without asking each time.
    await expect(drawer).toContainText("Submitted through the company's application form");
    await expect(drawer.locator(".job-hunt-evidence")).toContainText("confirmation.png");
    await expect(drawer.locator(".job-hunt-evidence")).toContainText("bs-9912");

    // The resume that was actually sent, and the base it came from.
    await expect(drawer.locator(".job-hunt-resume").first()).toContainText("Senior backend engineer");
    await drawer.getByRole("button", { name: "Show base" }).click();
    await expect(drawer.locator(".job-hunt-resume").first()).toContainText("Staff engineer");

    // And the trail.
    await expect(drawer.locator(".job-hunt-timeline li").first()).toContainText("Submitted the ATS form");
  });

  test("a failed application says what stopped it instead of going quiet", async ({ page }) => {
    await openBoard(page);
    await page.locator(".job-hunt-card", { hasText: "Infrastructure Engineer" }).click();
    const drawer = page.locator(".task-drawer");
    await expect(drawer.locator(".job-hunt-drawer-alert")).toContainText("portfolio URL");
    // Nothing was sent, so there is no "what was sent" section to mislead.
    await expect(drawer.getByText("What was sent")).toHaveCount(0);
  });

  test("a skipped application names the threshold that skipped it", async ({ page }) => {
    await openBoard(page);
    await page.locator(".job-hunt-card", { hasText: "Engineering Manager" }).click();
    const drawer = page.locator(".task-drawer");
    await expect(drawer).toContainText("Below the 72 threshold");
    await expect(drawer.locator(".job-hunt-score")).toHaveAttribute("data-band", "low");
  });

  test("the autonomy state is legible without opening Setup", async ({ page }) => {
    await openBoard(page);
    // The one thing worth knowing on every view: whether it may send.
    const chip = page.locator(".job-hunt-auto");
    await expect(chip).toHaveAttribute("data-on", "true");
    await expect(chip).toContainText("72+");
    await expect(chip).toContainText("10/day");
  });

  test("Setup carries the resume, the criteria, the watchlist, and the dial", async ({ page }) => {
    await openBoard(page);
    await page.getByRole("tab", { name: "Setup" }).click();

    await expect(page.getByText("From marlon-resume.pdf")).toBeVisible();
    await expect(page.locator(".job-hunt-resume-input")).toHaveValue(/Staff engineer/);

    await expect(page.getByLabel("Titles")).toHaveValue(/Staff Software Engineer/);
    await expect(page.getByLabel("Base salary floor")).toHaveValue("180000");

    // A board whose slug stopped resolving has to say so on the row itself.
    const broken = page.locator(".job-hunt-sources li", { hasText: "Contoso" });
    await expect(broken).toHaveAttribute("data-enabled", "false");
    await expect(broken.locator(".job-hunt-source-error")).toContainText("404");

    await expect(page.getByLabel("Applications per day")).toHaveValue("10");
    await expect(page.getByLabel("Minimum match score to apply")).toHaveValue("72");
  });

  test("an unanswered application question is shown as a question, not a blank", async ({ page }) => {
    await openBoard(page);
    await page.getByRole("tab", { name: "Setup" }).click();
    // Blank means "decline to answer", and the hint has to say so — the
    // pipeline refuses rather than guessing at these.
    await expect(page.getByLabel("Portfolio or GitHub URL")).toHaveValue("");
    await expect(page.getByText("Left blank means the pipeline declines to answer")).toBeVisible();
  });

  test("Runs reports what each pass actually did", async ({ page }) => {
    await openBoard(page);
    await page.getByRole("tab", { name: "Runs" }).click();
    const latest = page.locator(".job-hunt-runs li").first();
    await expect(latest).toContainText("24 found");
    await expect(latest).toContainText("2 applied");
    await expect(latest).toContainText("scheduled");
    // A dry run has to be distinguishable from a real one at a glance.
    await expect(page.locator(".job-hunt-runs li", { hasText: "Dry run" })).toHaveCount(1);
  });

  test("both send buttons are present and distinct", async ({ page }) => {
    await openBoard(page);
    await expect(page.getByRole("button", { name: "Dry run" })).toBeEnabled();
    await expect(page.getByRole("button", { name: "Run now" })).toBeEnabled();
  });
});

test.describe("mobile", () => {
  test.use({ viewport: MOBILE });

  test("the board scrolls sideways instead of crushing the cards", async ({ page }) => {
    await openBoard(page);
    const board = page.locator(".job-hunt-board");
    const { scrollWidth, clientWidth } = await board.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(scrollWidth).toBeGreaterThan(clientWidth);
    // The page itself must not scroll sideways — only the board does.
    const bodyOverflow = await page.evaluate(
      () => document.body.scrollWidth - document.body.clientWidth,
    );
    expect(bodyOverflow).toBeLessThanOrEqual(1);
  });
});

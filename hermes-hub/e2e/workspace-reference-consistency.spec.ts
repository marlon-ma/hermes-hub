import { expect, test, type Locator } from "@playwright/test";

test.skip(process.env.HERMES_E2E_TASKS !== "true", "requires the isolated local fixture server");

const standardPages = [
  ["tasks", "/tasks"], ["routines", "/tasks?view=routines"],
  ["support", "/support"], ["system", "/system"], ["agents", "/agents"],
  ["memory", "/memory"], ["connections", "/connections"], ["browser", "/browser"],
  ["knowledge", "/knowledge"], ["settings", "/settings"], ["review", "/learning"],
  ["notifications", "/notifications"], ["activity", "/activity"],
  ["company-settings", "/company-settings"], ["access", "/settings/access"],
  ["rooms", "/rooms"], ["computers", "/computers"], ["job-hunt", "/job-hunt"],
  ["office", "/office"],
  ["skills", "/skills"],
  ["shared-project", "/projects/aaaaaaaa-0000-4000-8000-000000000003"],
] as const;

async function headerStyle(header: Locator) {
  return header.evaluate((element) => {
    const heading = element.querySelector("h1")!;
    const eyebrow = element.firstElementChild!.firstElementChild!;
    const title = getComputedStyle(heading);
    const label = getComputedStyle(eyebrow);
    return {
      title: { font: title.fontFamily, size: title.fontSize, weight: title.fontWeight, spacing: title.letterSpacing, color: title.color },
      eyebrow: { font: label.fontFamily, size: label.fontSize, weight: label.fontWeight, spacing: label.letterSpacing, color: label.color, transform: label.textTransform },
    };
  });
}

function contrast(foreground: string, background: string) {
  const luminance = (color: string) => {
    const values = color.startsWith("#")
      ? [1, 3, 5].map((index) => parseInt(color.slice(index, index + 2), 16))
      : color.match(/[\d.]+/g)!.slice(0, 3).map(Number);
    const channels = values.map((value) => value / 255).map((value) => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
    return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
  };
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (values[0] + .05) / (values[1] + .05);
}

test("small header labels and primary actions remain readable in both themes", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/tasks");
  const button = page.getByRole("button", { name: "New task", exact: true });
  for (const theme of ["light", "dark"]) {
    if (theme === "dark") await page.getByRole("button", { name: "Switch to dark theme" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const header = page.locator('[data-workspace-header="standard"]').first();
    const label = (await headerStyle(header)).eyebrow.color;
    const canvas = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--canvas").trim());
    expect(contrast(label, canvas), `${theme} eyebrow`).toBeGreaterThanOrEqual(4.5);
    for (const hover of [false, true]) {
      if (hover) await button.hover();
      await expect.poll(async () => {
        const colors = await button.evaluate((element) => ({ foreground: getComputedStyle(element).color, background: getComputedStyle(element).backgroundColor }));
        return contrast(colors.foreground, colors.background);
      }, { message: `${theme} primary action, hover=${hover}` }).toBeGreaterThanOrEqual(4.5);
    }
    await page.screenshot({ path: testInfo.outputPath(`controls-${theme}.png`), fullPage: true, caret: "initial" });
    await page.mouse.move(0, 0);
  }
});

for (const width of [1280, 390]) {
  test(`all standard pages share the approved reference hierarchy at ${width}px`, async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(`${page.url()}: ${error.stack ?? error.message}`));
    await page.goto("/connections");
    const reference = page.locator('[data-workspace-header="standard"]').first();
    await expect(reference).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const expected = await headerStyle(reference);
    const referenceSelectedFill = await page.locator('.workspace-tabs > [aria-selected="true"]').first().evaluate((element) => getComputedStyle(element).backgroundColor);
    for (const [name, path] of standardPages) {
      await page.goto(path);
      const header = page.locator('#main-content [data-workspace-header="standard"]').first();
      await expect(header, `${name} uses the shared page hierarchy`).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      expect(await headerStyle(header), name).toEqual(expected);
      await expect(header.locator("h1"), name).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth), name).toBeLessThanOrEqual(width);
      const selectedTabs = page.locator('.workspace-tabs > :is([aria-selected="true"], [aria-pressed="true"], [aria-current="page"], [data-active="true"]):visible');
      for (const selected of await selectedTabs.all()) {
        // Segmented tabs (2026-09-06): the selected segment is a raised pill —
        // filled with the surface colour, no ::after underline.
        const segment = await selected.evaluate((element) => {
          const after = getComputedStyle(element, "::after");
          const style = getComputedStyle(element);
          return { underline: after.height, background: style.backgroundColor, radius: Number.parseFloat(style.borderTopLeftRadius) };
        });
        expect(segment.underline, `${name} selected primary tab has no underline`).toBe("auto");
        expect(segment.background, `${name} selected primary tab is filled`).toBe(referenceSelectedFill);
        expect(segment.radius, `${name} selected primary tab is a pill`).toBeGreaterThanOrEqual(6);
      }
      await page.screenshot({ path: testInfo.outputPath(`${name}-${width}.png`), fullPage: true, caret: "initial" });
    }
    expect(errors).toEqual([]);
  });

  test(`conversation headers retain the reference styling in compact form at ${width}px`, async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const [name, path] of [["chat", "/home"], ["personal-chat", "/home?workspace=personal"]]) {
      await page.goto(path);
      const header = page.locator('#main-content [data-workspace-header="compact"]').first();
      await expect(header, name).toBeVisible();
      const style = await headerStyle(header);
      expect(style.eyebrow.transform, name).toBe("uppercase");
      expect(style.title.weight, name).toBe("800");
      expect(parseFloat(style.title.size), name).toBeLessThanOrEqual(28);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), name).toBeLessThanOrEqual(width);
      await page.screenshot({ path: testInfo.outputPath(`${name}-${width}.png`), fullPage: true, caret: "initial" });
    }
  });
}

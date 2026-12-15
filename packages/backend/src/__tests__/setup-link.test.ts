import { describe, expect, it } from "vitest";
import { setupLink, setupLinkMessage } from "../setup-link.js";

describe("the setup link in a build log", () => {
  const link = "https://tashi.someone.workers.dev/setup?token=abc";
  const lines = setupLinkMessage(setupLink(link)).split("\n");

  it("stands on a line of its own, so a triple click copies all of it", () => {
    expect(lines).toContain(link);
  });

  it("sits between two frames that are easy to spot", () => {
    const linkAt = lines.indexOf(link);
    expect(lines.slice(0, linkAt).join("\n")).toContain("TASHI IS READY");
    expect(lines.slice(linkAt + 1).join("\n")).toContain("stops working");
  });
});

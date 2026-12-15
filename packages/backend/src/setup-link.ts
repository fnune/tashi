export interface SetupLink {
  link: string;
  before: string[];
  after: string[];
}

export function setupLinkMessage({ link, before, after }: SetupLink): string {
  const width = Math.max(...[...before, ...after].map((line) => line.length));
  const frame = (lines: string[]) => {
    const rule = "█".repeat(width + 4);
    return [rule, ...lines.map((line) => `█ ${line.padEnd(width)} █`), rule];
  };
  return [
    "",
    ...frame(["", ...before, ""]),
    "",
    link,
    "",
    ...frame(["", ...after, ""]),
    "",
  ].join("\n");
}

export function setupLink(
  link: string,
  instructions = "Open this link to choose your name and password:",
  notes: string[] = [],
): SetupLink {
  return {
    link,
    before: ["TASHI IS READY TO BE SET UP", "", instructions],
    after: [
      "Only someone with this link can set Tashi up. It stops working",
      "once Tashi has an account.",
      ...(notes.length > 0 ? ["", ...notes] : []),
    ],
  };
}
